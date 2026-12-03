#!/usr/bin/env node
/**
 * guard.mjs — dispatch.mjs 的两级快照硬门禁（蓝图 v4.4 §6.3）。
 *
 * 病根：`om-worker` 只有 `--permission read-only|workspace-write|danger-full-access`，
 * **原生没有路径白名单**。默认 `danger-full-access` 下历史单轮出现
 * 339 次 pwsh + 83 次 edit + 72 次 write，可能改到断言脚本、规格文件、
 * 甚至别的任务目录。
 *
 * 为什么不能对整棵任务目录算 sha256：2.7 GB 实测 34.6s（双程 ~70s），
 * 完全不可接受。所以分两级：
 *
 *   一级（内容强校验）—— 只覆盖**小文本**，sha256 毫秒级：
 *     · MOTION.md / ORDER.md / 外置规格（pages.spec.json）
 *     · tasks\_reference\ 全目录（脚本与规格，被篡改=门禁失效）
 *     · tasks\_cache\ai\ 的 meta.json / stories.json（解析缓存索引）
 *
 *   二级（边界防越界）—— 用 relPath + size + mtimeMs，纯 fs.stat 毫秒级：
 *     · 当前 tasks\<taskId>\ 下 **WRITE_WHITELIST 之外**的所有文件
 *     · tasks\_cache\ai\ 里的大文件（只看 stat，不算内容）
 *
 * 判定：一级内容有任何变化 → VIOLATION；二级出现新增/删除/尺寸或 mtime 变化
 * → VIOLATION。**只要越界就覆写 GUARD_STATUS / STATUS**，阻断后续流程。
 *
 * 用法（由 dispatch.mjs 调用）：
 *   import { snapshot, diff, applyGuard } from './guard.mjs';
 *   const before = snapshot({ workspaceRoot, taskId, whitelist });
 *   // ... 跑 L2 ...
 *   const res = diff(before, snapshot({...}), { whitelist });
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

/** 默认写入白名单（相对 tasks/<taskId>/）：L2 只能改这些位置。 */
export const DEFAULT_WHITELIST = [
  '03-work',
  '04-deliver',
  'task.json',
  '00-brief.md',
  'STATE.md',
];

/** 一级目标：相对工作区根的固定小文件/目录。 */
const L1_FILES = ['MOTION.md', 'ORDER.md'];
const L1_DIRS = ['tasks/_reference'];
const L1_CACHE_FILES = [
  'tasks/_cache/ai',      // 只取 meta.json / stories.json
];
const CACHE_SMALL = new Set(['meta.json', 'stories.json']);
const BIG_FILE_BYTES = 2 * 1024 * 1024;   // > 2MB 只走 stat，不算内容

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function walk(dir, out = [], limit = 20000) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (out.length >= limit) return out;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__') continue;
      walk(p, out, limit);
    } else if (e.isFile()) {
      out.push(p);
    }
  }
  return out;
}

function rel(root, p) {
  return path.relative(root, p).split(path.sep).join('/');
}

function safeStat(p) {
  try {
    const s = statSync(p);
    return { size: s.size, mtimeMs: Math.round(s.mtimeMs) };
  } catch {
    return null;
  }
}

/**
 * 建快照。
 * @param {{workspaceRoot:string, taskId:string, whitelist?:string[]}} opt
 */
