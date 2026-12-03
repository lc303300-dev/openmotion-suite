#!/usr/bin/env node
// OpenMotion Suite bootstrap — 让新机器上的 OpenMotionWork 一键部署即用。
//
// 背景（为什么需要它）：
//   1. .openmotion-home/install.json 存的是绝对路径，整目录复制到新机器后全部失效；
//   2. .openmotion-home/run-mcp.mjs 直接 import(install.json.appRoot)，没有任何自举逻辑；
//   3. openmotion@0.2.1 不在 npm 上（E404），官方只提供 GitHub tag v0.2.1 源码；
//   4. docs/install.md 明确写着 "This is not an offline package."；
//   5. 配套技能（openmotion-to-ae / ai-vector-extract）与 ai-extract/vendor 需自动落位。
//
// 两种模式：
//   node bootstrap.mjs --rebind              已有 .openmotion-home（从旧机器拷来）→ 重写绝对路径，秒级
//   node bootstrap.mjs                       没有运行时 → 从 tag 构建 npm 包 → setup → prepare（慢，需网络）
//
// 常用参数：
//   --home DIR        安装目录，默认 <工作区>/OpenMotionWork/.openmotion-home
//   --data-dir DIR    工程数据目录，默认 <home 的父目录>/data
//   --tag v0.2.1      要构建的上游 tag
//   --tgz FILE        已构建好的 tgz，跳过 clone/build
//   --dsh FILE        传给 setup 的 --dsh（Harness 可执行文件或 launcher .mjs）
//   --profile NAME    Harness profile，默认 desktop
//   --harness DIR     DeepSeek Harness 安装目录（用于写入 dsh-harness.json）
//   --with-worker     同时初始化 om-worker profile（供 DSH 派单使用，不含 API Key）
//   --no-skills       跳过同步 OpenMotionWork/skills/ 到 ~/.dsh/skills/
//   --no-vendor       跳过安装 ai-extract/vendor 的 npm 依赖
//   --no-key-prompt   跳过检测到 DSH 时自动弹窗引导填写 om-worker Key
//   --dry-run         只打印计划，不落盘
//   --force           允许覆盖已有 install.json（会先备份）

import { readFile, writeFile, readdir, stat, mkdtemp, rm, copyFile, mkdir, cp } from 'node:fs/promises';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const REPO = 'https://github.com/nexu-io/openmotion.git';

function defaultWorkspace() {
  const cwd = process.cwd();
  if (existsSync(path.join(cwd, 'OpenMotionWork'))) return path.join(cwd, 'OpenMotionWork');
  if (path.basename(cwd) === 'OpenMotionWork') return cwd;
  return path.join(scriptDir, 'OpenMotionWork');
}

