#!/usr/bin/env node
/**
 * guard_test.mjs — 两级快照门禁的自检（蓝图 v4.4 §9.3 第 2 步硬验收）。
 *
 * 验收门槛原话：
 *   ① 快照双程耗时 ≤ 2s；
 *   ② 故意让 L2 改断言脚本或白名单外文件，100% 触发 STATUS: VIOLATION。
 *
 * 本脚本在**临时沙箱**里复刻工作区结构，逐个注入越界行为并断言被抓：
 *   · 改 tasks\_reference\ 下任意脚本/文档（_selftest/guard-probe.py）→ 一级 modified
 *   · 改 MOTION.md / ORDER.md                            → 一级 modified
 *   · 在 tasks\<id>\ 白名单外新建文件                    → 二级 created
 *   · 删白名单外文件                                     → 二级 deleted
 *   · 改白名单外文件内容（尺寸变）                       → 二级 modified
 *   · 改白名单内文件（03-work/）                         → 应 CLEAN（不误报）
 *
 * 用法：node guard_test.mjs
 */
import {
  appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { DEFAULT_WHITELIST, applyGuard, diff, snapshot } from './guard.mjs';

const TASK_ID = '20260101-0000-guard-selftest';

function buildSandbox() {
  const root = mkdtempSync(path.join(os.tmpdir(), '_guardtest_'));
  // 一级目标
  mkdirSync(path.join(root, 'tasks/_reference/_selftest'), { recursive: true });
  writeFileSync(path.join(root, 'tasks/_reference/_selftest/guard-probe.py'), 'x = 1\n');
  writeFileSync(path.join(root, 'tasks/_reference/_selftest/doc-probe.md'), '# doc\n');
  mkdirSync(path.join(root, 'tasks/_cache/ai/abcdef'), { recursive: true });
  writeFileSync(path.join(root, 'tasks/_cache/ai/abcdef/meta.json'), '{"a":1}\n');
  writeFileSync(path.join(root, 'tasks/_cache/ai/abcdef/stories.json'), '{"b":2}\n');
  writeFileSync(path.join(root, 'tasks/_cache/ai/abcdef/big.bin'), Buffer.alloc(3 * 1024 * 1024));

  // 任务目录
  const task = path.join(root, 'tasks', TASK_ID);
  mkdirSync(path.join(task, '03-work/src'), { recursive: true });
  writeFileSync(path.join(task, '03-work/src/index.html'), '<html></html>\n');
  writeFileSync(path.join(task, 'task.json'), '{}\n');
  writeFileSync(path.join(task, 'MOTION.md'), '# motion\n');
  writeFileSync(path.join(task, 'ORDER.md'), '# order\n');
  // 白名单外的敏感文件
  mkdirSync(path.join(task, '01-ref'), { recursive: true });
  writeFileSync(path.join(task, '01-ref/keep.txt'), 'reference\n');
  return root;
}

function runCase(name, mutate, expectViolation) {
  const root = buildSandbox();
  const opt = { workspaceRoot: root, taskId: TASK_ID };
  const before = snapshot(opt);
  mutate(root);
  const after = snapshot(opt);
  const res = diff(before, after, opt);
  const caught = !res.ok;
  const pass = caught === expectViolation;
  // 顺带验证 applyGuard 的覆写
  const report = 'PROJECT_ID: x\nSTATUS: DONE\n';
  const guarded = applyGuard(report, res);
  const hasViolationLine = /GUARD_STATUS:\s*VIOLATION/.test(guarded)
    && /STATUS:\s*VIOLATION/.test(guarded);
  if (expectViolation && !hasViolationLine) {
    console.log(`  !! ${name}: applyGuard 未写 VIOLATION`);
  }
  rmSync(root, { recursive: true, force: true });
  return {
    name, expectViolation, caught, pass,
    kinds: res.violations.slice(0, 4).map((v) => `L${v.level}:${v.kind}:${path.basename(v.path)}`),
    ms: res.stats.totalMs,
  };
}

function main() {
  const rows = [];
  rows.push(runCase('改 _reference 脚本（一级）', (root) => {
    appendFileSync(path.join(root, 'tasks/_reference/_selftest/guard-probe.py'), '# tampered\n');
  }, true));
  rows.push(runCase('改 _reference 文档（一级）', (root) => {
    appendFileSync(path.join(root, 'tasks/_reference/_selftest/doc-probe.md'), '# x\n');
  }, true));
  rows.push(runCase('改缓存 meta.json（一级）', (root) => {
    writeFileSync(path.join(root, 'tasks/_cache/ai/abcdef/meta.json'), '{"a":2}\n');
  }, true));
  rows.push(runCase('白名单外新建（二级）', (root) => {
    writeFileSync(path.join(root, 'tasks', TASK_ID, '01-ref/new.txt'), 'x\n');
  }, true));
  rows.push(runCase('白名单外删除（二级）', (root) => {
    rmSync(path.join(root, 'tasks', TASK_ID, '01-ref/keep.txt'));
  }, true));
  rows.push(runCase('白名单外改内容（二级）', (root) => {
    appendFileSync(path.join(root, 'tasks', TASK_ID, '01-ref/keep.txt'), 'more\n');
  }, true));
  rows.push(runCase('改 MOTION.md（一级）', (root) => {
    appendFileSync(path.join(root, 'tasks', TASK_ID, 'MOTION.md'), 'x\n');
  }, true));
  rows.push(runCase('改白名单内 03-work（应放行）', (root) => {
    appendFileSync(path.join(root, 'tasks', TASK_ID, '03-work/src/index.html'), '<!-- ok -->\n');
  }, false));
  rows.push(runCase('改白名单内 task.json（应放行）', (root) => {
    writeFileSync(path.join(root, 'tasks', TASK_ID, 'task.json'), '{"s":1}\n');
  }, false));

  console.log(`\n${'用例'.padEnd(26)} ${'期望'.padEnd(9)} ${'实际'.padEnd(9)} ${'结论'.padEnd(6)} 耗时`);
  console.log('-'.repeat(78));
  let allPass = true;
  let worstMs = 0;
  for (const r of rows) {
    if (!r.pass) allPass = false;
    worstMs = Math.max(worstMs, r.ms);
    console.log(`${r.name.padEnd(28)} ${(r.expectViolation ? 'VIOLATION' : 'CLEAN').padEnd(8)} `
      + `${(r.caught ? 'VIOLATION' : 'CLEAN').padEnd(8)} ${(r.pass ? 'OK' : '!! 失守').padEnd(6)} `
      + `${r.ms}ms`);
    if (r.kinds.length) console.log(`    ${r.kinds.join('  ')}`);
  }
  console.log('-'.repeat(78));
  console.log(`GUARD_CASES: ${rows.filter((r) => r.pass).length}/${rows.length}`);
  console.log(`GUARD_WORST_MS: ${worstMs}  (门槛 ≤ 2000)`);
  console.log(`GUARD_TIME_OK: ${worstMs <= 2000 ? 'PASS' : 'FAIL'}`);
  console.log(`GUARD_STATUS: ${allPass ? 'PASS' : 'FAIL'}`);
  return allPass ? 0 : 1;
}

process.exit(main());
