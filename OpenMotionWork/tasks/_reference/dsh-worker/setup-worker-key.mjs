#!/usr/bin/env node
/**
 * setup-worker-key.mjs — 检测本机是否安装 DeepSeek Harness，
 * 若未配置 om-worker DeepSeek API Key，则可在独立命令窗中引导用户显式粘贴写入。
 *
 * 用法：
 *   node setup-worker-key.mjs --check       仅检测 DSH 与 Key 状态（不弹窗、不写盘）
 *   node setup-worker-key.mjs --popup       在桌面弹出新命令窗让用户显式粘贴 Key
 *   node setup-worker-key.mjs               在当前终端交互式引导填写 Key
 *   node setup-worker-key.mjs --force       已有 Key 时也强制重新提示修改
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const WORKSPACE_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '../../..');

function parseArgs(argv) {
  const opts = { check: false, popup: false, force: false, harness: null, profile: 'om-worker' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--popup') opts.popup = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--harness') { opts.harness = argv[++i]; }
    else if (a === '--profile') { opts.profile = argv[++i] || 'om-worker'; }
    else if (a === '-h' || a === '--help') opts.help = true;
  }
  return opts;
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

export function probeHarnessDir(dir) {
  if (!dir) return null;
  const asar = path.join(dir, 'resources', 'app.asar');
  const nextExe = path.join(dir, 'DSH NEXT.exe');
  if (existsSync(nextExe) && asarHasEntry(asar, 'lib/desktop-cli.js')) {
    return { kind: 'next', dir: path.resolve(dir), exe: nextExe, cli: path.join(asar, 'lib', 'desktop-cli.js') };
  }
  const legacyExe = path.join(dir, 'DeepSeek Harness.exe');
  const legacyRel = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js';
  if (existsSync(legacyExe) && asarHasEntry(asar, legacyRel)) {
    return { kind: 'legacy', dir: path.resolve(dir), exe: legacyExe, cli: path.join(asar, ...legacyRel.split('/')) };
  }
  return null;
}

export function detectHarnessDir(explicitDir, workspaceRoot = WORKSPACE_ROOT) {
  const candidates = [];
  if (explicitDir) candidates.push(path.resolve(explicitDir));
  if (process.env.DSH_HARNESS_DIR) candidates.push(process.env.DSH_HARNESS_DIR);
  const harnessJson = path.join(workspaceRoot, 'dsh-harness.json');
  if (existsSync(harnessJson)) {
    try {
      const cfg = JSON.parse(readFileSync(harnessJson, 'utf8'));
      if (cfg?.dir) candidates.push(cfg.dir);
    } catch { /* ignore */ }
  }
  candidates.push('C:/Program Files/DSH NEXT');
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'DSH NEXT'));
  }
  candidates.push(path.resolve(workspaceRoot, '../../DSH NEXT'));
  candidates.push(path.resolve(workspaceRoot, '../DSH NEXT'));
  candidates.push(path.resolve(workspaceRoot, '../../DeepSeek Harness'));
  candidates.push(path.resolve(workspaceRoot, '../DeepSeek Harness'));
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'));
  }
  candidates.push('C:/Program Files/DeepSeek Harness');

  for (const dir of candidates) {
    const hit = probeHarnessDir(dir);
    if (hit) return hit.dir;
  }
  return null;
}

export function workbuddyAuthStatus() {
  const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const cn = existsSync(path.join(dshHome, '.workbuddy-cn-auth.json'));
  const ai = existsSync(path.join(dshHome, '.workbuddy-ai-auth.json'));
  return { cn, ai, any: cn || ai };
}

export function keyFilePath(profile = 'om-worker') {
  const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'profiles', profile, 'deepseek.key.txt');
}

export function hasValidKey(filePath) {
  if (!existsSync(filePath)) return false;
  try {
    const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !/请把你的|粘贴/.test(l));
    if (lines.some((l) => /\bsk-[A-Za-z0-9_-]{16,}\b/.test(l))) return true;
    return /\bsk-[A-Za-z0-9_-]{16,}\b/.test(text);
  } catch {
    return false;
  }
}