function parseArgs(argv) {
  const opts = {
    home: path.join(defaultWorkspace(), '.openmotion-home'),
    dataDir: null,
    tag: 'v0.2.1',
    tgz: null,
    dsh: null,
    profile: 'desktop',
    harness: null,
    rebind: false,
    withWorker: false,
    noSkills: false,
    noVendor: false,
    noKeyPrompt: false,
    dryRun: false,
    force: false,
    node: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 需要一个值`);
      return value;
    };
    switch (arg) {
      case '--home': opts.home = next(); break;
      case '--data-dir': opts.dataDir = next(); break;
      case '--tag': opts.tag = next(); break;
      case '--tgz': opts.tgz = next(); break;
      case '--dsh': opts.dsh = next(); break;
      case '--profile': opts.profile = next(); break;
      case '--harness': opts.harness = next(); break;
      case '--node': opts.node = path.resolve(next()); break;
      case '--rebind': opts.rebind = true; break;
      case '--with-worker': opts.withWorker = true; break;
      case '--no-skills': opts.noSkills = true; break;
      case '--no-vendor': opts.noVendor = true; break;
      case '--no-key-prompt': opts.noKeyPrompt = true; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--force': opts.force = true; break;
      case '-h': case '--help': opts.help = true; break;
      default: throw new Error(`未知参数: ${arg}`);
    }
  }
  opts.home = path.resolve(opts.home);
  opts.dataDir = path.resolve(opts.dataDir ?? path.join(path.dirname(opts.home), 'data'));
  if (opts.tgz) opts.tgz = path.resolve(opts.tgz);
  if (opts.dsh) opts.dsh = path.resolve(opts.dsh);
  if (opts.harness) opts.harness = path.resolve(opts.harness);
  return opts;
}

const usage = `OpenMotion Suite bootstrap

  node bootstrap.mjs --rebind [--home DIR] [--data-dir DIR] [--harness DIR] [--with-worker]
      已从旧机器复制 .openmotion-home，把这个路径重写成当前机器的。

  node bootstrap.mjs [--home DIR] [--tag v0.2.1] [--tgz FILE] [--harness DIR] [--with-worker]
      没有运行时，从上游 tag 构建 npm 单机包并安装（需要 git + node>=22.18 + 网络）。
      --harness 指向含 "DeepSeek Harness.exe" 的目录，installer 通过它调用宿主。

  node bootstrap.mjs --dry-run ...
      只打印将要改动的字段。

参数：--home --data-dir --tag --tgz --dsh --profile --harness --node --rebind --with-worker --no-skills --no-vendor --dry-run --force`;

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const posix = (p) => p.replaceAll('\\', '/');

async function writeJsonIfChanged(file, data, { dryRun }) {
  const next = JSON.stringify(data, null, 2) + '\n';
  const before = existsSync(file) ? await readFile(file, 'utf8') : null;
  if (before === next) return { file, changed: false };
  if (dryRun) return { file, changed: true };
  await mkdir(path.dirname(file), { recursive: true });
  if (before !== null) await copyFile(file, `${file}.bak-bootstrap`);
  await writeFile(file, next, 'utf8');
  return { file, changed: true };
}

function asarHasEntry(asarPath, relPosix) {
  try {
    const st = statSync(asarPath);
    if (st.isDirectory()) return existsSync(path.join(asarPath, ...relPosix.split('/')));
    if (!st.isFile()) return false;
    const fd = openSync(asarPath, 'r');
    try {
      const hdr = Buffer.alloc(16);
      if (readSync(fd, hdr, 0, 16, 0) < 16) return false;
      const jsonLen = hdr.readUInt32LE(12);
      if (jsonLen <= 0 || jsonLen > 32 * 1024 * 1024) return false;
      const buf = Buffer.alloc(jsonLen);
      if (readSync(fd, buf, 0, jsonLen, 16) < jsonLen) return false;
      let cur = JSON.parse(buf.toString('utf8'));
      for (const seg of relPosix.split('/')) {
        if (!cur || !cur.files || !cur.files[seg]) return false;
        cur = cur.files[seg];
      }
      return true;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function probeHarnessDir(harnessDir) {
  const asar = path.join(harnessDir, 'resources', 'app.asar');
  const nextExe = path.join(harnessDir, 'DSH NEXT.exe');
  if (existsSync(nextExe) && asarHasEntry(asar, 'lib/desktop-cli.js')) {
    return { kind: 'next', dir: harnessDir, exe: nextExe, cli: path.join(asar, 'lib', 'desktop-cli.js') };
  }
  const legacyExe = path.join(harnessDir, 'DeepSeek Harness.exe');
  const legacyRel = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js';
  if (existsSync(legacyExe) && asarHasEntry(asar, legacyRel)) {
    return { kind: 'legacy', dir: harnessDir, exe: legacyExe, cli: path.join(asar, ...legacyRel.split('/')) };
  }
  return null;
}

async function writeHarnessConfig(launcherFile, harnessDir, opts) {
  const configFile = path.join(path.dirname(launcherFile), 'dsh-harness.json');
  const hit = probeHarnessDir(harnessDir);
  if (!hit) {
    throw new Error(`--harness 下找不到有效的 DSH NEXT.exe 或 DeepSeek Harness.exe 及其 CLI：${harnessDir}`);
  }
  return writeJsonIfChanged(configFile, hit, opts);
}

async function pickAppRoot(home) {
  const appsDir = path.join(home, 'apps');
  if (!existsSync(appsDir)) return null;
  const entries = await readdir(appsDir, { withFileTypes: true });
  const apps = entries.filter((e) => e.isDirectory() && /^0\.\d+\.\d+-[a-f0-9]+$/.test(e.name)).map((e) => e.name);
  if (apps.length === 0) return null;
  if (apps.length > 1) {
    throw new Error(`apps/ 下有多个运行时，请手动只保留一个：${apps.join(', ')}`);
  }
  return { name: apps[0], dir: path.join(appsDir, apps[0]) };
}

async function pickBundle(home) {
  const hostsDir = path.join(home, 'hosts');
  if (!existsSync(hostsDir)) return null;
  const entries = await readdir(hostsDir, { withFileTypes: true });
  const bundles = entries.filter((e) => e.isDirectory() && e.name.startsWith('deepseek')).map((e) => e.name);
  return bundles.length ? bundles[0] : null;
}

function dshRoot() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
}

function profileConfigFile(profile) {
  return path.join(dshRoot(), 'profiles', profile, 'package.json');
}

// ---------- 辅助环境：TASKS.md、配套技能、ai-extract vendor、om-worker ----------

async function syncCompanionAssets(opts) {
  const workspace = path.dirname(opts.home);
  const notes = [];

  // 1. 新机器首次部署初始化 TASKS.md（若不存在则从 TASKS.template.md 复制）
  const tasksMd = path.join(workspace, 'TASKS.md');
  const tasksTmpl = path.join(workspace, 'TASKS.template.md');
  if (!existsSync(tasksMd) && existsSync(tasksTmpl)) {
    if (!opts.dryRun) await copyFile(tasksTmpl, tasksMd);
    notes.push({ step: 'init-tasks-md', file: tasksMd, changed: true });
  }

  // 2. 同步 OpenMotionWork/skills/* -> ~/.dsh/skills/（含 openmotion-to-ae 的 hf2ae 本体）
  if (!opts.noSkills) {
    const srcSkillsDir = path.join(workspace, 'skills');
    const dstSkillsDir = path.join(dshRoot(), 'skills');
    if (existsSync(srcSkillsDir)) {
      const entries = await readdir(srcSkillsDir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const src = path.join(srcSkillsDir, e.name);
        const dst = path.join(dstSkillsDir, e.name);
        if (!opts.dryRun) {
          await mkdir(dst, { recursive: true });
          await cp(src, dst, { recursive: true, force: true });
          if (e.name === 'openmotion-to-ae') {
            const hf2aeSrc = path.join(workspace, 'tasks', '_reference', 'hf2ae');
            if (existsSync(hf2aeSrc)) {
              const hf2aeDst = path.join(dst, 'vendor', 'hf2ae');
              await mkdir(hf2aeDst, { recursive: true });
              await cp(hf2aeSrc, hf2aeDst, { recursive: true, force: true });
            }
          }
        }
        notes.push({ step: 'sync-skill', name: e.name, target: dst });
      }
    }
  }

  // 3. 安装 ai-extract/vendor npm 依赖（ai-file / illustrator-pgf）
  if (!opts.noVendor) {
    const vendorDir = path.join(workspace, 'tasks', '_reference', 'tools', 'ai-extract', 'vendor');
    if (existsSync(path.join(vendorDir, 'package.json')) && !existsSync(path.join(vendorDir, 'node_modules'))) {
      if (!opts.dryRun) {
        run('npm', ['ci', '--omit=dev'], { cwd: vendorDir });
      }
      notes.push({ step: 'install-ai-extract-vendor', dir: vendorDir });
    }
  }

  // 4. 可选：初始化 om-worker profile（供 dispatch.mjs 派单用，含 dsh-workbuddy）
  if (opts.withWorker) {
    const bundle = await pickBundle(opts.home);
    if (bundle) {
      const workerDir = path.join(dshRoot(), 'profiles', 'om-worker');
      const workerPkgFile = path.join(workerDir, 'package.json');
      const workerPatchDst = path.join(workerDir, 'cordis.patch.yml');
      const workerPatchSrc = path.join(workspace, 'tasks', '_reference', 'dsh-worker', 'profile-template', 'cordis.patch.yml');
      const bundleTarget = posix(path.join(opts.home, 'hosts', bundle));
      const existingPkg = existsSync(workerPkgFile) ? await readJson(workerPkgFile).catch(() => ({})) : {};
      const existingDeps = existingPkg.dependencies ?? {};
      const existingBundles = existingPkg?.dsh?.profile?.bundles ?? ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'];
      const mergedDeps = {
        ...existingDeps,
        'dsh-plugin-openmotion-local': `link:${bundleTarget}`,
        'dsh-workbuddy': existingDeps['dsh-workbuddy'] || 'github:Faide-cyber/dsh-workbuddy#v1.0.26',
      };
      const mergedBundles = Array.from(new Set([
        ...existingBundles,
        'dsh-plugin-openmotion-local',
        'dsh-workbuddy',
      ]));
      const pkgData = {
        name: 'dsh-profile-om-worker',
        private: true,
        dependencies: mergedDeps,
        dsh: {
          profile: {
            bundles: mergedBundles,
          },
        },
      };
      notes.push(await writeJsonIfChanged(workerPkgFile, pkgData, opts));

      const wbModDir = path.join(workerDir, 'node_modules', 'dsh-workbuddy');
      const launcherFile = path.join(workspace, 'dsh-cli-launcher.mjs');
      if (!existsSync(wbModDir) && existsSync(launcherFile) && !opts.dryRun) {
        try {
          run('node', [launcherFile, 'plugin', '--profile', 'om-worker', 'add', mergedDeps['dsh-workbuddy']], { cwd: workspace });
          notes.push({ step: 'install-om-worker-workbuddy', ok: true });
        } catch (err) {
          notes.push({ step: 'install-om-worker-workbuddy', ok: false, error: err.message });
        }
      }

      if (existsSync(workerPatchSrc)) {
        const srcTxt = await readFile(workerPatchSrc, 'utf8');
        const dstTxt = existsSync(workerPatchDst) ? await readFile(workerPatchDst, 'utf8') : null;
        if (!dstTxt) {
          if (!opts.dryRun) {
            await mkdir(workerDir, { recursive: true });
            await writeFile(workerPatchDst, srcTxt, 'utf8');
          }
          notes.push({ step: 'init-om-worker-patch', file: workerPatchDst, changed: true });
        }
      }
    }
  }

  return notes;
}

// ---------- 模式 A：重指向 ----------

async function rebind(opts) {
  const problems = [];
  const report = { mode: 'rebind', home: opts.home, dataDir: opts.dataDir, changes: [] };

  const installFile = path.join(opts.home, 'install.json');
  if (!existsSync(installFile)) {
    throw new Error(`找不到 ${installFile}。若这是全新机器且没有可复制的运行时，请去掉 --rebind，改用默认模式从 tag 构建。`);
  }
  const install = await readJson(installFile);
  const app = await pickAppRoot(opts.home);
  if (!app) throw new Error(`${opts.home}/apps 下没有 0.${''}x.x-<hash> 运行时目录`);
  const bundle = await pickBundle(opts.home);

  const next = {
    ...install,
    appRoot: app.dir,
    dataDirectory: opts.dataDir,
    launcher: path.join(opts.home, 'run-mcp.mjs'),
  };
  const host = install.hosts?.deepseek;
  if (host) {
    next.hosts = {
      ...install.hosts,
      deepseek: {
        ...host,
        skillsDirectory: bundle ? path.join(opts.home, 'hosts', bundle, 'skills') : host.skillsDirectory,
        bundleDirectory: bundle ? path.join(opts.home, 'hosts', bundle) : host.bundleDirectory,
        configFile: profileConfigFile(host.profile ?? opts.profile),
        profile: host.profile ?? opts.profile,
      },
    };
  }
  report.changes.push(await writeJsonIfChanged(installFile, next, opts));

  const npmInstallFile = path.join(app.dir, '.npm-install.json');
  if (existsSync(npmInstallFile)) {
    const npmInstall = await readJson(npmInstallFile);
    const updated = {
      ...npmInstall,
      installHome: opts.home,
      cacheDirectory: path.join(opts.home, 'cache', 'native'),
    };
    report.changes.push(await writeJsonIfChanged(npmInstallFile, updated, opts));
  } else {
    problems.push(`${npmInstallFile} 不存在（原生组件会退回系统 ffmpeg/browser）`);
  }

  const launcherFile = path.join(path.dirname(opts.home), 'dsh-cli-launcher.mjs');
  if (opts.harness) {
    report.changes.push(await writeHarnessConfig(launcherFile, opts.harness, opts));
  } else {
    const harnessConfig = path.join(path.dirname(opts.home), 'dsh-harness.json');
    if (!existsSync(harnessConfig) && !process.env.DSH_HARNESS_DIR) {
      problems.push(`未配置 Harness 位置（重装/升级会失败）：加 --harness "<DeepSeek Harness 安装目录>" 生成 dsh-harness.json`);
    }
  }

  const profileFile = profileConfigFile(opts.profile);
  if (existsSync(profileFile) && bundle) {
    const pkg = await readJson(profileFile);
    const deps = pkg.dependencies ?? {};
    const target = posix(path.join(opts.home, 'hosts', bundle));
    let touched = false;
    for (const [key, value] of Object.entries(deps)) {
      if (typeof value !== 'string' || !value.startsWith('link:')) continue;
      if (!/openmotion/i.test(key)) continue;
      const wanted = `link:${target}`;
      if (value === wanted) continue;
      deps[key] = wanted;
      touched = true;
    }
    if (touched) report.changes.push(await writeJsonIfChanged(profileFile, { ...pkg, dependencies: deps }, opts));
  } else if (!existsSync(profileFile)) {
    problems.push(`profile 配置不存在：${profileFile}（先启动一次 DSH，或确认 --profile）`);
  }

  if (bundle) {
    const bundleDir = path.join(opts.home, 'hosts', bundle);
    const scopeFile = path.join(bundleDir, 'scope.json');
    if (existsSync(scopeFile)) {
      const scope = await readJson(scopeFile);
      report.changes.push(await writeJsonIfChanged(scopeFile, {
        ...scope,
        installHome: opts.home,
        runtimeRoot: app.dir,
        dataDirectory: opts.dataDir,
        configFile: profileConfigFile(scope.profile ?? opts.profile),
      }, opts));
    }

    const patchFile = path.join(bundleDir, 'cordis.patch.yml');
    if (existsSync(patchFile)) {
      const patches = JSON.parse(await readFile(patchFile, 'utf8'));
      const runMcp = path.join(opts.home, 'run-mcp.mjs');
      const skillsDir = path.join(bundleDir, 'skills');
      let touched = false;
      for (const patch of patches) {
        for (const entry of patch?.insert ?? []) {
          if (entry?.id === 'mcp-openmotion' && entry.config) {
            entry.config.args = [runMcp];
            entry.config.cwd = opts.home;
            if (opts.node) entry.config.command = opts.node;
            touched = true;
          }
          if (entry?.id === 'openmotion-skills' && entry.config) {
            entry.config.customSkillDirs = [skillsDir];
            touched = true;
          }
        }
      }
      if (touched) {
        const nextStr = JSON.stringify(patches, null, 2) + '\n';
        const before = await readFile(patchFile, 'utf8');
        if (before !== nextStr) {
          if (!opts.dryRun) {
            await copyFile(patchFile, `${patchFile}.bak-bootstrap`);
            await writeFile(patchFile, nextStr, 'utf8');
          }
          report.changes.push({ file: patchFile, changed: true });
        } else {
          report.changes.push({ file: patchFile, changed: false });
        }
      }
    }
  }

  report.companion = await syncCompanionAssets(opts);
  report.problems = problems;
  report.changed = report.changes.some((c) => c.changed);
  report.planned = next;
  return report;
}

// ---------- 模式 B：从官方 tag 构建安装 ----------

function run(command, args, options = {}) {
  console.log(`\n$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit', shell: process.platform === 'win32', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} 退出码 ${result.status}`);
  return result;
}

async function findTgz(root) {
  const out = [];
  async function walk(dir, depth) {
    if (depth > 3) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.name.endsWith('.tgz')) out.push(full);
    }
  }
  await walk(root, 0);
  return out;
}

