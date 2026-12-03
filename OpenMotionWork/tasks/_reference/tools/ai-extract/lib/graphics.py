# -*- coding: utf-8 -*-
"""graphics.py — 从 `.ai` OCG 图层自动剥离纯底图 (MC0) 与独立透明图形元素 (MC1)。

    python -m lib.graphics <ai_path> <extracted_root> <gfx_out_dir> [options]

功能：
1. 读取每页 PDF `/Resources/Properties` 的 `/MCn` 映射与 `doc.get_ocgs()`：
   - 底层背景层（通常 `MC0`）→ `bg_pure.png`（RGB，宽 `render_w`）
   - 中间图形层（排除底层背景与文字层，通常 `MC1`）→ `mc1_full.png`（RGBA，宽 `render_w`）
   - 若某页无独立图形 OCG 层（单层稿），自动退化复制 `extracted/pNN/assets/bg.png`
     作为 `bg_pure.png` 并写出空 `items: []`。
2. 对 `mc1_full.png` 执行形态学闭/膨胀连通域切分，按重心自上而下、自左向右排序，
   自动标注语义 `kind`（`logo` / `photo` / `wide_graphic` / `circle_or_badge` / `card`）。
3. 先按原始渲染框做无损合成校验（`comp_vs_bg meanDiff < 0.5`），再对每个图形按偶数
   （或 `render_w/canvas_w` 倍数）透明补边并用 `LANCZOS` 预下采样为与 `canvas_w` 空间
   严格 `1:1` 的整数像素 PNG，彻底避免 Chromium 并发渲染时的半像素重采样抖动。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import time

import cv2
import fitz
import numpy as np
from PIL import Image


def parse_pages(arg, total):
    if not arg or arg.lower() == "all":
        return list(range(1, total + 1))
    out = []
    for part in arg.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            out.extend(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    return sorted(set(p for p in out if 1 <= p <= total))


def _page_ocg_roles(doc, page):
    """识别当前页的 (bg_xrefs, gfx_xrefs, text_xrefs)。"""
    ocgs = doc.get_ocgs() or {}
    props = doc.xref_get_key(page.xref, "Resources/Properties")[1] or ""
    mc2xref = {}
    for name, xstr in re.findall(r"/(MC\d+)\s+(\d+)\s+0\s+R", props):
        mc2xref[name] = int(xstr)

    if len(mc2xref) < 2:
        return [], [], []

    def _mc_num(k):
        m = re.search(r"(\d+)$", k)
        return int(m.group(1)) if m else 999

    ordered = sorted(mc2xref.items(), key=lambda kv: _mc_num(kv[0]))
    text_names = set()
    if "MC2" in mc2xref:
        text_names.add("MC2")
    for mc_name, xr in ordered:
        info = ocgs.get(xr) or {}
        lname = (info.get("name") or "").lower()
        if any(kw in lname for kw in ("text", "文字", "文本", "文案")):
            text_names.add(mc_name)

    non_text = [(n, xr) for n, xr in ordered if n not in text_names]
    if len(non_text) < 2:
        return [], [], [mc2xref[n] for n in text_names if n in mc2xref]

    bg_xrefs = [non_text[0][1]]
    gfx_xrefs = [xr for _n, xr in non_text[1:]]
    text_xrefs = [mc2xref[n] for n in text_names if n in mc2xref]
    return bg_xrefs, gfx_xrefs, text_xrefs


def _render_layers(ai_path, pno, keep_xrefs, all_ocgs, scale, alpha):
    d = fitz.open(ai_path)
    keep_set = set(keep_xrefs)
    off = [x for x in all_ocgs if x not in keep_set]
    d.set_layer(-1, basestate="OFF", on=list(keep_xrefs), off=off)
    r = fitz.open("pdf", d.tobytes())
    pix = r[pno - 1].get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=alpha)
    r.close()
    d.close()
    return pix


def _classify_graphic(x, y, w, h, canvas_w, canvas_h):
    area = w * h
    ratio = w / max(1.0, float(h))
    if y < canvas_h * 0.14 or (h <= 48 and w <= 320 and area < 15000):
        return "logo"
    if area > 250000 or (w > 700 and h > 500):
        return "photo"
    if (w > 500 and h > 160 and area < canvas_w * canvas_h * 0.5) or (
        y < canvas_h * 0.45 and w > 450 and h > 130
    ):
        return "wide_graphic"
    if 0.72 <= ratio <= 1.38 and min(w, h) >= 36:
        return "circle_or_badge"
    return "card"


def extract_page_graphics(ai_path, ext_dir, out_dir, pno, canvas_w=1920,
                          render_w=3840, merge_radius=14):
    pdir = os.path.join(out_dir, f"p{pno:02d}")
    os.makedirs(pdir, exist_ok=True)
    ext_bg = os.path.join(ext_dir, f"p{pno:02d}", "assets", "bg.png")
    bg_pure_path = os.path.join(pdir, "bg_pure.png")

    doc = fitz.open(ai_path)
    pg = doc[pno - 1]
    pt_w, pt_h = float(pg.rect.width), float(pg.rect.height)
    canvas_h = int(round(canvas_w * pt_h / pt_w))
    scale = float(render_w) / pt_w
    ratio_r2c = float(render_w) / float(canvas_w)
    step = max(1, int(round(ratio_r2c)))
    all_ocgs = doc.get_ocgs() or {}
    bg_xrefs, gfx_xrefs, _text_xrefs = _page_ocg_roles(doc, pg)
    doc.close()

    # Fallback: single-layer artboard without separate graphics OCG
    if not bg_xrefs or not gfx_xrefs:
        if os.path.exists(ext_bg):
            shutil.copy2(ext_bg, bg_pure_path)
        meta = {
            "page": pno,
            "mode": "single_layer_fallback",
            "bgPure": "bg_pure.png",
            "meanDiffVsBg": 0.0,
            "pxGt8": 0,
            "canvas": [canvas_w, canvas_h],
            "render": [render_w, int(round(render_w * pt_h / pt_w))],
            "items": [],
        }
        json.dump(meta, open(os.path.join(pdir, "gfx.json"), "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
        return meta

    pix_bg = _render_layers(ai_path, pno, bg_xrefs, all_ocgs, scale, alpha=False)
    pix_bg.save(bg_pure_path)
    pix_gfx = _render_layers(ai_path, pno, gfx_xrefs, all_ocgs, scale, alpha=True)
    mc1_full_path = os.path.join(pdir, "mc1_full.png")
    pix_gfx.save(mc1_full_path)

    arr = np.asarray(Image.open(mc1_full_path).convert("RGBA"))
    H2, W2 = arr.shape[:2]
    alpha = arr[:, :, 3]

    # Partition alpha > 0 cleanly using dilated connected components
    fg_bin = (alpha > 4).astype(np.uint8) * 255
    ksize = max(3, int(round(merge_radius * ratio_r2c)) | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ksize, ksize))
    dilated = cv2.dilate(fg_bin, kernel, iterations=1)
    num_labels, labels, _stats, _centroids = cv2.connectedComponentsWithStats(dilated)

    min_ink_px = max(12, int(round(20 * ratio_r2c * ratio_r2c)))
    raw_comps = []
    claimed = np.zeros((H2, W2), dtype=bool)
    for lbl in range(1, num_labels):
        comp_mask = (labels == lbl) & (alpha > 0)
        ys, xs = np.where(comp_mask)
        if len(ys) == 0:
            continue
        ink_cnt = int((alpha[ys, xs] > 8).sum())
        if ink_cnt < min_ink_px and len(ys) < min_ink_px:
            continue
        rx0, ry0, rx1, ry1 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
        cx = float(xs.mean()) / ratio_r2c
        cy = float(ys.mean()) / ratio_r2c
        claimed |= comp_mask
        raw_comps.append((cy, cx, rx0, ry0, rx1, ry1, comp_mask))

    # Any stray faint border alpha outside kept dilated masks: ignore tiny < min_ink_px specks;
    # if sizable non-zero alpha remains, warn cleanly
    stray = (alpha > 16) & (~claimed)
    if int(stray.sum()) > min_ink_px * 4:
        raise RuntimeError(
            f"P{pno:02d}: {int(stray.sum())} MC1 ink pixels left unclaimed after component split"
        )

    # Sort top-to-bottom bands (~120px tall), then left-to-right
    raw_comps.sort(key=lambda r: (int(r[0] // 120), r[1]))

    # Step A: lossless 2x composite verification against extracted/pNN/assets/bg.png
    base = Image.open(bg_pure_path).convert("RGBA")
    comp_slices = []
    for idx, (_cy, _cx, rx0, ry0, rx1, ry1, comp_mask) in enumerate(raw_comps):
        crop2 = arr[ry0:ry1, rx0:rx1].copy()
        crop2[:, :, 3] = np.where(comp_mask[ry0:ry1, rx0:rx1], crop2[:, :, 3], 0)
        ov2 = Image.fromarray(crop2, "RGBA")
        layer = Image.new("RGBA", base.size, (0, 0, 0, 0))
        layer.paste(ov2, (rx0, ry0))
        base = Image.alpha_composite(base, layer)
        comp_slices.append((idx, rx0, ry0, rx1, ry1, ov2))

    mean_d = 0.0
    gt8 = 0
    if os.path.exists(ext_bg):
        comp_rgb = np.asarray(base.convert("RGB")).astype(np.int16)
        ref_rgb = np.asarray(Image.open(ext_bg).convert("RGB")).astype(np.int16)
        d = np.abs(comp_rgb - ref_rgb).max(axis=2)
        mean_d = round(float(d.mean()), 4)
        gt8 = int((d > 8).sum())
        if mean_d >= 0.5:
            raise SystemExit(
                f"[FAIL] P{pno:02d} MC0+MC1 合成核验失败: meanDiff={mean_d} >= 0.5"
            )

    # Step B: step-aligned (even) transparent padding + 1:1 LANCZOS pre-downsampling
    items = []
    for idx, rx0, ry0, rx1, ry1, ov2 in comp_slices:
        rx0_e = (rx0 // step) * step
        ry0_e = (ry0 // step) * step
        rx1_e = ((rx1 + step - 1) // step) * step
        ry1_e = ((ry1 + step - 1) // step) * step
        ix = rx0_e // step
        iy = ry0_e // step
        iw = max(1, (rx1_e - rx0_e) // step)
        ih = max(1, (ry1_e - ry0_e) // step)
        cw2 = rx1_e - rx0_e
        ch2 = ry1_e - ry0_e
        canvas2 = Image.new("RGBA", (cw2, ch2), (0, 0, 0, 0))
        canvas2.paste(ov2, (rx0 - rx0_e, ry0 - ry0_e))
        out_1x = canvas2.resize((iw, ih), Image.Resampling.LANCZOS)

        gid = f"g_{idx:02d}"
        fn = f"{gid}.png"
        out_1x.save(os.path.join(pdir, fn), format="PNG")
        items.append({
            "id": f"{idx:02d}",
            "file": fn,
            "x": ix,
            "y": iy,
            "w": iw,
            "h": ih,
            "renderBox": [rx0, ry0, rx1, ry1],
            "kind": _classify_graphic(ix, iy, iw, ih, canvas_w, canvas_h),
        })

    meta = {
        "page": pno,
        "mode": "ocg_separated",
        "bgPure": "bg_pure.png",
        "meanDiffVsBg": mean_d,
        "pxGt8": gt8,
        "canvas": [canvas_w, canvas_h],
        "render": [render_w, H2],
        "items": items,
    }
    json.dump(meta, open(os.path.join(pdir, "gfx.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    return meta


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("ai_path")
    ap.add_argument("extracted_root")
    ap.add_argument("gfx_out_dir")
    ap.add_argument("--pages", default="all")
    ap.add_argument("--canvas-w", type=int, default=1920)
    ap.add_argument("--render-w", type=int, default=3840)
    ap.add_argument("--merge-radius", type=int, default=14)
    a = ap.parse_args(argv)

    t0 = time.time()
    doc = fitz.open(a.ai_path)
    total = len(doc)
    doc.close()
    pages = parse_pages(a.pages, total)
    os.makedirs(a.gfx_out_dir, exist_ok=True)

    for pno in pages:
        meta = extract_page_graphics(
            a.ai_path, a.extracted_root, a.gfx_out_dir, pno,
            canvas_w=a.canvas_w, render_w=a.render_w, merge_radius=a.merge_radius,
        )
        print(
            "  P%02d [%s]: slices=%2d  comp_vs_bg meanDiff=%.4f  px>8=%d"
            % (pno, meta["mode"], len(meta["items"]), meta["meanDiffVsBg"], meta["pxGt8"])
        )
    print("DONE lib.graphics %d pages in %.2fs" % (len(pages), time.time() - t0))
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