export function launchKeyPopup({ harnessDir, profile = 'om-worker', force = false } = {}) {
  const args = [SCRIPT_PATH, '--profile', profile];
  if (harnessDir) args.push('--harness', harnessDir);
  if (force) args.push('--force');

  if (process.platform === 'win32') {
    const escapedArgs = args.map((a) => `'${a.replace(/'/g, "''")}'`).join(',');
    const psCmd = `Start-Process -FilePath '${process.execPath.replace(/'/g, "''")}' -ArgumentList @(${escapedArgs})`;
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', psCmd], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { launched: true, platform: 'win32' };
  }

  if (process.platform === 'darwin') {
    const cmdLine = [process.execPath, ...args].map((s) => `"${s.replace(/"/g, '\\"')}"`).join(' ');
    const child = spawn('osascript', ['-e', `tell application "Terminal" to do script "${cmdLine.replace(/"/g, '\\"')}"`], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return { launched: true, platform: 'darwin' };
  }

  return { launched: false, platform: process.platform, reason: '当前系统不支持自动弹窗，请手动在终端运行 node setup-worker-key.mjs' };
}

function askLine(rl, promptText) {
  return new Promise((resolve) => rl.question(promptText, resolve));
}

async function interactivePrompt(opts) {
  const harnessDir = detectHarnessDir(opts.harness);
  const targetFile = keyFilePath(opts.profile);
  const already = hasValidKey(targetFile);

  console.log('================================================================');
  console.log('  OpenMotion Suite · DSH (om-worker) API Key 配置引导');
  console.log('================================================================');
  console.log(`检测到 DSH 安装目录 : ${harnessDir || '(未检测到，可跳过)'}`);
  console.log(`Key 保存位置        : ${targetFile}`);
  console.log(`当前状态            : ${already ? '已存在有效 Key' : '尚未配置 Key'}`);
  console.log('');
  console.log('说明：');
  console.log('  1. 此 Key 仅保存在本机用户目录 ~/.dsh/profiles/om-worker/，不会入库。');
  console.log('  2. 启用 L1->DSH 派单加速时必填；若仅用全程 L1 单窗口，可直接按回车跳过。');
  console.log('  3. 输入过程为显式明文粘贴，直接粘贴 sk-... 后按回车即可。');
  console.log('----------------------------------------------------------------');

  if (already && !opts.force) {
    console.log('已检测到有效 Key，无需重复配置。如需覆盖，请加 --force 参数运行。');
    await new Promise((r) => setTimeout(r, 1500));
    return 0;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const raw = await askLine(rl, '\n请粘贴 DeepSeek API Key (sk-... 开头，直接回车跳过): ');
      const cleaned = raw.trim().replace(/^["']|["']$/g, '').trim();
      if (!cleaned) {
        console.log('\n已跳过 Key 配置（后续可随时重新运行 setup-worker-key.mjs，或全程使用 L1 模式）。');
        break;
      }
      if (!/^sk-[A-Za-z0-9_-]{16,}$/.test(cleaned)) {
        console.log('格式看起来不对：DeepSeek Key 通常以 sk- 开头且长度 >= 19，请重新粘贴或直接回车跳过。');
        continue;
      }
      mkdirSync(path.dirname(targetFile), { recursive: true });
      const content = [
        '# DeepSeek API Key (for om-worker headless dispatch)',
        '# 由 setup-worker-key.mjs 生成，仅本机使用，切勿提交到 Git',
        cleaned,
        '',
      ].join('\n');
      writeFileSync(targetFile, content, 'utf8');
      console.log(`\n[完成] 已保存 Key 到：${targetFile}`);
      console.log('现在可以使用 L1->DSH 派单加速（dispatch.mjs）了！');
      break;
    }
  } finally {
    rl.close();
  }
  await new Promise((r) => setTimeout(r, 1800));
  return 0;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法: node setup-worker-key.mjs [--check | --popup] [--harness DIR] [--profile om-worker] [--force]');
    return 0;
  }

  const harnessDir = detectHarnessDir(opts.harness);
  const targetFile = keyFilePath(opts.profile);
  const keyExists = hasValidKey(targetFile);
  const wb = workbuddyAuthStatus();

  if (opts.check) {
    console.log(JSON.stringify({
      dshInstalled: Boolean(harnessDir),
      harnessDir,
      profile: opts.profile,
      keyFile: targetFile,
      hasValidKey: keyExists,
      workbuddySignedIn: wb.any,
      workbuddy: wb,
    }, null, 2));
    return 0;
  }

  if (opts.popup) {
    if (!harnessDir) {
      console.log(JSON.stringify({ launched: false, reason: '未检测到 DSH NEXT / DeepSeek Harness 安装目录，跳过弹窗引导' }, null, 2));
      return 0;
    }
    if ((keyExists || wb.any) && !opts.force) {
      console.log(JSON.stringify({
        launched: false,
        reason: keyExists ? '已存在有效 DeepSeek Key，无需弹窗' : '已检测到 WorkBuddy 登录态（可直接免 Key 复用），无需弹窗',
        keyFile: targetFile,
        workbuddy: wb,
      }, null, 2));
      return 0;
    }
    const res = launchKeyPopup({ harnessDir, profile: opts.profile, force: opts.force });
    console.log(JSON.stringify({ ...res, harnessDir, keyFile: targetFile }, null, 2));
    return 0;
  }

  return interactivePrompt(opts);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH);
if (isEntry) {
  main()
    .then((code) => process.exit(code ?? 0))
    .catch((err) => {
      console.error(`失败：${err.message}`);
      process.exit(1);
    });
}
