# -*- coding: utf-8 -*-
"""om_batch.py — DSH (L2) 一条龙批处理入口，将多步串行命令压成单次调用。

子命令：
  verify-pack   补齐 gsap / 拦截 data-hidden / hyperframes check / pack_zip / snapshot
  ai-pipeline   串联 extract_ai -> compare_page -> graphics -> motion -> assemble -> hfcheck -> pack_zip
  render-verify 删除旧 MP4 -> 高码率 hyperframes render -> lib.verify_mp4 全量验收
  ledger        UTF-8 安全原子更新 task.json / 00-brief.md / TASKS.md
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
WORKSPACE = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
AI_EXTRACT_DIR = os.path.join(WORKSPACE, "tasks", "_reference", "tools", "ai-extract")
PACK_ZIP_PY = os.path.join(WORKSPACE, "tasks", "_reference", "tools", "pack_zip.py")

if AI_EXTRACT_DIR not in sys.path:
    sys.path.insert(0, AI_EXTRACT_DIR)

from lib import hfcheck  # noqa: E402


def _now_iso():
    tz = timezone(timedelta(hours=8))
    return datetime.now(tz).strftime("%Y-%m-%dT%H:%M:%S+08:00")


def _now_short():
    tz = timezone(timedelta(hours=8))
    return datetime.now(tz).strftime("%Y-%m-%d %H:%M")


def _abs(p):
    if not p:
        return ""
    return p if os.path.isabs(p) else os.path.abspath(os.path.join(WORKSPACE, p))


def _resolve_app_root():
    install_json = os.path.join(WORKSPACE, ".openmotion-home", "install.json")
    if os.path.exists(install_json):
        try:
            data = json.load(open(install_json, encoding="utf-8"))
            app_root = data.get("appRoot")
            if app_root and os.path.isdir(app_root):
                return app_root
        except Exception:
            pass
    apps = os.path.join(WORKSPACE, ".openmotion-home", "apps")
    if os.path.isdir(apps):
        for d in sorted(os.listdir(apps)):
            cand = os.path.join(apps, d)
            if os.path.isdir(cand):
                return cand
    raise SystemExit("[BLOCKED] 找不到 .openmotion-home/apps 下的 OpenMotion appRoot")


def _resolve_hf_cli():
    app_root = _resolve_app_root()
    cli = os.path.join(app_root, "node_modules", "hyperframes", "bin", "hyperframes.mjs")
    if not os.path.exists(cli):
        cli = os.path.join(app_root, "node_modules", "hyperframes", "dist", "cli.js")
    if not os.path.exists(cli):
        raise SystemExit(f"[BLOCKED] 找不到 hyperframes CLI: {cli}")
    return cli, app_root


def _run_step(label, cmd, env=None, cwd=WORKSPACE, timeout=900):
    t0 = time.time()
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    r = subprocess.run(
        cmd,
        cwd=cwd,
        env=merged_env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    dt = time.time() - t0
    status = "PASS" if r.returncode == 0 else "FAIL"
    print(f"[{label} {status}] ({dt:.2f}s) rc={r.returncode}")
    if r.returncode != 0:
        if r.stdout.strip():
            print("--- stdout (tail) ---\n" + "\n".join(r.stdout.strip().splitlines()[-25:]))
        if r.stderr.strip():
            print("--- stderr (tail) ---\n" + "\n".join(r.stderr.strip().splitlines()[-25:]))
    return r.returncode, r.stdout, r.stderr, dt


def _ensure_gsap_and_check_html(src_dir, app_root, task_id=""):
    """补齐 gsap.min.js、清理 03-work/_*.py（可选）、扫描 data-hidden 与抖动提示。"""
    assets_dir = os.path.join(src_dir, "assets")
    gsap_dst = os.path.join(assets_dir, "gsap.min.js")
    gsap_src = os.path.join(app_root, "node_modules", "gsap", "dist", "gsap.min.js")
    copied_gsap = False
    if not os.path.exists(gsap_dst) and os.path.exists(gsap_src):
        os.makedirs(assets_dir, exist_ok=True)
        shutil.copy2(gsap_src, gsap_dst)
        copied_gsap = True

    cleaned = []
    if task_id:
        work_dir = os.path.join(WORKSPACE, "tasks", task_id, "03-work")
        if os.path.isdir(work_dir):
            for fp in glob.glob(os.path.join(work_dir, "_*.py")):
                try:
                    os.remove(fp)
                    cleaned.append(os.path.basename(fp))
                except OSError:
                    pass

    hidden_re = re.compile(r"""\bdata-hidden(?:\s*=\s*(['"])\1)?(?=[\s>])""", re.I)
    jitter_re = re.compile(
        r"""(?:will-change\s*:|force3D\s*:\s*true|-webkit-font-smoothing\s*:\s*antialiased|text-rendering\s*:\s*geometricPrecision)""",
        re.I,
    )
    hidden_hits, jitter_hits = [], []
    for root, dirs, files in os.walk(src_dir):
        dirs[:] = [d for d in dirs if d not in (".hyperframes", "node_modules", "__pycache__")]
        for fn in files:
            if not fn.endswith((".html", ".htm")):
                continue
            fp = os.path.join(root, fn)
            rel = os.path.relpath(fp, src_dir).replace(os.sep, "/")
            txt = open(fp, encoding="utf-8", errors="ignore").read()
            if hidden_re.search(txt):
                hidden_hits.append(rel)
            if jitter_re.search(txt):
                jitter_hits.append(rel)

    return {
        "copiedGsap": copied_gsap,
        "cleanedTempPy": cleaned,
        "dataHiddenHits": hidden_hits,
        "jitterHints": jitter_hits,
    }


def _run_snapshot_cmd(hf_cli, target_dir, out_dir, at_expr, zoom="", zoom_scale=3, gpu=False):
    os.makedirs(out_dir, exist_ok=True)
    cmd = ["node", hf_cli, "snapshot", target_dir, "--at", at_expr, "--no-end", "-o", out_dir, "--json"]
    if zoom:
        cmd.extend(["--zoom", zoom, "--zoom-scale", str(zoom_scale)])
    if gpu:
        cmd.append("--browser-gpu")
    return _run_step(f"SNAPSHOT {os.path.basename(out_dir)}", cmd, timeout=300)


# ------------------------------------------------------------------ verify-pack

def cmd_verify_pack(args):
    src_dir = _abs(args.src)
    out_zip = _abs(args.out_zip)
    if not os.path.isdir(src_dir):
        print(f"[STEP 1/4 FAIL] 源码目录不存在: {src_dir}")
        return 1

    hf_cli, app_root = _resolve_hf_cli()
    t_prep = time.time()
    prep = _ensure_gsap_and_check_html(src_dir, app_root, args.task or "")
    if prep["dataHiddenHits"]:
        print(f"[STEP 1/4 FAIL] 检测到 data-hidden 残留: {prep['dataHiddenHits']}")
        return 1
    print(
        f"[STEP 1/4 PASS] ({time.time() - t_prep:.2f}s) "
        f"copiedGsap={prep['copiedGsap']} dataHidden=0 jitterHints={len(prep['jitterHints'])}"
    )

    # STEP 2: hyperframes check
    t_chk = time.time()
    parsed, _out, _err, _rc = hfcheck.run_check(
        src_dir,
        hf_cli=hf_cli,
        at_transitions=args.at_transitions,
        contrast=args.contrast,
    )
    eval_res = hfcheck.evaluate(parsed, require_motion=not args.allow_static)
    layers = eval_res.get("layers", {})
    err_sum = sum((v.get("errorCount") or 0) for v in layers.values())
    warn_sum = sum((v.get("warningCount") or 0) for v in layers.values())
    mo = (parsed or {}).get("motion") or {}
    co = layers.get("contrast") or {}
    cr = layers.get("craft") or {}
    print(
        f"[STEP 2/4 {eval_res['status']}] ({time.time() - t_chk:.2f}s) "
        f"motion.enabled={mo.get('enabled')} errors={err_sum} warnings={warn_sum}"
    )
    if eval_res["status"] != "PASS":
        for r in eval_res.get("reasons", []):
            print(f"  - {r}")
        for lname in hfcheck.LAYERS:
            sec = (parsed or {}).get(lname)
            if isinstance(sec, dict):
                for item in (sec.get("errors") or sec.get("issues") or [])[:10]:
                    print(f"  [{lname}] {json.dumps(item, ensure_ascii=False)}")
        return 1

    # STEP 3: pack_zip.py
    os.makedirs(os.path.dirname(out_zip), exist_ok=True)
    proj_dir = _abs(args.project_dir) if args.project_dir and args.project_dir.upper() != "NONE" else "NONE"
    rc_zip, _zout, _zerr, _zdt = _run_step(
        "STEP 3/4 PACK_ZIP",
        [sys.executable, PACK_ZIP_PY, proj_dir, src_dir, out_zip],
        timeout=180,
    )
    if rc_zip != 0 or not os.path.exists(out_zip):
        return 1

    # STEP 4: optional snapshots
    snap_files = []
    zoom_shots = []
    contact_sheet = ""
    final_frame = ""
    if args.snap_dir and args.at:
        snap_dir = _abs(args.snap_dir)
        shutil.rmtree(snap_dir, ignore_errors=True)
        rc_s, _so, _se, _sdt = _run_snapshot_cmd(hf_cli, src_dir, snap_dir, args.at, gpu=args.browser_gpu)
        if rc_s != 0:
            return 1
        cs = os.path.join(snap_dir, "contact-sheet.jpg")
        if os.path.exists(cs):
            contact_sheet = cs
        snap_files = sorted(glob.glob(os.path.join(snap_dir, "frame-*.png")))
        if snap_files:
            final_frame = snap_files[-1]

        for zspec in args.zoom or []:
            parts = zspec.split("|")
            if len(parts) < 2:
                print(f"[STEP 4/4 FAIL] --zoom 格式应为 at|selector|scale|subdir: {zspec}")
                return 1
            z_at = parts[0].strip()
            z_sel = parts[1].strip()
            z_scale = int(parts[2].strip()) if len(parts) > 2 and parts[2].strip() else 3
            z_sub = parts[3].strip() if len(parts) > 3 and parts[3].strip() else f"zoom-{len(zoom_shots)+1}"
            z_out = os.path.join(snap_dir, z_sub)
            rc_z, _zo, _ze, _zdt = _run_snapshot_cmd(
                hf_cli, src_dir, z_out, z_at, zoom=z_sel, zoom_scale=z_scale, gpu=args.browser_gpu
            )
            if rc_z != 0:
                return 1
            zoom_shots.extend(sorted(glob.glob(os.path.join(z_out, "frame-*.png"))))
        print(f"[STEP 4/4 PASS] frames={len(snap_files)} zoomShots={len(zoom_shots)}")
    else:
        print("[STEP 4/4 SKIP] 未指定 --snap-dir/--at，跳过抽帧")

    contrast_str = (
        f"PASS ({co.get('passed')}/{co.get('checked')})"
        if co.get("enabled") and co.get("ok")
        else ("PASS" if not co else f"WARN/FAIL ({co})")
    )
    craft_str = (
        f"WARN {cr.get('warningCount')}"
        if (cr.get("warningCount") or 0) > 0
        else "PASS"
    )
    summary = {
        "status": "PASS",
        "srcDir": src_dir,
        "zipPath": out_zip,
        "zipMB": round(os.path.getsize(out_zip) / 1048576, 2),
        "motionEnabled": mo.get("enabled"),
        "checkErrors": err_sum,
        "checkWarnings": warn_sum,
        "checkContrast": contrast_str,
        "checkCraft": craft_str,
        "contactSheet": contact_sheet or "NONE",
        "finalFrame": final_frame or "NONE",
        "zoomShots": zoom_shots,
        "layers": layers,
        "prep": prep,
    }
    if args.json:
        jp = _abs(args.json)
        os.makedirs(os.path.dirname(jp), exist_ok=True)
        json.dump(summary, open(jp, "w", encoding="utf-8"), ensure_ascii=False, indent=2)

    print("CHECK_STATUS: PASS")
    print(f"MOTION_ENABLED: {mo.get('enabled')}")
    print(f"CHECK_ERRORS: {err_sum}")
    print(f"CHECK_WARNINGS: {warn_sum}")
    print(f"CHECK_CONTRAST: {contrast_str}")
    print(f"CHECK_CRAFT: {craft_str}")
    print(f"ZIP_PATH: {out_zip}")
    print(f"CONTACT_SHEET: {summary['contactSheet']}")
    print(f"FINAL_FRAME: {summary['finalFrame']}")
    print("ZOOM_SHOTS: " + (",".join(zoom_shots) if zoom_shots else "NONE"))
    print("BATCH_STATUS: PASS")
    return 0


# ------------------------------------------------------------------ ai-pipeline

def cmd_ai_pipeline(args):
    ai_path = _abs(args.ai_path)
    work_dir = _abs(args.work_dir)
    if not os.path.exists(ai_path):
        print(f"[STEP 1/7 FAIL] 设计稿不存在: {ai_path}")
        return 1

    os.makedirs(work_dir, exist_ok=True)
    ext_dir = os.path.join(work_dir, "extracted")
    gfx_dir = os.path.join(work_dir, "gfx")
    mot_dir = os.path.join(work_dir, "motion_pages")
    proj_dir = os.path.join(work_dir, "project")
    out_zip = _abs(args.out_zip) if args.out_zip else os.path.join(work_dir, "bundle.zip")
    env_py = {"PYTHONPATH": AI_EXTRACT_DIR}

    rc, _, _, _ = _run_step(
        "STEP 1/7 EXTRACT_AI",
        [
            sys.executable,
            os.path.join(AI_EXTRACT_DIR, "extract_ai.py"),
            ai_path,
            ext_dir,
            "--pages", args.pages,
            "--canvas-w", str(args.canvas_w),
            "--font-mode", args.font_mode,
            "--hide-layers", args.hide_layers,
            "--duration", str(args.duration),
        ],
        env=env_py,
        timeout=900,
    )
    if rc != 0:
        return 1

    if not args.skip_compare:
        page_dirs = sorted(
            d for d in os.listdir(ext_dir)
            if d.startswith("p") and os.path.exists(os.path.join(ext_dir, d, "blocks.json"))
        )
        if not page_dirs:
            print(f"[STEP 2/7 FAIL] 未找到已提取页面目录: {ext_dir}")
            return 1
        for pd in page_dirs:
            pdir = os.path.join(ext_dir, pd)
            rc, cout, _, _ = _run_step(
                f"STEP 2/7 COMPARE_PAGE {pd}",
                [sys.executable, "-m", "lib.compare_page", pdir, "--scale", str(args.compare_scale)],
                env=env_py,
                timeout=300,
            )
            if cout.strip():
                print("  " + cout.strip().splitlines()[0])
            if rc != 0:
                return 1
    else:
        print("[STEP 2/7 SKIP] 跳过 compare_page")

    if not args.static_only:
        rc, _, _, _ = _run_step(
            "STEP 3/7 GRAPHICS",
            [
                sys.executable, "-m", "lib.graphics",
                ai_path, ext_dir, gfx_dir,
                "--pages", args.pages,
                "--canvas-w", str(args.canvas_w),
            ],
            env=env_py,
            timeout=600,
        )
        if rc != 0:
            return 1

        mot_cmd = [
            sys.executable, "-m", "lib.motion",
            ext_dir, mot_dir,
            "--duration", str(args.duration),
            "--fps", str(args.fps),
            "--gfx-dir", gfx_dir,
        ]
        if args.no_stagger_lines:
            mot_cmd.append("--no-stagger-lines")
        rc, _, _, _ = _run_step("STEP 4/7 MOTION", mot_cmd, env=env_py, timeout=300)
        if rc != 0:
            return 1
        assemble_src = mot_dir
    else:
        print("[STEP 3/7 SKIP] static-only 跳过 graphics")
        print("[STEP 4/7 SKIP] static-only 跳过 motion")
        assemble_src = ext_dir

    asm_cmd = [
        sys.executable, "-m", "lib.assemble",
        assemble_src, proj_dir,
        "--title", args.title,
        "--duration", str(args.duration),
        "--fps", str(args.fps),
    ]
    if args.static_only:
        asm_cmd.append("--allow-static")
    rc, _, _, _ = _run_step("STEP 5/7 ASSEMBLE", asm_cmd, env=env_py, timeout=180)
    if rc != 0:
        return 1

    chk_cmd = [
        sys.executable, "-m", "lib.hfcheck",
        proj_dir, "--at-transitions", "--contrast",
    ]
    if args.static_only:
        chk_cmd.append("--allow-static")
    rc, _, _, _ = _run_step("STEP 6/7 HFCHECK", chk_cmd, env=env_py, timeout=600)
    if rc != 0:
        return 1

    rc, _, _, _ = _run_step(
        "STEP 7/7 PACK_ZIP",
        [sys.executable, PACK_ZIP_PY, "NONE", proj_dir, out_zip],
        timeout=180,
    )
    if rc != 0:
        return 1

    print(f"PROJECT_BUILD_DIR: {proj_dir}")
    print(f"ZIP_PATH: {out_zip}")
    print("BATCH_STATUS: PASS")
    return 0


# ---------------------------------------------------------------- render-verify

def cmd_render_verify(args):
    proj_dir = _abs(args.project_dir)
    out_mp4 = _abs(args.out_mp4)
    hf_cli, app_root = _resolve_hf_cli()
    fix_mjs = os.path.join(app_root, "shared", "hyperframes-capture-fix.mjs").replace("\\", "/")

    prep = _ensure_gsap_and_check_html(proj_dir, app_root, args.task or "")
    if prep["dataHiddenHits"]:
        print(f"[STEP 1/3 FAIL] 检测到 data-hidden 残留，阻断渲染: {prep['dataHiddenHits']}")
        return 1
    if os.path.exists(out_mp4):
        os.remove(out_mp4)
    os.makedirs(os.path.dirname(out_mp4), exist_ok=True)
    print(f"[STEP 1/3 PASS] data-hidden=0, 已清理同名旧 MP4")

    render_cmd = [
        "node", hf_cli, "render", proj_dir,
        "-o", out_mp4,
        "-f", str(args.fps),
        "--video-bitrate", args.video_bitrate,
        "--max-bitrate", args.max_bitrate,
        "--buffer-size", args.buffer_size,
        "--keyframe-interval", str(args.keyframe_interval),
    ]
    if args.browser_gpu:
        render_cmd.append("--browser-gpu")
    env_render = {
        "NODE_OPTIONS": f"--import=file:///{fix_mjs}",
        "NODE_DISABLE_COMPILE_CACHE": "1",
    }
    rc, _, _, _ = _run_step("STEP 2/3 RENDER", render_cmd, env=env_render, timeout=1800)
    if rc != 0 or not os.path.exists(out_mp4):
        return 1

    v_cmd = [
        sys.executable, "-m", "lib.verify_mp4", out_mp4,
        "--scenes", str(args.scenes),
        "--scene-dur", str(args.scene_dur),
        "--fps", str(args.fps),
    ]
    if args.still_at:
        v_cmd.extend(["--still-at", args.still_at])
    if args.kf_dir:
        v_cmd.extend(["--out-dir", _abs(args.kf_dir)])
    if args.json:
        v_cmd.extend(["--json", _abs(args.json)])
    rc, _, _, _ = _run_step("STEP 3/3 VERIFY_MP4", v_cmd, env={"PYTHONPATH": AI_EXTRACT_DIR}, timeout=600)
    if rc != 0:
        return 1

    print(f"MP4_PATH: {out_mp4}")
    print("BATCH_STATUS: PASS")
    return 0


# ---------------------------------------------------------------------- ledger

def cmd_ledger(args):
    task_id = args.task
    task_dir = os.path.join(WORKSPACE, "tasks", task_id)
    tj_path = os.path.join(task_dir, "task.json")
    br_path = os.path.join(task_dir, "00-brief.md")
    tasks_md = os.path.join(WORKSPACE, "TASKS.md")

    if not os.path.isdir(task_dir):
        print(f"[LEDGER FAIL] 任务目录不存在: {task_dir}")
        return 1

    # 1. task.json
    if os.path.exists(tj_path):
        tj = json.load(open(tj_path, encoding="utf-8-sig"))
        if args.title:
            tj["title"] = args.title
        if args.status:
            tj["status"] = args.status
        tj["updatedAt"] = _now_iso()
        om = tj.setdefault("openmotion", {})
        if args.project_id:
            om["projectId"] = args.project_id
        if args.title:
            om["title"] = args.title
        if args.version_id:
            om["currentVersionId"] = args.version_id
        if args.revision:
            om["expectedRevision"] = args.revision
        if args.preview_url:
            om["previewUrl"] = args.preview_url
        if args.note:
            notes = tj.setdefault("notes", [])
            if args.note not in notes:
                notes.append(args.note)
        json.dump(tj, open(tj_path, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
        print(f"[LEDGER 1/3 PASS] updated {tj_path}")

    # 2. 00-brief.md
    if os.path.exists(br_path) and (args.brief_note or args.project_id or args.preview_url):
        txt = open(br_path, encoding="utf-8-sig").read()
        add_lines = []
        if args.brief_note:
            add_lines.append(f"- `{_now_short()}` {args.brief_note}")
        if args.project_id:
            add_lines.append(f"- OpenMotion：`projectId={args.project_id}`" + (f" · `versionId={args.version_id}`" if args.version_id else ""))
        if args.preview_url:
            add_lines.append(f"- Studio 预览：{args.preview_url}")
        if add_lines:
            txt = txt.rstrip() + "\n" + "\n".join(add_lines) + "\n"
            open(br_path, "w", encoding="utf-8", newline="\n").write(txt)
        print(f"[LEDGER 2/3 PASS] updated {br_path}")

    # 3. TASKS.md (only edit the matching row, or prepend under ## 活跃任务)
    if os.path.exists(tasks_md):
        lines = open(tasks_md, encoding="utf-8-sig").read().splitlines()
        title = args.title or (json.load(open(tj_path, encoding="utf-8-sig")).get("title") if os.path.exists(tj_path) else task_id)
        status = args.status or (json.load(open(tj_path, encoding="utf-8-sig")).get("status") if os.path.exists(tj_path) else "building")
        pid = args.project_id or "-"
        ver = args.version_label or "-"
        remark = args.remark or args.note or "-"
        new_row = f"| {task_id} | {title} | {status} | {pid} | {ver} | {_now_short()} | {remark} |"

        hit_idx = [i for i, ln in enumerate(lines) if re.match(rf"^\|\s*{re.escape(task_id)}\s*\|", ln)]
        if len(hit_idx) > 1:
            print(f"[LEDGER FAIL] TASKS.md 命中多行 {task_id}")
            return 1
        if len(hit_idx) == 1:
            lines[hit_idx[0]] = new_row
        else:
            inserted = False
            for i, ln in enumerate(lines):
                if ln.startswith("|---"):
                    lines.insert(i + 1, new_row)
                    inserted = True
                    break
            if not inserted:
                print("[LEDGER FAIL] TASKS.md 找不到表头分隔行 |---|")
                return 1
        out_txt = "\n".join(lines) + "\n"
        open(tasks_md, "w", encoding="utf-8", newline="\n").write(out_txt)
        # Assert exactly 1 hit after write
        chk_hits = [ln for ln in out_txt.splitlines() if re.match(rf"^\|\s*{re.escape(task_id)}\s*\|", ln)]
        assert len(chk_hits) == 1, f"TASKS.md assert failed: {len(chk_hits)}"
        print(f"[LEDGER 3/3 PASS] updated {tasks_md}")

    print("BATCH_STATUS: PASS")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="DSH 批处理工具（压缩串行 pwsh 步数）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_vp = sub.add_parser("verify-pack", help="检查 + pack_zip + 可选 snapshot")
    p_vp.add_argument("--src", required=True)
    p_vp.add_argument("--out-zip", required=True)
    p_vp.add_argument("--project-dir", default="NONE")
    p_vp.add_argument("--task", default="")
    p_vp.add_argument("--snap-dir", default="")
    p_vp.add_argument("--at", default="")
    p_vp.add_argument("--zoom", action="append", default=[], help="at|selector|scale|subdir")
    p_vp.add_argument("--at-transitions", action="store_true")
    p_vp.add_argument("--contrast", action="store_true")
    p_vp.add_argument("--allow-static", action="store_true")
    p_vp.add_argument("--browser-gpu", action="store_true")
    p_vp.add_argument("--json", default="")

    p_ai = sub.add_parser("ai-pipeline", help="一键串联 .ai 全管线")
    p_ai.add_argument("--ai-path", required=True)
    p_ai.add_argument("--work-dir", required=True)
    p_ai.add_argument("--title", required=True)
    p_ai.add_argument("--out-zip", default="")
    p_ai.add_argument("--pages", default="all")
    p_ai.add_argument("--canvas-w", type=int, default=1920)
    p_ai.add_argument("--duration", type=float, default=6.0)
    p_ai.add_argument("--fps", type=int, default=30)
    p_ai.add_argument("--font-mode", default="common")
    p_ai.add_argument("--hide-layers", default="auto")
    p_ai.add_argument("--compare-scale", type=int, default=2)
    p_ai.add_argument("--skip-compare", action="store_true")
    p_ai.add_argument("--static-only", action="store_true")
    p_ai.add_argument("--no-stagger-lines", action="store_true")

    p_rv = sub.add_parser("render-verify", help="高码率直出 MP4 + verify_mp4")
    p_rv.add_argument("--project-dir", required=True)
    p_rv.add_argument("--out-mp4", required=True)
    p_rv.add_argument("--task", default="")
    p_rv.add_argument("--fps", type=int, default=30)
    p_rv.add_argument("--video-bitrate", default="25M")
    p_rv.add_argument("--max-bitrate", default="32M")
    p_rv.add_argument("--buffer-size", default="64M")
    p_rv.add_argument("--keyframe-interval", type=int, default=2)
    p_rv.add_argument("--scenes", type=int, default=1)
    p_rv.add_argument("--scene-dur", type=float, default=6.0)
    p_rv.add_argument("--still-at", default="")
    p_rv.add_argument("--kf-dir", default="")
    p_rv.add_argument("--json", default="")
    p_rv.add_argument("--browser-gpu", action="store_true")

    p_ld = sub.add_parser("ledger", help="UTF-8 更新 task.json / 00-brief.md / TASKS.md")
    p_ld.add_argument("--task", required=True)
    p_ld.add_argument("--title", default="")
    p_ld.add_argument("--status", default="")
    p_ld.add_argument("--project-id", default="")
    p_ld.add_argument("--version-id", default="")
    p_ld.add_argument("--revision", default="")
    p_ld.add_argument("--preview-url", default="")
    p_ld.add_argument("--version-label", default="")
    p_ld.add_argument("--note", default="")
    p_ld.add_argument("--brief-note", default="")
    p_ld.add_argument("--remark", default="")

    a = ap.parse_args(argv)
    if a.cmd == "verify-pack":
        return cmd_verify_pack(a)
    if a.cmd == "ai-pipeline":
        return cmd_ai_pipeline(a)
    if a.cmd == "render-verify":
        return cmd_render_verify(a)
    if a.cmd == "ledger":
        return cmd_ledger(a)
    return 2


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