async function buildFromRepo(opts) {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const nodeMinor = Number(process.versions.node.split('.')[1]);
  if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 18)) {
    throw new Error(`需要 Node >= 22.18，当前 ${process.versions.node}`);
  }

  let tgz = opts.tgz;
  let work = null;
  if (!tgz) {
    work = await mkdtemp(path.join(os.tmpdir(), 'openmotion-build-'));
    console.log(`构建目录：${work}`);
    const clone = path.join(work, 'openmotion');
    run('git', ['clone', '--depth', '1', '--branch', opts.tag, REPO, clone]);
    run('npm', ['ci'], { cwd: clone });
    run('npm', ['run', 'package:npm'], { cwd: clone });
    const found = await findTgz(clone);
    if (!found.length) throw new Error('package:npm 没有产出 .tgz');
    tgz = found.sort((a, b) => b.length - a.length)[0];
    console.log(`产出包：${tgz}`);
  } else {
    console.log(`复用已有 tgz：${tgz}`);
  }

  const launcherFile = path.join(path.dirname(opts.home), 'dsh-cli-launcher.mjs');
  if (opts.harness) {
    await writeHarnessConfig(launcherFile, opts.harness, { dryRun: false });
    console.log(`已写入 Harness 位置：${path.join(path.dirname(opts.home), 'dsh-harness.json')}`);
  }
  const dsh = opts.dsh ?? (existsSync(launcherFile) ? launcherFile : null);
  if (!dsh) {
    throw new Error('缺少宿主入口：传 --harness "<DeepSeek Harness 安装目录>"，或显式传 --dsh <dsh-cli-launcher.mjs 绝对路径>');
  }
  if (!existsSync(dsh)) throw new Error(`--dsh 指向的文件不存在：${dsh}`);

  if (!opts.dryRun) {
    const args = ['--yes', '--package', tgz, 'openmotion', 'setup', '--host', 'deepseek',
      '--home', opts.home, '--data-dir', opts.dataDir, '--profile', opts.profile, '--dsh', dsh];
    run('npx', args);
    run('npx', ['--yes', '--package', tgz, 'openmotion', 'prepare', '--home', opts.home]);
  }
  const companion = await syncCompanionAssets(opts);

  if (work) await rm(work, { recursive: true, force: true }).catch(() => {});
  return { mode: 'build', tgz, home: opts.home, dataDir: opts.dataDir, companion };
}

