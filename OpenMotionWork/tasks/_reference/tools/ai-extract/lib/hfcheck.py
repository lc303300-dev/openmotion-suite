# -*- coding: utf-8 -*-
"""hfcheck.py — 封装 `hyperframes check --json` 并**焊死 motion 误读**。

    python hfcheck.py <project_dir> [--at-transitions] [--contrast] [--json out.json]

## 病根（蓝图 v4.5 §7.2 门禁 2）

`hyperframes check` 对一个**完全静止**的工程会返回：

    "ok": true,
    "motion": { "ok": true, "enabled": false, "samples": 0, ... }

`ok: true` + `errorCount: 0` 看起来是「检查通过」，实际是
**「没有动效可检查」**——`enabled: false` 意味着 motion 这一整层被跳过了。
历史那次 50 秒静止 PPT 全绿通过，就是被这个 `ok: true` 骗过去的。

本模块把它变成**显式判据**：

    motion.enabled !== true  ->  CHECK_FAIL（不许记成 0 error）

另外同时校验其余各层（lint / runtime / layout / contrast / craft），
任一 `ok !== true` 或 `errorCount > 0` 都判 FAIL，并把**原始字段**打印出来
（不只打汇总，防止再次误读）。

## 退出码

    0 = 全层通过且 motion.enabled === true
    1 = 任一失败
    2 = 无法解析 check 输出
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
WORKSPACE = os.path.abspath(os.path.join(HERE, "..", "..", "..", "..", ".."))


def find_hf_cli(explicit=""):
    if explicit:
        return os.path.abspath(explicit)
    apps = os.path.join(WORKSPACE, ".openmotion-home", "apps")
    if os.path.isdir(apps):
        for d in sorted(os.listdir(apps)):
            p = os.path.join(apps, d, "node_modules", "hyperframes", "bin",
                             "hyperframes.mjs")
            if os.path.exists(p):
                return p
    raise SystemExit("找不到 hyperframes CLI，请用 --hf-cli 指定")


def run_check(project_dir, hf_cli="", at_transitions=False, contrast=False,
              timeout=900):
    """跑 check 并返回 (parsed_dict, raw_stdout, raw_stderr, returncode)。"""
    cli = find_hf_cli(hf_cli)
    cmd = ["node", cli, "check", os.path.abspath(project_dir), "--json"]
    if at_transitions:
        cmd.append("--at-transitions")
    if contrast:
        cmd.append("--contrast")
    r = subprocess.run(cmd, check=False, capture_output=True, timeout=timeout,
                       cwd=WORKSPACE)
    out = r.stdout.decode("utf-8", "replace")
    err = r.stderr.decode("utf-8", "replace")
    # stdout 里混着进度行，取最后一个完整 JSON 对象
    i = out.find('{\n  "ok"')
    if i < 0:
        i = out.rfind("\n{")
    parsed = None
    if i >= 0:
        try:
            parsed = json.loads(out[i:])
        except Exception:
            parsed = None
    return parsed, out, err, r.returncode


LAYERS = ("lint", "runtime", "layout", "motion", "contrast", "craft")


def evaluate(parsed, require_motion=True):
    """把 check 结果翻译成显式判据。返回 dict{status, reasons[], layers{}}。"""
    if not parsed:
        return {"status": "FAIL",
                "reasons": ["无法解析 hyperframes check 输出"],
                "layers": {}}

    layers = {}
    reasons = []
    for name in LAYERS:
        sec = parsed.get(name)
        if not isinstance(sec, dict):
            continue
        layers[name] = {
            "ok": sec.get("ok"),
            "enabled": sec.get("enabled"),
            "errorCount": sec.get("errorCount"),
            "warningCount": sec.get("warningCount"),
            "checked": sec.get("checked"),
            "passed": sec.get("passed"),
            "samples": sec.get("samples"),
        }
        if sec.get("ok") is not True:
            reasons.append("%s.ok != true" % name)
        if (sec.get("errorCount") or 0) > 0:
            reasons.append("%s.errorCount=%s" % (name, sec.get("errorCount")))

    # ---- 核心：motion 必须真的启用过
    mo = parsed.get("motion") or {}
    if require_motion:
        if mo.get("enabled") is not True:
            reasons.append(
                "motion.enabled=%r（**动效层被跳过**，不是 0 error，是没检查）"
                % mo.get("enabled"))
        if (mo.get("samples") or 0) <= 0:
            reasons.append("motion.samples=%r（动效采样数为 0）" % mo.get("samples"))

    if parsed.get("ok") is not True:
        reasons.append("顶层 ok != true")

    return {
        "status": "PASS" if not reasons else "FAIL",
        "reasons": reasons,
        "layers": layers,
        "topOk": parsed.get("ok"),
    }


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("project_dir")
    ap.add_argument("--hf-cli", default="")
    ap.add_argument("--at-transitions", action="store_true")
    ap.add_argument("--contrast", action="store_true")
    ap.add_argument("--allow-static", action="store_true",
                    help="允许 motion.enabled=false（仅静态单页阶段）")
    ap.add_argument("--json", default="")
    a = ap.parse_args(argv)

    parsed, out, err, rc = run_check(
        a.project_dir, a.hf_cli, a.at_transitions, a.contrast)
    res = evaluate(parsed, require_motion=not a.allow_static)

    print("=" * 72)
    print("hyperframes check 原始 motion 字段：")
    mo = (parsed or {}).get("motion")
    print(json.dumps(mo, ensure_ascii=False, indent=1) if mo else "  (缺 motion 段)")
    print("-" * 72)
    print("%-10s %-6s %-8s %-9s %-9s %s"
          % ("layer", "ok", "enabled", "errors", "warnings", "checked/passed"))
    for name, v in res["layers"].items():
        print("%-10s %-6s %-8s %-9s %-9s %s/%s"
              % (name, v["ok"], v["enabled"], v["errorCount"],
                 v["warningCount"], v["checked"], v["passed"]))
    print("-" * 72)
    if res["status"] != "PASS":
        print("CHECK_FAIL 原因：")
        for r in res["reasons"]:
            print("  -", r)
    print("CHECK_STATUS: %s" % res["status"])
    print("MOTION_ENABLED: %r" % (mo or {}).get("enabled"))
    print("=" * 72)

    if a.json:
        json.dump({"status": res["status"], "reasons": res["reasons"],
                   "layers": res["layers"], "motionRaw": mo},
                  open(a.json, "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
    return 0 if res["status"] == "PASS" else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
