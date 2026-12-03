#!/usr/bin/env node
/**
 * dispatch.mjs — 外部大脑 → 本机 DSH（om-worker profile）派活脚本
 *
 * 路线：A（原生 headless CLI）
 *   dsh --profile om-worker --json --approval-policy never --permission-mode <preset> -
 *   任务文本经 stdin 传入（避免命令行长度与引号问题），事件流为 NDJSON。
 *
 * 设计要点：
 *   - 只读写 om-worker profile；从不触碰 desktop 的 package.json / cordis.patch.yml
 *   - 模型 key 从 ~/.dsh/.credentials.yaml 的 refs 段（明文）读取，仅注入本子进程环境
 *   - 超时以 taskkill /T /F 终止整棵进程树（含 OpenMotion MCP 子进程）
 *   - 完整事件流追加写入 dsh-run.log；REPORT.md 由本脚本按规范落盘
 *
 * 用法见 README.md。
 */

import { spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { DEFAULT_WHITELIST, applyGuard, diff, snapshot } from './guard.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKSPACE_ROOT = path.resolve(SCRIPT_DIR, '../../..');
const DEFAULT_PROFILE = 'om-worker';
const DEFAULT_MODEL = 'deepseek:deepseek-flash';
const DEFAULT_FALLBACK_CHAIN = [
  'workbuddy-ai:deepseek-v4.1-flash', // WorkBuddy 国际版 · x0.00
  'workbuddy-cn:deepseek-v4.1-flash', // WorkBuddy 国内版 · x0.11
  'deepseek-account:deepseek-flash',  // DeepSeek 账号
  'deepseek:deepseek-flash',          // DeepSeek API Key
];
const TEXT_ONLY_MODELS = new Set([
  'deepseek:deepseek-chat',
  'deepseek:deepseek-reasoner',
  'deepseek:deepseek-v4-pro',
]);
// 本机实测：Windows ACL 沙箱在本工作区授权失败
// （sandbox-local: SetNamedSecurityInfoW Win32 5，当前用户非管理员），
// DSH 官方错误信息建议改用 danger-full-access；worker 需要 pwsh/ffmpeg 才能干活，
// 故默认全权限。隔离边界由「独立 profile + 独立进程 + 凭据仅注入子进程」保证。
const DEFAULT_PERMISSION = 'danger-full-access';
const DEFAULT_TIMEOUT_SEC = 600;
const DEFAULT_MAX_REPEAT_READ = 15;
const DEFAULT_MAX_BACKWARD_REREAD = 4;
const DEFAULT_MAX_NO_PROGRESS_STEPS = 16;

// ---------------------------------------------------------------- arg parsing

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`无法识别的参数: ${token}`);
    const key = token.slice(2);
    if (key === 'help' || key === 'dry-run' || key === 'no-watchdog' || key === 'no-guard') {
      out[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`参数 --${key} 缺少取值`);
    }
    out[key] = value;
    i += 1;
  }
  return out;
}

function usage() {
  return [
    '用法: node dispatch.mjs --task <taskId> --order <TASK.md|ORDER.md> [options]',
    '',
    '必填:',
    '  --task <taskId>        任务 ID（同时是 tasks/<taskId>/ 目录名）',
    '  --order <path>         工单文件路径（TASK.md / ORDER.md，绝对路径或相对工作区根）',
    '',
    '可选:',
    '  --report <path>        REPORT.md 输出路径（默认 tasks/<taskId>/03-work/REPORT.md）',
    '  --log <path>           日志输出路径（默认同目录 dsh-run.log；若自定义 --report 则自动派生独立日志）',
    '  --session <sessionId>  续接已有会话（二轮返工）',
    '  --timeout <seconds>    超时秒数（默认 600）',
    '  --max-repeat-read <n>  同一文件最大累计 read 次数，超限早停熔断（默认 15；顺序翻页不误杀，回退重读 ≥4 次仍熔断）',
    '  --max-no-progress <n>  连续无实质写/MCP 进展步数上限，超限早停熔断（默认 16）',
    '  --no-watchdog          关闭重复读/空转早停熔断',
    '  --no-guard             关闭两级快照门禁（仅调试用；正式派单严禁关闭）',
    '  --write-whitelist <p>  L2 允许写入的相对路径，逗号分隔',
    '                         （默认 03-work,04-deliver,task.json,00-brief.md,STATE.md）',
    '  --model <provider:model>  指定单一模型，或传 auto 按故障转移链自动切换（不传默认 auto）',
    '  --fallback-models <list>  自定义自动切换模型链（逗号分隔，默认：',
    '                            workbuddy-ai:deepseek-v4.1-flash,',
    '                            workbuddy-cn:deepseek-v4.1-flash,',
    '                            deepseek-account:deepseek-flash,',
    '                            deepseek:deepseek-flash；全失败则回退 L1）',
    '  --permission <preset>  权限预设 read-only|workspace-write|danger-full-access',
    '                         （默认 danger-full-access：本机 ACL 沙箱授权失败，见 README「已知限制」）',
    '  --profile <name>       DSH profile（默认 om-worker）',
    '  --workdir <path>       DSH 工作目录（默认本脚本推导的工作区根）',
    '  --dsh-dir <path>       DeepSeek Harness 安装目录（默认自动探测）',
    '  --credentials <path>   凭据文件（默认 ~/.dsh/.credentials.yaml）',
    '  --dry-run              只打印将执行的命令，不启动 DSH',
    '  --help                 显示本帮助',
  ].join('\n');
}