// ---------- 校验 ----------

async function verify(opts, planned) {
  const installFile = path.join(opts.home, 'install.json');
  const problems = [];
  if (!planned && !existsSync(installFile)) return { ok: false, problems: ['install.json 不存在'] };
  const install = planned ?? await readJson(installFile);
  const check = (label, actual, expected) => {
    if (!actual) return problems.push(`${label} 未配置`);
    if (actual && path.resolve(actual) !== path.resolve(expected)) {
      return problems.push(`${label} 指向 ${actual}，期望 ${expected}`);
    }
    if (!existsSync(actual)) problems.push(`${label} 指向的路径不存在：${actual}`);
  };
  check('appRoot', install.appRoot, install.appRoot);
  check('dataDirectory', install.dataDirectory, opts.dataDir);
  if (install.appRoot && existsSync(install.appRoot) && !existsSync(path.join(install.appRoot, 'mcp.ts'))) {
    problems.push('appRoot 下缺 mcp.ts');
  }
  if (install.launcher && !existsSync(install.launcher)) problems.push(`launcher 不存在：${install.launcher}`);

  const bundle = await pickBundle(opts.home);
  if (bundle) {
    const patchFile = path.join(opts.home, 'hosts', bundle, 'cordis.patch.yml');
    if (existsSync(patchFile)) {
      try {
        const patches = JSON.parse(await readFile(patchFile, 'utf8'));
        for (const patch of patches) {
          for (const entry of patch?.insert ?? []) {
            if (entry?.id !== 'mcp-openmotion' || !entry.config) continue;
            const runMcp = entry.config.args?.[0];
            if (runMcp && !existsSync(runMcp)) problems.push(`cordis.patch.yml 的 run-mcp.mjs 不存在：${runMcp}`);
            if (entry.config.command && !existsSync(entry.config.command)) {
              problems.push(`cordis.patch.yml 的 node 命令不存在：${entry.config.command}（用 --node 指定）`);
            }
          }
        }
      } catch (error) {
        problems.push(`cordis.patch.yml 无法解析为 JSON：${error.message}`);
      }
    }
  }
  return { ok: problems.length === 0, problems, appRoot: install.appRoot, dataDirectory: install.dataDirectory };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(usage); return; }
  console.log(`home     = ${opts.home}`);
  console.log(`data-dir = ${opts.dataDir}`);
  console.log(`dry-run  = ${opts.dryRun}`);

  if (!existsSync(opts.home) && opts.rebind) {
    throw new Error(`--rebind 需要一个已存在的 home，${opts.home} 不存在`);
  }

  const hasInstall = existsSync(path.join(opts.home, 'install.json'));
  const report = opts.rebind || hasInstall
    ? await rebind(opts)
    : await buildFromRepo(opts);

  console.log('\n=== 结果 ===');
  console.log(JSON.stringify(report, null, 2));

  const check = await verify(opts, report.planned);
  console.log('\n=== 校验 ===');
  console.log(JSON.stringify(check, null, 2));

  // 检测本机是否安装 DSH；若已安装且未配 om-worker Key，则在完成后弹窗引导用户显式粘贴
  let keyHint = null;
  const workspace = path.dirname(opts.home);
  const keyHelper = path.join(workspace, 'tasks', '_reference', 'dsh-worker', 'setup-worker-key.mjs');
  if (existsSync(keyHelper)) {
    try {
      const mod = await import(pathToFileURL(keyHelper).href);
      const dshDir = mod.detectHarnessDir(opts.harness, workspace);
      const kf = mod.keyFilePath('om-worker');
      const hasKey = mod.hasValidKey(kf);
      const wb = mod.workbuddyAuthStatus ? mod.workbuddyAuthStatus() : { any: false };
      keyHint = { dshInstalled: Boolean(dshDir), dshDir, keyFile: kf, hasValidKey: hasKey, workbuddySignedIn: wb.any };
    } catch { /* ignore */ }
  }
  if (keyHint) {
    console.log('\n=== DSH Key 状态 ===');
    console.log(JSON.stringify(keyHint, null, 2));
  }

  if (opts.dryRun) {
    if (keyHint?.dshInstalled && !keyHint.hasValidKey && !keyHint.workbuddySignedIn && !opts.noKeyPrompt) {
      console.log('(--dry-run：检测到 DSH 已安装且尚未配置 om-worker Key 或 WorkBuddy 登录态，正式运行时将弹窗引导填写)');
    }
    console.log('\n(--dry-run：以上均为计划，未写入任何文件)');
    return;
  }
  if (!check.ok) {
    console.error('\n校验未通过，先处理上面的问题再启动 DSH。');
    process.exitCode = 1;
    return;
  }

  if (keyHint?.dshInstalled && !keyHint.hasValidKey && !keyHint.workbuddySignedIn && !opts.noKeyPrompt) {
    try {
      const mod = await import(pathToFileURL(keyHelper).href);
      const pop = mod.launchKeyPopup({ harnessDir: keyHint.dshDir, profile: 'om-worker' });
      if (pop.launched) {
        console.log('\n[引导] 已检测到 DSH 安装且尚未配置 om-worker Key，已在桌面弹起命令窗：');
        console.log('       请用户在新窗口中直接粘贴 DeepSeek API Key (sk-...) 回车保存（或直接回车跳过改用全程 L1）。');
      } else {
        console.log(`\n[引导] 检测到 DSH 已安装但未配 Key，请手动运行：node "${keyHelper}"`);
      }
    } catch (e) {
      console.log(`\n[引导] 弹窗拉起失败（${e.message}），可手动运行：node "${keyHelper}"`);
    }
  }

  console.log('\n下一步：');
  console.log('  1) 重启 DSH（或新开会话），让 MCP 重新加载插件与本安装；');
  console.log('  2) 调用一次 openmotion_get_project，确认返回的 dataDirectory 等于上方 data-dir；');
  console.log('  3) 若 Tools 缺失，在该会话执行 openmotion diagnose --home "<home>" 查看恢复建议。');
}

main().catch((error) => {
  console.error(`\n失败：${error.message}`);
  process.exitCode = 1;
});
