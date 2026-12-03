# -*- coding: utf-8 -*-
"""extract_ai.py — `.ai` 设计稿 → 可编辑静态工程页（蓝图 §3.1 / §9.2）。

    python extract_ai.py <ai> <out_dir> [options]

    --pages 1,3-5|all     要处理的画板（**单页秒级闭合**：--pages 1 只建第 1 页）
    --canvas-w 1920       目标画布长边
    --render-w 3840       背景位图渲染宽度（**显式注入，禁靠环境变量默认**）
    --flavor woff2|ttf    字体子集格式（woff2 需 brotli，缺则自动回落 ttf）
    --duration 5.0        每页场景时长（秒）
    --json <path>         复用/导出解析产物（默认走 tasks\\_cache\\ai 共享缓存）
    --refresh-cache       强制重解析 .ai
    --force-bg            强制重建 full.png / bg.png

## 这个脚本相对历史 `gen_from_ai.py` 的六处硬改造（蓝图 §3.1）

| # | 改造 | 历史问题 |
|---|---|---|
| 1 | `--pages` 单页模式 | 历史无此参数，改一个参数要全本重跑 10 页 |
| 2 | **保留轴 VF 全本单次子集化** | `instantiateVariableFont` ~60s/字重，10 页吃掉 15 分钟 |
| 3 | `.ai` 解析缓存外置到 `tasks\\_cache\\ai\\<sha256>` | 缓存在任务目录里，删目录＝丢缓存，每轮重解析 1–2 分钟 |
| 4 | `AI_RENDER_W` **显式**注入 | 靠环境变量默认 2440，与 1920 画布换算静默漂移 |
| 5 | `_bg_sig.txt` 升级为 `ai_sha256 + render_w + layers + scriptVersion` | 旧签名缺 sha256 与宽度，换文件/换宽度都命中错误缓存 |
| 6 | `pages.spec.json` Schema 校验 | 历史产物无 schema，字段漂移无人发现 |

## 产出

    <out>/pNN/
        index.html        可编辑静态页（真 DOM 逐字 span）
        assets/bg.png     抹字底图
        assets/fonts/*    全本共享的可变字体子集（每字体 1 份）
        assets/hl_*.png   字形蒙版（扫光用）
        assets/tex_*.png  纹理填充裁切
        full.png          真值渲染（颜色/墨迹来源）
        blocks.json       本页 block 元数据
        _bg_sig.txt       升级后的背景签名
    <out>/pages.spec.json   整本几何真值（外置，供 MOTION.md 引用）
    <out>/manifest.json     本次运行摘要（字体计划 / 耗时 / 警告）
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from lib import aicache, bgrender, bgclean, fonts as fontlib, geometry, html as htmllib  # noqa: E402
from lib import pagespec, pixels, vfont  # noqa: E402

SCHEMA = 1


# ------------------------------------------------------------------ args
def parse_pages(arg, total):
    if not arg or arg.lower() == "all":
        return list(range(1, total + 1))
    out = []
    for tok in arg.replace(" ", "").split(","):
        if not tok:
            continue
        if "-" in tok:
            a, b = tok.split("-", 1)
            out.extend(range(int(a), int(b) + 1))
        else:
            out.append(int(tok))
    return [p for p in out if 1 <= p <= total]


def asc_desc_of(path):
    from fontTools.ttLib import TTFont
    f = TTFont(path, lazy=True)
    upm = f["head"].unitsPerEm
    return f["hhea"].ascent / upm, -f["hhea"].descent / upm


# ------------------------------------------------------------------ schema
def validate_spec(spec):
    """pages.spec.json Schema 校验（蓝图 §3.1 第 6 项）。返回错误列表。"""
    errs = []
    if spec.get("schema") != SCHEMA:
        errs.append("schema 版本不符：%r" % spec.get("schema"))
    for k in ("page", "artboard", "frame", "blocks"):
        if k not in spec:
            errs.append("缺字段 %s" % k)
    fr = spec.get("frame") or {}
    for k in ("canvas_w", "canvas_h", "render_w", "scale", "isc", "r2c"):
        if k not in fr:
            errs.append("frame 缺字段 %s" % k)
    for b in spec.get("blocks", []):
        for k in ("id", "text", "lines", "font", "weight", "fill", "ink"):
            if k not in b:
                errs.append("block %s 缺字段 %s" % (b.get("id"), k))
        for ln in b.get("lines", []):
            for k in ("text", "baseline", "x", "glyphs"):
                if k not in ln:
                    errs.append("block %s 行缺字段 %s" % (b.get("id"), k))
        # 字重必须是钳位后的数值，不能是名字
        if not isinstance(b.get("weight"), (int, float)):
            errs.append("block %s weight 非数值：%r" % (b.get("id"), b.get("weight")))
    return errs


# ------------------------------------------------------------------ main
def main(argv=None):
    ap = argparse.ArgumentParser(
        description=".ai → 可编辑静态工程页（保留轴 VF 单次子集化）")
    ap.add_argument("ai")
    ap.add_argument("out")
    ap.add_argument("--pages", default="all",
                    help="1,3-5 或 all（默认 all）")
    ap.add_argument("--canvas-w", type=int, default=1920)
    ap.add_argument("--render-w", type=int, default=3840)
    ap.add_argument("--flavor", default="woff2", choices=["woff2", "ttf"])
    ap.add_argument("--hide-layers", default="auto",
                    help="图层式出图：auto=自动隐藏文字层 MC2（AI 标准导出，零残留）；"
                         "none=旧行为（redact 抹字）；或显式 MC1,MC2")
    ap.add_argument("--font-mode", default="common",
                    choices=["full", "common", "subset"],
                    help="字体打包：full=整份不裁（大字体极慢/极大）；"
                         "common=文案∪GB2312 6763 常用字（默认，改常规文案不缺字）；"
                         "subset=只覆盖当前文案（原型用）")
    ap.add_argument("--duration", type=float, default=5.0)
    ap.add_argument("--json", default="")
    ap.add_argument("--refresh-cache", action="store_true")
    ap.add_argument("--force-bg", action="store_true")
    ap.add_argument("--allow-dirty-bg", action="store_true",
                    help="A0 BG_CLEAN 失败时显式降级（该块标 FAILED_KEEP_IN_BG，"
                         "禁生成重叠 DOM 文字）—— 需 L1 裁决后才可用")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)

    t_all = time.time()
    ai = os.path.abspath(args.ai)
    out_root = os.path.abspath(args.out)
    os.makedirs(out_root, exist_ok=True)

    print("=== extract_ai  v4.3")
    print("  源     : %s  (%.1f MB)" % (ai, os.path.getsize(ai) / 1e6))
    print("  输出   : %s" % out_root)
    print("  画布   : %dx? @render %d" % (args.canvas_w, args.render_w))

    # ---- 1. 解析（共享缓存）
    t0 = time.time()
    if args.json and os.path.exists(args.json):
        data = json.load(open(args.json, encoding="utf-8"))
        print("  解析   : 复用 --json %s" % args.json)
    else:
        data = aicache.load(ai, refresh=args.refresh_cache)
        if args.json:
            shutil.copy2(os.path.join(aicache.cache_dir_for(ai), "stories.json"), args.json)
    print("  解析耗时 %.2fs  artboards=%d stories=%d"
          % (time.time() - t0, len(data["artboards"]), len(data["stories"])))

    # 页数必须以 PDF 为准：新版 AI 的 PGF 里 ai-file 常常只解析出 1 个画板
    import fitz as _fitz
    _doc0 = _fitz.open(ai)
    n_pages = _doc0.page_count
    pages = parse_pages(args.pages, n_pages)
    print("  页     : %s" % pages)

    # ---- 2. 字体计划（全本一次，跨页共享）
    t0 = time.time()
    project_fonts = os.path.join(os.path.dirname(ai), "Fonts")
    font_cache = os.path.join(os.path.dirname(out_root), "_fontcache")
    # 每页「PGF 坐标 -> PDF 页坐标」偏移：剪切蒙版里的文字只有 PGF 有原文
    offsets = geometry.pdf_offsets(data, _doc0, list(range(1, n_pages + 1)))
    _doc0.close()
    if offsets:
        print("  坐标偏移: " + " ".join("p%02d(%+.0f,%+.0f)" % (p, dx, dy)
                                        for p, (dx, dy) in sorted(offsets.items())))

    plan, font_warnings = fontlib.build_font_plan(
        ai, data, pages, font_cache,
        project_fonts_dir=project_fonts if os.path.isdir(project_fonts) else None,
        flavor=None if args.flavor == "ttf" else "woff2",
        font_mode=args.font_mode, offsets=offsets)
    print("  字体   : %d 个  %.2fs" % (len(plan), time.time() - t0))

    # ---- 3. 逐页构建
    import fitz
    doc = fitz.open(ai)
    specs, page_meta = [], []
    for p in pages:
        t_p = time.time()
        print("\n--- page %d" % p)
        fr = geometry.frame_for(data, p, canvas_w=args.canvas_w,
                                render_w=args.render_w)
        out_dir = os.path.join(out_root, "p%02d" % p)
        assets = os.path.join(out_dir, "assets")
        fonts_dir = os.path.join(assets, "fonts")
        os.makedirs(fonts_dir, exist_ok=True)

        ab, stories = fontlib.page_stories(data, p, offsets.get(p))
        off = offsets.get(p)
        ruler = (-float(off[0]), -float(off[1])) if off else geometry.ruler_of(ab)
        pg = doc[p - 1]

        # 3a. 找需要从背景里抹掉的两类文字
        img_infos = pg.get_image_info(xrefs=True)
        drop, redact = [], []
        for s in stories:
            c0 = s["chars"][0] if s.get("chars") else {}
            bb = geometry.story_bbox_pt(s, ruler, c0.get("size", 32) or 32)
            if not bb:
                continue
            if c0.get("fill") is None:
                fm0 = s["frames"][0]["matrix"]
                l0 = s["lines"][0]
                x0 = (l0["x"] + fm0[4] - ruler[0]) * fr.scale
                y0 = (l0["y"] + fm0[5] - ruler[1]) * fr.scale
                best = None
                for im in img_infos:
                    ib = [v * fr.scale for v in im["bbox"]]
                    area = (ib[2] - ib[0]) * (ib[3] - ib[1])
                    if area > fr.canvas_w * fr.canvas_h * 0.6:
                        continue
                    if ib[0] - 20 <= x0 <= ib[2] + 20 and ib[1] - 80 <= y0 <= ib[3] + 80:
                        if best is None or area < best[1]:
                            best = (im, area)
                if best:
                    xr = best[0].get("xref")
                    for g in pg.get_images(full=True):
                        if g[0] == xr and g[7]:
                            drop.append(g[7])
            redact.extend(geometry.outlined_boxes([s], ruler, pg))
        drop = sorted(set(drop))

        # 3b. 背景
        bg = bgrender.make_bg(ai, p, out_dir, args.render_w,
                              drop_names=drop, redact_boxes=redact,
                              force=args.force_bg, quiet=args.quiet,
                              hide_layers=args.hide_layers)

        # 3b-1. A0 (BG_CLEAN) 前置门禁：抹完立刻校验，不通过就阻断下游
        # 判据是**双边**的（块内漏抹 + 块外误抹），详见 lib/bgclean.py
        a0 = bgclean.check(p, stories, ruler, fr, bg["full"], bg["bg"],
                           quiet=args.quiet)
        if a0["status"] != "PASS":
            print("    [A0 BG_CLEAN] FAIL")
            for v in a0["violations"]:
                if v["code"] == "BG_REDACT_MISS":
                    print("      BG_REDACT_MISS  %s %r" % (v["blockId"], v.get("text")))
                    print("        %s" % v["detail"])
                else:
                    print("      %s  %s" % (v["code"], v["detail"]))
            if not args.allow_dirty_bg:
                raise SystemExit(
                    "\n[BLOCKED] 第 %d 页背景未抹干净，已阻断下游构建。\n"
                    "  · 查 bg.png 与 full.png 的差图确认残留位置；\n"
                    "  · 确认后用 --allow-dirty-bg 显式降级（该块将标 "
                    "redactStatus=FAILED_KEEP_IN_BG，禁生成重叠 DOM 文字）。"
                    % p)

        # 3c. 字体落到本页 assets（跨页共享同一份文件）
        for fam, info in plan.items():
            dst = os.path.join(fonts_dir, os.path.basename(info["dst"]))
            if not os.path.exists(dst):
                shutil.copy2(info["dst"], dst)

        # 3d. 几何 + 切图
        spec = pagespec.build_page(p, data, plan, fr, bg["full"], bg["bg"],
                                   assets, doc=doc, page=pg,
                                   offset=offsets.get(p))
        # A0 结果写进 spec，并据此把漏抹块标为「保留在底图、禁生成 DOM」
        spec["bgClean"] = {"status": a0["status"],
                           "violations": a0["violations"],
                           "stats": a0["stats"]}
        missed = {v["blockId"] for v in a0["violations"]
                  if v["code"] == "BG_REDACT_MISS"}
        for b in spec["blocks"]:
            if b["id"] in missed:
                b["redactStatus"] = "FAILED_KEEP_IN_BG"
                b["domAllowed"] = False
        errs = validate_spec(spec)
        if errs:
            print("  [Schema FAIL] " + "; ".join(errs[:6]))
        pagespec.save(spec, os.path.join(out_dir, "pages.spec.json"))
        specs.append(spec)

        # 3e. HTML
        asc = {fam: asc_desc_of(os.path.join(fonts_dir, os.path.basename(info["dst"])))
               for fam, info in plan.items()}
        page_chars = "".join(b.get("text", "") for b in spec["blocks"])
        # advance 必须从**原始字体**读：打包后的 woff2 是子集，
        # 子集 cmap 缺字时会退回 1.0，导致字距被算成负值、整行叠在一起。
        adv = {fam: fontlib.advance_map(info.get("file") or
                   os.path.join(fonts_dir, os.path.basename(info["dst"])),
                   page_chars, face_index=info.get("faceIndex", 0))
               for fam, info in plan.items()}
        page_html, blocks_json = htmllib.render_page(
            spec, plan, asc, p, duration=args.duration, advances=adv)
        open(os.path.join(out_dir, "index.html"), "w", encoding="utf-8").write(page_html)
        json.dump(blocks_json, open(os.path.join(out_dir, "blocks.json"), "w",
                                    encoding="utf-8"), ensure_ascii=False, indent=1)

        page_meta.append({
            "page": p,
            "dir": out_dir,
            "blocks": len(spec["blocks"]),
            "skipped": len(spec["skipped"]),
            "bg_cache": bg["cache"],
            "bg_sig": bg["sig"],
            "spec_sha256": spec["sha256"],
            "schema_errors": errs,
            "seconds": round(time.time() - t_p, 2),
        })
        print("  完成 page %d  blocks=%d skipped=%d  %.2fs"
              % (p, len(spec["blocks"]), len(spec["skipped"]), time.time() - t_p))

    doc.close()

    # ---- 4. 汇总
    book = {"schema": SCHEMA, "source": ai, "canvas": {
        "w": args.canvas_w, "h": specs[0]["frame"]["canvas_h"] if specs else None},
        "pages": specs}
    json.dump(book, open(os.path.join(out_root, "pages.spec.json"), "w",
                         encoding="utf-8"), ensure_ascii=False, indent=1)

    manifest = {
        "schema": SCHEMA,
        "tool": "extract_ai.py",
        "version": "v4.3",
        "source": ai,
        "sourceSha256": aicache.sha256_file(ai),
        "outRoot": out_root,
        "canvasW": args.canvas_w,
        "renderW": args.render_w,
        "flavor": args.flavor,
        "pages": page_meta,
        "fonts": {k: {kk: vv for kk, vv in v.items()
                      if kk in ("ps", "family", "cssWeight", "targetCss", "targetName",
                                "provenance", "variable", "axes", "chars", "bytes",
                                "seconds", "cached", "dst", "faceIndex", "source")}
                  for k, v in plan.items()},
        "fontWarnings": font_warnings,
        "totalSeconds": round(time.time() - t_all, 2),
        "instantiateVariableFontCalls": 0,
    }
    json.dump(manifest, open(os.path.join(out_root, "manifest.json"), "w",
                             encoding="utf-8"), ensure_ascii=False, indent=1)

    total_blocks = sum(m["blocks"] for m in page_meta)
    print("\n=== DONE  pages=%s  blocks=%d  fonts=%d  总耗时 %.2fs"
          % ([m["page"] for m in page_meta], total_blocks, len(plan),
             time.time() - t_all))
    if font_warnings:
        print("  字体警告：%s" % font_warnings)
    return 0 if all(not m["schema_errors"] for m in page_meta) else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