// --------------------------------------------------------------- environment

function resolveWorkspaceRoot(arg) {
  const root = arg ? path.resolve(arg) : DEFAULT_WORKSPACE_ROOT;
  for (const marker of ['AGENTS.md', 'data']) {
    if (!existsSync(path.join(root, marker))) {
      throw new Error(`工作区根校验失败：${root} 下缺少 ${marker}`);
    }
  }
  return root;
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

function probeHarnessDir(dir) {
  if (!dir) return null;
  const asar = path.join(dir, 'resources', 'app.asar');
  const nextExe = path.join(dir, 'DSH NEXT.exe');
  if (existsSync(nextExe) && asarHasEntry(asar, 'lib/desktop-cli.js')) {
    return { kind: 'next', dir: path.resolve(dir), exePath: nextExe, cliJs: path.join(asar, 'lib', 'desktop-cli.js') };
  }
  const legacyExe = path.join(dir, 'DeepSeek Harness.exe');
  const legacyRel = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js';
  if (existsSync(legacyExe) && asarHasEntry(asar, legacyRel)) {
    return { kind: 'legacy', dir: path.resolve(dir), exePath: legacyExe, cliJs: path.join(asar, ...legacyRel.split('/')) };
  }
  return null;
}

/** 定位 DSH NEXT / DeepSeek Harness 安装目录及 CLI 入口。 */
function resolveHarness(arg, workspaceRoot = DEFAULT_WORKSPACE_ROOT) {
  const candidates = [];
  if (arg) candidates.push(path.resolve(arg));
  if (process.env.DSH_HARNESS_DIR) candidates.push(process.env.DSH_HARNESS_DIR);
  const harnessJson = path.join(workspaceRoot, 'dsh-harness.json');
  if (existsSync(harnessJson)) {
    try {
      const cfg = JSON.parse(readFileSync(harnessJson, 'utf8'));
      if (cfg && cfg.dir) candidates.push(cfg.dir);
    } catch { /* ignore */ }
  }
  candidates.push('C:/Program Files/DSH NEXT');
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'DSH NEXT'));
  }
  candidates.push(path.resolve(workspaceRoot, '../../DSH NEXT'));
  candidates.push(path.resolve(workspaceRoot, '../DSH NEXT'));
  // 兼容旧版 DeepSeek Harness 目录布局
  candidates.push(path.resolve(workspaceRoot, '../../DeepSeek Harness'));
  candidates.push(path.resolve(workspaceRoot, '../DeepSeek Harness'));
  if (process.env.DSH_INSTALL_DIR) {
    const installDir = process.env.DSH_INSTALL_DIR;
    const marker = `${path.sep}resources${path.sep}`;
    const at = installDir.indexOf(marker);
    if (at > 0) candidates.push(installDir.slice(0, at));
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'));
  }
  candidates.push('C:/Program Files/DeepSeek Harness');

  for (const dir of candidates) {
    const hit = probeHarnessDir(dir);
    if (hit) return hit;
  }
  throw new Error(
    [
      '找不到 DSH NEXT / DeepSeek Harness 安装目录。请用 --dsh-dir 指定，或设置 DSH_HARNESS_DIR。',
      `已尝试: ${candidates.filter(Boolean).join(' | ')}`,
    ].join('\n'),
  );
}

/** 读取独立明文 key 文件（例如 ~/.dsh/profiles/om-worker/deepseek.key.txt），不打印。 */
function readPlainKeyFile(filePath) {
  if (!existsSync(filePath)) return '';
  const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !/请把你的|粘贴/.test(l));
  const candidate = lines[0] || '';
  if (candidate) return candidate;
  const m = text.match(/\bsk-[A-Za-z0-9_-]{16,}\b/);
  return m ? m[0] : '';
}