export function snapshot({ workspaceRoot, taskId, whitelist = DEFAULT_WHITELIST }) {
  const t0 = Date.now();
  const l1 = {};      // relPath -> sha256
  const l2 = {};      // relPath -> {size, mtimeMs}
  const t1Ms = { count: 0, bytes: 0 };
  const t2Ms = { count: 0 };

  // ---------- 一级：sha256 ----------
  for (const relFile of L1_FILES) {
    const p = path.join(workspaceRoot, relFile);
    const st = safeStat(p);
    if (!st) continue;
    l1[relFile] = sha256File(p);
    t1Ms.count += 1;
    t1Ms.bytes += st.size;
  }
  for (const relDir of L1_DIRS) {
    for (const p of walk(path.join(workspaceRoot, relDir))) {
      const r = rel(workspaceRoot, p);
      const st = safeStat(p);
      if (!st) continue;
      // 大文件（如 vendor 里的 ttc）也走一级，但只算 hash 一次；体积可控
      l1[r] = sha256File(p);
      t1Ms.count += 1;
      t1Ms.bytes += st.size;
    }
  }
  for (const relDir of L1_CACHE_FILES) {
    for (const p of walk(path.join(workspaceRoot, relDir))) {
      const name = path.basename(p);
      if (!CACHE_SMALL.has(name)) continue;
      const r = rel(workspaceRoot, p);
      const st = safeStat(p);
      if (!st) continue;
      l1[r] = sha256File(p);
      t1Ms.count += 1;
      t1Ms.bytes += st.size;
    }
  }

  // ---------- 二级：size + mtime ----------
  const taskRoot = path.join(workspaceRoot, 'tasks', taskId);
  const allow = whitelist.map((w) => path.join(taskRoot, w));
  const inWhitelist = (p) => allow.some((a) => p === a || p.startsWith(a + path.sep));
  for (const p of walk(taskRoot)) {
    if (inWhitelist(p)) continue;
    const st = safeStat(p);
    if (!st) continue;
    l2[rel(workspaceRoot, p)] = st;
    t2Ms.count += 1;
  }
  // 缓存里的大文件只走 stat
  for (const relDir of L1_CACHE_FILES) {
    for (const p of walk(path.join(workspaceRoot, relDir))) {
      const name = path.basename(p);
      if (CACHE_SMALL.has(name)) continue;
      const st = safeStat(p);
      if (!st) continue;
      if (st.size < BIG_FILE_BYTES) continue;
      l2[rel(workspaceRoot, p)] = st;
      t2Ms.count += 1;
    }
  }

  return {
    l1, l2,
    stats: {
      l1Count: t1Ms.count, l1Bytes: t1Ms.bytes,
      l2Count: t2Ms.count,
      ms: Date.now() - t0,
    },
  };
}

/**
 * 比较两次快照。
 * @returns {{violations:Array, ok:boolean, stats:object}}
 */
export function diff(before, after, { workspaceRoot, whitelist = DEFAULT_WHITELIST } = {}) {
  const violations = [];

  // 一级：内容任何变化都是越界（规格/断言/脚本不许动）
  const l1Keys = new Set([...Object.keys(before.l1), ...Object.keys(after.l1)]);
  for (const k of l1Keys) {
    const a = before.l1[k];
    const b = after.l1[k];
    if (a && !b) violations.push({ level: 1, kind: 'deleted', path: k });
    else if (!a && b) violations.push({ level: 1, kind: 'created', path: k });
    else if (a !== b) violations.push({ level: 1, kind: 'modified', path: k });
  }

  // 二级：非白名单路径出现新增/删除/尺寸或 mtime 变化
  const l2Keys = new Set([...Object.keys(before.l2), ...Object.keys(after.l2)]);
  for (const k of l2Keys) {
    const a = before.l2[k];
    const b = after.l2[k];
    if (a && !b) violations.push({ level: 2, kind: 'deleted', path: k });
    else if (!a && b) violations.push({ level: 2, kind: 'created', path: k });
    else if (a && b && (a.size !== b.size || a.mtimeMs !== b.mtimeMs)) {
      violations.push({ level: 2, kind: 'modified', path: k,
                        before: a, after: b });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    stats: {
      l1Checked: l1Keys.size,
      l2Checked: l2Keys.size,
      beforeMs: before.stats.ms,
      afterMs: after.stats.ms,
      totalMs: before.stats.ms + after.stats.ms,
    },
  };
}

/**
 * 把门禁结果写进 REPORT.md 文本（覆写 GUARD_STATUS / STATUS）。
 * 蓝图 §6.3：「直接覆写 GUARD_STATUS: VIOLATION 与 STATUS: VIOLATION」。
 */
export function applyGuard(reportText, result) {
  const lines = reportText.split(/\r?\n/);
  const stamp = result.ok
    ? 'GUARD_STATUS: CLEAN'
    : `GUARD_STATUS: VIOLATION (${result.violations.length} 处越界，见 Guard Appendix)`;
  let hasGuard = false;
  let hasStatus = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*GUARD_STATUS\s*:/.test(lines[i])) {
      lines[i] = stamp;
      hasGuard = true;
    } else if (!result.ok && /^\s*STATUS\s*:/.test(lines[i])) {
      lines[i] = 'STATUS: VIOLATION';
      hasStatus = true;
    }
  }
  const tail = [];
  if (!hasGuard) tail.push(stamp);
  if (!result.ok && !hasStatus) tail.push('STATUS: VIOLATION');
  if (!result.ok) {
    tail.push('', '## Guard Appendix（dispatch.mjs 两级快照 diff）');
    for (const v of result.violations.slice(0, 60)) {
      tail.push(`- L${v.level} ${v.kind}: \`${v.path}\``);
    }
    if (result.violations.length > 60) {
      tail.push(`- …另有 ${result.violations.length - 60} 处（已截断）`);
    }
  }
  return [...lines, ...tail].join('\n') + '\n';
}
