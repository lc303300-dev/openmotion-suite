// Shim passed to `openmotion setup --dsh ...` so OpenMotion's installer can
// invoke the local DeepSeek Harness / DSH NEXT host CLI without hardcoding paths.
//
// 解析顺序（兼容 DSH NEXT 与旧版 DeepSeek Harness）：
//   1. 环境变量 DSH_HARNESS_EXE / DSH_HARNESS_CLI / DSH_HARNESS_DIR
//   2. 同目录下 bootstrap.mjs 生成的 dsh-harness.json
//   3. 常见安装路径自动探测（C:\Program Files\DSH NEXT 等）
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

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

function probeDir(dir) {
  if (!dir) return null;
  const asar = path.join(dir, 'resources', 'app.asar');
  const nextExe = path.join(dir, 'DSH NEXT.exe');
  if (existsSync(nextExe) && asarHasEntry(asar, 'lib/desktop-cli.js')) {
    return { exe: nextExe, cli: path.join(asar, 'lib', 'desktop-cli.js') };
  }
  const legacyExe = path.join(dir, 'DeepSeek Harness.exe');
  const legacyRel = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js';
  if (existsSync(legacyExe) && asarHasEntry(asar, legacyRel)) {
    return { exe: legacyExe, cli: path.join(asar, ...legacyRel.split('/')) };
  }
  return null;
}

function resolveHarness() {
  let fromFile = {};
  const configFile = path.join(here, 'dsh-harness.json');
  if (existsSync(configFile)) {
    try {
      fromFile = JSON.parse(readFileSync(configFile, 'utf8'));
    } catch {
      fromFile = {};
    }
  }
  if (process.env.DSH_HARNESS_EXE && process.env.DSH_HARNESS_CLI && existsSync(process.env.DSH_HARNESS_EXE)) {
    return { exe: process.env.DSH_HARNESS_EXE, cli: process.env.DSH_HARNESS_CLI };
  }
  const candidates = [
    process.env.DSH_HARNESS_DIR,
    fromFile.dir,
    'C:/Program Files/DSH NEXT',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'DSH NEXT') : '',
    path.resolve(here, '../../DSH NEXT'),
    path.resolve(here, '../../DeepSeek Harness'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness') : '',
    'C:/Program Files/DeepSeek Harness',
  ];
  for (const dir of candidates) {
    const hit = probeDir(dir);
    if (hit) return hit;
  }
  return { exe: fromFile.exe || '', cli: fromFile.cli || '' };
}

const { exe, cli } = resolveHarness();

if (!exe || !cli || !existsSync(exe)) {
  process.stderr.write([
    '找不到 DSH NEXT / DeepSeek Harness 的 CLI，dsh-cli-launcher.mjs 无法工作。',
    `  exe: ${exe || '(未配置)'}`,
    `  cli: ${cli || '(未配置)'}`,
    '',
    '设置方式（任选其一），然后重试：',
    '  1) 在 OpenMotionWork/ 里执行：',
    '       node ../bootstrap.mjs --rebind --harness "<DSH 安装目录>"',
    '  2) 设置环境变量 DSH_HARNESS_DIR=<DSH 安装目录>',
  ].join('\n') + '\n');
  process.exit(1);
}

const result = spawnSync(exe, ['--expose-internals', cli, ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: true,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});

if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