/** 解析 .credentials.yaml 的 refs 段（明文 key），不打印、不落盘。 */
function readCredentialRefs(credPath) {
  if (!existsSync(credPath)) return {};
  const refs = {};
  let inRefs = false;
  for (const raw of readFileSync(credPath, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (/^refs:\s*$/.test(line)) {
      inRefs = true;
      continue;
    }
    if (!inRefs) continue;
    if (/^\S/.test(line)) {
      inRefs = false;
      continue;
    }
    const m = line.match(/^\s{2}([A-Za-z0-9_]+)\s*:\s*(\S+)\s*$/);
    if (m) refs[m[1]] = m[2];
  }
  return refs;
}

/** 由 --model 生成一次性 --patch 覆盖文件，返回路径（调用方负责删除）。 */
function writeModelPatch(modelSpec) {
  const [provider, ...rest] = modelSpec.split(':');
  const model = rest.join(':') || provider;
  const resolvedProvider = rest.length > 0 ? provider : 'comfly';
  if (!resolvedProvider || !model) throw new Error(`--model 格式应为 provider:model，收到 ${modelSpec}`);
  const dir = path.join(os.tmpdir(), 'om-worker-dispatch');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `model-${Date.now()}-${process.pid}.yml`);
  writeFileSync(
    file,
    [
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      `    provider: ${resolvedProvider}`,
      `    model: ${model}`,
      '',
    ].join('\n'),
    'utf8',
  );
  return file;
}

// --------------------------------------------------------------- run helpers

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      }).on('error', () => {});
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* ignore */
    }
  }
}

function timestamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

/** 提取工具调用的简短参数摘要，便于 REPORT.md 一眼排错。 */
function formatToolArgSummary(tool, input) {
  if (!input || typeof input !== 'object') return '';
  if (tool === 'read') {
    const fp = input.file_path || input.path || '';
    const base = fp ? path.basename(String(fp)) : '';
    const range =
      input.offset != null || input.limit != null
        ? `:${input.offset ?? 1}+${input.limit ?? ''}`
        : '';
    return base ? `${base}${range}` : '';
  }
  if (tool === 'write' || tool === 'edit') {
    const fp = input.file_path || input.path || '';
    return fp ? path.basename(String(fp)) : '';
  }
  if (tool === 'read_image' || tool === 'image_preview') {
    const fp = input.file_path || input.path || input.image_path || '';
    return fp ? path.basename(String(fp)) : '';
  }
  if (tool === 'pwsh' || tool === 'bash' || tool === 'shell') {
    const desc = input.description || input.command || '';
    return String(desc).replace(/\s+/g, ' ').trim().slice(0, 72);
  }
  if (String(tool).startsWith('mcp__openmotion__')) {
    const parts = [];
    if (input.action) parts.push(`action=${input.action}`);
    if (input.projectId) parts.push(`project=${String(input.projectId).slice(0, 12)}`);
    return parts.join(', ');
  }
  return '';
}

/** 事件流里取工具调用摘要与步数/token 统计。 */
function summarizeEvents(events) {
  const calls = [];
  const byId = new Map();
  let steps = 0;
  let firstStepUsage = null;
  let lastStepUsage = null;
  for (const ev of events) {
    if (ev.type === 'tool_call') {
      const item = {
        tool: ev.tool,
        status: 'requested',
        callId: ev.callId,
        argSummary: formatToolArgSummary(ev.tool, ev.input),
      };
      calls.push(item);
      byId.set(ev.callId, item);
    } else if (ev.type === 'tool_result') {
      const item = byId.get(ev.callId);
      if (item) item.status = ev.status ?? 'unknown';
    } else if (ev.type === 'status' && ev.phase === 'step_end') {
      steps = Math.max(steps, Number(ev.step || 0));
      if (ev.usage) {
        if (!firstStepUsage) firstStepUsage = ev.usage;
        lastStepUsage = ev.usage;
      }
    }
  }
  return { calls, steps, firstStepUsage, lastStepUsage };
}

function parseKeyValues(text) {
  const parsed = {};
  if (!text || typeof text !== 'string') return parsed;
  for (const rawLine of text.split(/\r?\n/)) {
    const clean = rawLine.replace(/^\s*[-*>]\s+/, '').replace(/[`*]/g, '').trim();
    if (!clean) continue;
    const m = clean.match(/^([A-Z][A-Z0-9_]{1,31})\s*:\s*(.+?)\s*$/);
    if (m) parsed[m[1]] = m[2];
  }
  return parsed;
}

function buildTaskText(orderText, meta) {
  const isTextOnlyModel = TEXT_ONLY_MODELS.has(meta.modelSpec);
  const guardrails = [
    '执行纪律（必须遵守，违者会触发早停熔断或截断失败）：',
    '1. 工单全文（TASK.md / ORDER.md）已在下方提供，严禁再用 read 工具重读工单文件，也严禁无意义列目录或 --help 探测。',
    '2. 严禁反复重读同一文件；读一次即记住关键信息，或用单个 Python 脚本提取所需数据。',
    '3. 发挥写码吞吐优势，单次 write 写入完整小模块（建议 ≤ 250 行；大模块拆成独立小文件写入）。',
    '4. 严禁碎步串行 pwsh：校验、打包、抽帧、渲染与台账更新优先直接调用 `python tasks\\_reference\\dsh-worker\\om_batch.py`（`verify-pack` / `ai-pipeline` / `render-verify` / `ledger`）1 条命令完成，不要手写临时台账脚本或拆 10+ 步跑命令。',
    '5. OpenMotion 工程源码铁律：严禁调用 openmotion_edit_project(files=...) 搬运大源码；所有源码写到任务目录 03-work/src/，通过 pack_zip.py / om_batch.py 打包后走 openmotion_project_archive(action="import")；严禁对已有 JS/HTML 核心动画块做正则 patch。',
    '6. 精简步数：整张工单尽量在 6–12 步内完成，严禁在 03-work/ 遗留 _write_*.py / _verify_*.js / _patch_*.py 等临时脚本。',
  ];
  if (isTextOnlyModel) {
    guardrails.push(
      '7. 当前模型为纯文本模型，严禁调用 image_preview 或 read_image（否则会报错或污染根目录 outputs/）。',
    );
  } else {
    guardrails.push(
      '7. 仅作防呆初筛（Sanity Check）：跑完 hyperframes snapshot 后可用 read_image 快速扫 1 眼 contact-sheet.jpg，只检查白屏/黑屏/破图/中文豆腐块/元素完全消失并输出 SANITY_CHECK: PASS|FAIL；硬伤最多修 1 轮即交棒给 L2 多模态质检，严禁靠盲看图反复微调审美样式、严禁擅自改动 L1 写好的视觉/运镜设计、严禁调用 image_preview。',
    );
  }
  return [
    '你是 OpenMotionWork 视频工作区的执行手脚（worker），由外部大脑通过 dispatch.mjs 派活。',
    `本次任务 ID：${meta.taskId}`,
    '以下 ORDER.md 是本次施工单原文；严格按单执行，不要越界改动施工单范围之外的内容。',
    '执行完成后，在最终答复中回报：做了什么、产物路径、验证结果、遗留问题与阻塞。',
    '（运行日志与 REPORT.md 由 dispatch.mjs 负责落盘，你不需要写运行日志。）',
    '',
    ...guardrails,
    '',
    '=== ORDER.md 开始 ===',
    orderText.trim(),
    '=== ORDER.md 结束 ===',
    '',
  ].join('\n');
}

function buildReport({
  taskId,
  sessionId,
  model,
  permission,
  startedAt,
  durationSec,
  exitCode,
  ok,
  finalText,
  calls,
  steps,
  firstStepUsage,
  lastStepUsage,
  watchdogReason,
  error,
  orderPath,
  command,
  logPath,
}) {
  const fmtUsage = (u) =>
    u
      ? `total=${u.totalTokens ?? '?'} (in=${u.inputTokens ?? '?'}, cache=${u.cacheReadTokens ?? '?'}, out=${u.outputTokens ?? '?'})`
      : '(无)';
  const lines = [
    `# REPORT · ${taskId}`,
    '',
    '| 项 | 值 |',
    '| --- | --- |',
    `| taskId | \`${taskId}\` |`,
    `| sessionId | \`${sessionId ?? '(未取得)'}\` |`,
    `| 状态 | ${ok ? 'completed' : 'failed'} |`,
    `| 模型 | \`${model}\` |`,
    `| 权限预设 | \`${permission}\` |`,
    `| ORDER.md | \`${orderPath}\` |`,
    `| 开始时间 | ${startedAt} |`,
    `| 耗时 | ${durationSec.toFixed(1)} s |`,
    `| 步数 / 工具调用 | ${steps} steps / ${calls.length} calls |`,
    `| 首步 Token | ${fmtUsage(firstStepUsage)} |`,
    `| 末步 Token | ${fmtUsage(lastStepUsage)} |`,
    `| 早停熔断 | ${watchdogReason ? `\`${watchdogReason}\`` : '无'} |`,
    `| 退出码 | ${exitCode ?? '(null)'} |`,
    `| 日志 | \`${logPath}\` |`,
    '',
    '## 执行命令',
    '',
    '```',
    command,
    '```',
    '',
    '## DSH 最终答复',
    '',
    finalText && finalText.trim() ? finalText.trim() : '（无最终答复）',
    '',
    '## 工具调用摘要',
    '',
  ];
  if (calls.length === 0) {
    lines.push('（本次没有工具调用）');
  } else {
    for (const call of calls) {
      const argPart = call.argSummary ? ` (${call.argSummary})` : '';
      lines.push(`- \`${call.tool}\`${argPart} — ${call.status}`);
    }
  }
  lines.push('', '## 错误', '', error ? `\`\`\`\n${error}\n\`\`\`` : '（无）', '');
  return lines.join('\n');
}

function preflightModel(modelSpec, { dshHome, env, deepseekKeyFile }) {
  if (modelSpec.startsWith('workbuddy-ai:')) {
    if (!existsSync(path.join(dshHome, '.workbuddy-ai-auth.json'))) {
      return { ready: false, reason: '未检测到 WorkBuddy 国际版登录态（.workbuddy-ai-auth.json）' };
    }
  } else if (modelSpec.startsWith('workbuddy-cn:')) {
    if (!existsSync(path.join(dshHome, '.workbuddy-cn-auth.json'))) {
      return { ready: false, reason: '未检测到 WorkBuddy 国内版登录态（.workbuddy-cn-auth.json）' };
    }
  } else if (modelSpec.startsWith('deepseek:')) {
    if (!env.DEEPSEEK_API_KEY) {
      return { ready: false, reason: `未配置 DEEPSEEK_API_KEY（${deepseekKeyFile}）` };
    }
  } else if (modelSpec.startsWith('comfly:')) {
    if (!env.COMFLY_API_KEY) {
      return { ready: false, reason: '未配置 COMFLY_API_KEY' };
    }
  } else if (modelSpec.startsWith('volcengine:')) {
    if (!env.VOLCANO_ENGINE_API_KEY) {
      return { ready: false, reason: '未配置 VOLCANO_ENGINE_API_KEY' };
    }
  }
  return { ready: true, reason: null };
}

async function runSingleAttempt({
  modelSpec,
  exePath,
  cliJs,
  profile,
  permission,
  sessionArg,
  workspaceRoot,
  env,
  orderText,
  orderPath,
  taskId,
  reportPath,
  logPath,
  timeoutSec,
  watchdogEnabled,
  maxRepeatRead,
  maxNoProgressSteps,
  guardEnabled,
  guardWhitelist,
}) {
  // 注意：--patch 是 launcher 级选项，必须排在应用参数（--json 等）之前，
  // 否则会被 headless 应用当作未知选项拒绝（实测 unknown option '--patch'）。
  let patchPath = null;
  const cliArgs = ['--expose-internals', cliJs, '--profile', profile];
  if (modelSpec !== DEFAULT_MODEL) {
    patchPath = writeModelPatch(modelSpec);
    cliArgs.push('--patch', patchPath);
  }
  cliArgs.push('--json', '--approval-policy', 'never', '--permission-mode', permission);
  if (sessionArg) cliArgs.push('--session-id', sessionArg);
  cliArgs.push('-');

  const printableCommand = [
    `"${exePath}"`,
    ...cliArgs.map((a) => (a === cliJs || a === patchPath ? `"${a}"` : a)),
  ].join(' ');

  appendFileSync(
    logPath,
    `\n===== dispatch ${timestamp()} task=${taskId} profile=${profile} model=${modelSpec} permission=${permission} =====\n` +
      `command: ${printableCommand}\n`,
    'utf8',
  );

  const taskText = buildTaskText(orderText, { taskId, modelSpec });
  const startedAt = timestamp();
  const startedMs = Date.now();

  // ---- 两级快照门禁（蓝图 v4.4 §6.3）：派活前建基线
  let guardBefore = null;
  if (guardEnabled) {
    try {
      guardBefore = snapshot({ workspaceRoot, taskId, whitelist: guardWhitelist });
      appendFileSync(
        logPath,
        `guard: baseline l1=${guardBefore.stats.l1Count} (${guardBefore.stats.l1Bytes}B) `
        + `l2=${guardBefore.stats.l2Count} in ${guardBefore.stats.ms}ms `
        + `whitelist=${guardWhitelist.join(',')}\n`,
        'utf8',
      );
    } catch (e) {
      appendFileSync(logPath, `guard: 基线快照失败（跳过门禁）: ${e.message}\n`, 'utf8');
      guardBefore = null;
    }
  }

  let stdoutBuf = '';
  let stderrBuf = '';
  const events = [];
  let sessionId = sessionArg ?? null;
  let finalText = '';
  let finalReason = null;
  let timedOut = false;
  let watchdogReason = null;
  let spawnError = null;
  let exitCode = null;

  // 早停熔断状态（检测死循环重读 & 长期空转；放行正常的顺序向后翻页）
  const readCountByFile = new Map();
  const readCountBySlice = new Map();
  const maxOffsetByFile = new Map();
  const backwardRereadByFile = new Map();
  let noProgressSteps = 0;
  let stepHadProgress = false;

  const child = spawn(exePath, cliArgs, {
    cwd: workspaceRoot,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.on('error', (err) => {
    spawnError = err;
  });

  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child.pid);
  }, timeoutSec * 1000);

  const triggerWatchdog = (reason) => {
    if (watchdogReason || timedOut) return;
    watchdogReason = reason;
    appendFileSync(logPath, `[watchdog] 触发早停熔断: ${reason}\n`, 'utf8');
    killTree(child.pid);
  };

  const pumpLine = (line) => {
    if (!line.trim()) return;
    appendFileSync(logPath, line + '\n', 'utf8');
    if (line[0] !== '{') return;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    events.push(ev);
    if (ev.type === 'session' && ev.sessionId) sessionId = ev.sessionId;
    if (ev.type === 'final') {
      finalText = typeof ev.text === 'string' ? ev.text : finalText;
      finalReason = ev.reason ?? null;
    }
    if (!watchdogEnabled || watchdogReason) return;
    if (ev.type === 'tool_call') {
      const tool = String(ev.tool || '');
      const input = ev.input || {};
      if (tool === 'write' || tool === 'edit' || tool.startsWith('mcp__openmotion__')) {
        stepHadProgress = true;
      } else if (tool === 'read') {
        const rawFp = String(input.file_path || input.path || '').trim();
        if (rawFp) {
          const normFp = rawFp.replace(/\\/g, '/').toLowerCase();
          const curOffset = Number(input.offset ?? 1);
          const sliceKey = `${normFp}#${curOffset}:${input.limit ?? 'all'}`;
          const fileCount = (readCountByFile.get(normFp) || 0) + 1;
          const sliceCount = (readCountBySlice.get(sliceKey) || 0) + 1;
          readCountByFile.set(normFp, fileCount);
          readCountBySlice.set(sliceKey, sliceCount);

          const prevMaxOffset = maxOffsetByFile.get(normFp);
          let backwardCount = backwardRereadByFile.get(normFp) || 0;
          if (prevMaxOffset != null && curOffset <= prevMaxOffset) {
            backwardCount += 1;
            backwardRereadByFile.set(normFp, backwardCount);
          }
          if (prevMaxOffset == null || curOffset > prevMaxOffset) {
            maxOffsetByFile.set(normFp, curOffset);
          }

          if (sliceCount >= 3) {
            triggerWatchdog(`stuck:repeated-read-slice (${path.basename(rawFp)} 同片段已读 ${sliceCount} 次)`);
          } else if (backwardCount >= DEFAULT_MAX_BACKWARD_REREAD) {
            triggerWatchdog(`stuck:backward-reread (${path.basename(rawFp)} 回退/重叠重读 ${backwardCount} 次)`);
          } else if (fileCount >= maxRepeatRead) {
            triggerWatchdog(`stuck:repeated-read-file (${path.basename(rawFp)} 已累计读 ${fileCount} 次)`);
          }
        }
      }
    } else if (ev.type === 'status' && ev.phase === 'step_end') {
      if (stepHadProgress) {
        noProgressSteps = 0;
      } else {
        noProgressSteps += 1;
        if (noProgressSteps >= maxNoProgressSteps) {
          triggerWatchdog(`stuck:no-progress (连续 ${noProgressSteps} 步无 write/edit/openmotion 进展)`);
        }
      }
      stepHadProgress = false;
    }
  };

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      pumpLine(stdoutBuf.slice(0, nl));
      stdoutBuf = stdoutBuf.slice(nl + 1);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stderrBuf.indexOf('\n')) >= 0) {
      const line = stderrBuf.slice(0, nl);
      if (line.trim()) appendFileSync(logPath, `[stderr] ${line}\n`, 'utf8');
      stderrBuf = stderrBuf.slice(nl + 1);
    }
  });

  child.stdin.on('error', () => {});
  child.stdin.write(taskText, 'utf8');
  child.stdin.end();

  exitCode = await new Promise((resolve) => {
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (stdoutBuf.trim()) pumpLine(stdoutBuf);
      if (stderrBuf.trim()) appendFileSync(logPath, `[stderr] ${stderrBuf}\n`, 'utf8');
      resolve(code ?? (signal ? 1 : 0));
    });
  });

  const durationSec = (Date.now() - startedMs) / 1000;
  const completed = finalReason && finalReason.kind === 'completed';
  const ok = !timedOut && !watchdogReason && !spawnError && exitCode === 0 && completed;

  let error = null;
  if (spawnError) error = `spawn 失败: ${spawnError.message}`;
  else if (watchdogReason) error = `早停熔断: ${watchdogReason}`;
  else if (timedOut) error = `超时（${timeoutSec}s）已终止进程树`;
  else if (!ok) {
    if (finalReason && finalReason.kind === 'error') {
      error = finalReason.error?.message || JSON.stringify(finalReason.error ?? finalReason);
    } else if (finalReason == null) {
      error = `未获得 final 事件（退出码 ${exitCode}）`;
    } else {
      error = `turn 结束原因: ${finalReason.kind ?? 'unknown'}`;
    }
  }

  const { calls, steps, firstStepUsage, lastStepUsage } = summarizeEvents(events);

  // ---- 两级快照门禁：L2 退出后立刻 diff（蓝图 v4.4 §6.3）
  let guardResult = null;
  if (guardEnabled && guardBefore) {
    try {
      const guardAfter = snapshot({ workspaceRoot, taskId, whitelist: guardWhitelist });
      guardResult = diff(guardBefore, guardAfter, {
        workspaceRoot, whitelist: guardWhitelist,
      });
      appendFileSync(
        logPath,
        `guard: diff ok=${guardResult.ok} violations=${guardResult.violations.length} `
        + `l1=${guardResult.stats.l1Checked} l2=${guardResult.stats.l2Checked} `
        + `双程=${guardResult.stats.totalMs}ms\n`,
        'utf8',
      );
      for (const v of guardResult.violations.slice(0, 20)) {
        appendFileSync(logPath, `  [L${v.level} ${v.kind}] ${v.path}\n`, 'utf8');
      }
    } catch (e) {
      appendFileSync(logPath, `guard: diff 失败: ${e.message}\n`, 'utf8');
      guardResult = null;
    }
  }

  const report = buildReport({
    taskId,
    sessionId,
    model: modelSpec,
    permission,
    startedAt,
    durationSec,
    exitCode,
    ok,
    finalText,
    calls,
    steps,
    firstStepUsage,
    lastStepUsage,
    watchdogReason,
    error,
    orderPath,
    command: printableCommand,
    logPath,
  });
  // 门禁结果覆写 REPORT（越界则 STATUS: VIOLATION，阻断后续流程）
  const finalReport = guardResult ? applyGuard(report, guardResult) : report;
  writeFileSync(reportPath, finalReport, 'utf8');
  appendFileSync(
    logPath,
    `===== dispatch 结束 ${timestamp()} model=${modelSpec} ok=${ok} exit=${exitCode} steps=${steps} duration=${durationSec.toFixed(1)}s session=${sessionId ?? '-'} watchdog=${watchdogReason ?? 'none'} =====\n`,
    'utf8',
  );

  if (patchPath) {
    try { unlinkSync(patchPath); } catch { /* ignore */ }
  }

  const parsed = parseKeyValues(finalText);
  const violation = Boolean(guardResult && !guardResult.ok);
  return {
    ok: ok && !violation,
    violation,
    model: modelSpec,
    sessionId,
    reportPath,
    logPath,
    steps,
    durationSec: Number(durationSec.toFixed(1)),
    watchdogReason,
    error: violation
      ? `门禁越界：${guardResult.violations.length} 处（STATUS 已覆写为 VIOLATION）`
      : error,
    guard: guardResult
      ? {
        status: guardResult.ok ? 'CLEAN' : 'VIOLATION',
        violations: guardResult.violations.slice(0, 20),
        stats: guardResult.stats,
      }
      : null,
    parsed,
  };
}

// ------------------------------------------------------------------ main run

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage() + '\n');
    return 0;
  }

  const taskId = args.task;
  if (!taskId) throw new Error('缺少必填参数 --task');
  if (!/^[A-Za-z0-9._-]+$/.test(taskId)) {
    throw new Error(`--task 只允许字母、数字、点、下划线、连字符：${taskId}`);
  }

  const workspaceRoot = resolveWorkspaceRoot(args.workdir);
  const orderPath = args.order
    ? path.resolve(workspaceRoot, args.order)
    : '';
  if (!orderPath) throw new Error('缺少必填参数 --order');
  if (!existsSync(orderPath)) throw new Error(`ORDER.md 不存在：${orderPath}`);
  const orderStat = statSync(orderPath);
  if (!orderStat.isFile() || orderStat.size === 0) {
    throw new Error(`ORDER.md 不是有效文件或为空：${orderPath}`);
  }
  const orderText = readFileSync(orderPath, 'utf8').replace(/^\uFEFF/, '');
  if (!orderText.trim()) throw new Error(`ORDER.md 内容为空：${orderPath}`);

  const reportPath = path.resolve(
    workspaceRoot,
    args.report || path.join('tasks', taskId, '03-work', 'REPORT.md'),
  );
  let defaultLogPath = path.join('tasks', taskId, '03-work', 'dsh-run.log');
  if (!args.log && args.report) {
    const base = path.basename(reportPath, path.extname(reportPath));
    if (base.toUpperCase() !== 'REPORT') {
      const suffix = base.replace(/^REPORT[-_]?/i, '') || base;
      defaultLogPath = path.join(path.dirname(reportPath), `dsh-run-${suffix}.log`);
    }
  }
  const logPath = path.resolve(workspaceRoot, args.log || defaultLogPath);
  const timeoutSec = Number(args.timeout ?? DEFAULT_TIMEOUT_SEC);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    throw new Error(`--timeout 必须是正数：${args.timeout}`);
  }
  const watchdogEnabled = !args['no-watchdog'];
  const maxRepeatRead = Number(args['max-repeat-read'] ?? DEFAULT_MAX_REPEAT_READ);
  const maxNoProgressSteps = Number(args['max-no-progress'] ?? DEFAULT_MAX_NO_PROGRESS_STEPS);
  const profile = args.profile || DEFAULT_PROFILE;
  const permission = args.permission || DEFAULT_PERMISSION;
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(permission)) {
    throw new Error(`--permission 只接受 read-only / workspace-write / danger-full-access：${permission}`);
  }
  const credPath = path.resolve(
    args.credentials || path.join(os.homedir(), '.dsh', '.credentials.yaml'),
  );
  const refs = readCredentialRefs(credPath);
  const deepseekKeyFile = path.join(os.homedir(), '.dsh', 'profiles', profile, 'deepseek.key.txt');
  const fileDeepseekKey = readPlainKeyFile(deepseekKeyFile);

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_PERMISSION_MODE: permission,
    OPENMOTION_TELEMETRY: '0',
  };
  for (const name of ['COMFLY_API_KEY', 'VOLCANO_ENGINE_API_KEY', 'DEEPSEEK_API_KEY']) {
    if (refs[name]) env[name] = refs[name];
  }
  if (fileDeepseekKey) {
    env.DEEPSEEK_API_KEY = fileDeepseekKey;
  }

  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const rawModelArg = (args.model || '').trim();
  const customChain = args['fallback-models']
    ? String(args['fallback-models']).split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const autoMode = !rawModelArg || rawModelArg === 'auto' || Boolean(customChain);
  const candidates = autoMode
    ? (customChain && customChain.length > 0 ? customChain : DEFAULT_FALLBACK_CHAIN)
    : [rawModelArg];

  const { exePath, cliJs } = resolveHarness(args['dsh-dir'], workspaceRoot);

  if (args['dry-run']) {
    const chainPreview = candidates.map((m) => {
      const pf = preflightModel(m, { dshHome, env, deepseekKeyFile });
      return { model: m, status: pf.ready ? 'ready' : 'skip', reason: pf.reason };
    });
    const firstReady = chainPreview.find((c) => c.status === 'ready')?.model || candidates[0];
    const summary = {
      ok: true,
      dryRun: true,
      autoFallback: autoMode,
      model: firstReady,
      fallbackChain: chainPreview,
      fallbackToL1OnAllFail: autoMode,
      sessionId: null,
      reportPath,
      logPath,
      durationSec: 0,
      error: null,
      command: `"${exePath}" --expose-internals "${cliJs}" --profile ${profile} --json --approval-policy never --permission-mode ${permission} -`,
    };
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return 0;
  }

  mkdirSync(path.dirname(logPath), { recursive: true });
  mkdirSync(path.dirname(reportPath), { recursive: true });

  const guardEnabled = !args['no-guard'];
  const guardWhitelist = args['write-whitelist']
    ? String(args['write-whitelist']).split(',').map((s) => s.trim()).filter(Boolean)
    : DEFAULT_WHITELIST;

  const attempts = [];
  let lastResult = null;

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const candidate = candidates[idx];
    const pf = preflightModel(candidate, { dshHome, env, deepseekKeyFile });
    if (!pf.ready) {
      appendFileSync(
        logPath,
        `\n[auto-fallback] 跳过 #${idx + 1} ${candidate}: ${pf.reason}\n`,
        'utf8',
      );
      attempts.push({ model: candidate, status: 'skipped', reason: pf.reason });
      if (!autoMode) {
        throw new Error(pf.reason);
      }
      continue;
    }

    const result = await runSingleAttempt({
      modelSpec: candidate,
      exePath,
      cliJs,
      profile,
      permission,
      sessionArg: idx === 0 ? (args.session ?? null) : null,
      workspaceRoot,
      env,
      orderText,
      orderPath,
      taskId,
      reportPath,
      logPath,
      timeoutSec,
      watchdogEnabled,
      maxRepeatRead,
      maxNoProgressSteps,
      guardEnabled,
      guardWhitelist,
    });
    lastResult = result;

    if (result.ok) {
      attempts.push({
        model: candidate,
        status: 'succeeded',
        steps: result.steps,
        durationSec: result.durationSec,
      });
      const summary = {
        ...result,
        autoFallback: autoMode,
        fallbackToL1: false,
        attempts,
      };
      process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
      return 0;
    }

    attempts.push({
      model: candidate,
      status: result.violation ? 'violation' : 'failed',
      steps: result.steps,
      durationSec: result.durationSec,
      error: result.error,
    });

    if (result.violation) {
      const summary = {
        ...result,
        autoFallback: autoMode,
        fallbackToL1: false,
        attempts,
      };
      process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
      return 1;
    }

    if (autoMode && idx + 1 < candidates.length) {
      appendFileSync(
        logPath,
        `[auto-fallback] ${candidate} 失败（${result.error}），自动切换下一个候选模型\n`,
        'utf8',
      );
    }
  }

  const summary = {
    ok: false,
    autoFallback: autoMode,
    fallbackToL1: autoMode,
    model: lastResult?.model ?? null,
    sessionId: lastResult?.sessionId ?? null,
    reportPath,
    logPath,
    steps: lastResult?.steps ?? 0,
    durationSec: lastResult?.durationSec ?? 0,
    watchdogReason: lastResult?.watchdogReason ?? null,
    error: autoMode
      ? '所有自动切换模型均不可用或执行失败，请改由 L1 主对话直接执行（全程 L1）'
      : (lastResult?.error || '未找到可用模型'),
    guard: lastResult?.guard ?? null,
    parsed: lastResult?.parsed ?? {},
    attempts,
  };
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    const summary = {
      ok: false,
      sessionId: null,
      reportPath: null,
      logPath: null,
      durationSec: 0,
      error: err?.message || String(err),
    };
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    process.exit(1);
  });
