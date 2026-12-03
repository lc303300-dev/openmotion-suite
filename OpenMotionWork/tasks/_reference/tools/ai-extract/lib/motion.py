# -*- coding: utf-8 -*-
"""motion.py — 静态页 → 多场景动效工程（通用版：支持 `--gfx-dir` 图形分层、全主标循环扫光、多行逐行错峰与零残留防抖）。

    python -m lib.motion <pages_root> <out_dir> [--duration 6.0] [--fps 30] [--gfx-dir <dir>] [--no-stagger-lines]
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys

GOLD = "linear-gradient(100deg,rgba(255,238,190,0) 0%,rgba(255,250,232,.98) 45%,rgba(255,232,168,0) 100%)"
WARM = "linear-gradient(100deg,rgba(255,215,150,0) 0%,rgba(255,244,210,.96) 45%,rgba(255,195,120,0) 100%)"

STILL_TAIL_SEC = 0.55         # 任意时长均在末尾保留 0.55s 完全定格阅读窗
STILL_WINDOW = (0.05, 0.45)   # 相对 settle_at 的静止窗采样偏移


def settle_times(dur):
    """返回 (settle_at, still_a, still_b)。

    适配任意场景时长（5s/6s/8s）：`dur >= 2.0` 时在末尾留出 `0.55s` 静止窗，
    不再硬锁在 `4.50s`；极短场景（< 2.0s）保留末尾 0.30s。
    """
    if dur >= 2.0:
        settle = round(dur - STILL_TAIL_SEC, 2)
    else:
        settle = round(max(dur - 0.30, dur * 0.5), 2)
    a = settle + STILL_WINDOW[0]
    b = settle + STILL_WINDOW[1]
    b = min(b, dur - 0.02)
    a = min(a, b - 0.05)
    return round(settle, 3), round(a, 3), round(b, 3)


def pick_headlines(blocks, page_no, H=960):
    """挑选承载版面的主视觉展示标题（为其生成循环扫光）。"""
    cand = [
        b for b in blocks
        if b.get("kind") != "none"
        and (b.get("y") or 0) < H * 0.52
        and (b.get("h") or 0) >= 42
        and (b.get("w") or 0) >= 150
    ]
    if not cand:
        pool = [b for b in blocks if b.get("kind") != "none"]
        pool.sort(key=lambda b: (b.get("w") or 0) * (b.get("h") or 0), reverse=True)
        cand = pool[:1]
    cand.sort(key=lambda b: (b.get("w") or 0) * (b.get("h") or 0), reverse=True)
    return {b["id"] for b in cand[:1]}


def ids_in_html(html):
    return set(re.findall(r'id="([^"]+)"', html))


FONT_FACE_RE = re.compile(r"@font-face\s*\{[^}]*\}", re.I)


def extract_font_faces(html):
    """从源页 `<style>` 抽出全部 `@font-face{...}` 声明（保持顺序与原文）。"""
    return FONT_FACE_RE.findall(html or "")


def assert_font_faces_kept(src_faces, out_html, page_no):
    """防回归自检：源页有 N 条 `@font-face`，输出页必须 >= N 条，否则硬失败。"""
    n_src = len(src_faces)
    n_out = len(extract_font_faces(out_html))
    if n_src > 0 and n_out < n_src:
        raise SystemExit(
            "[BLOCKED] 第 %d 页字体声明丢失：源页 @font-face = %d 条，"
            "输出页仅 %d 条。" % (page_no, n_src, n_out)
        )
    return n_src, n_out


def tag_lines(tb_html, bid):
    """给 `tb_html` 内每个 `<div class="ln"` 加上 `id="bNN_lK" data-hf-id="bNN_lK"`。"""
    idx = [0]

    def _repl(m):
        lid = f"{bid}_l{idx[0]}"
        idx[0] += 1
        return f'<div id="{lid}" data-hf-id="{lid}"{m.group(1)}class="ln"'

    out = re.sub(r'<div(\b[^>]*?)\bclass="ln"', _repl, tb_html)
    return out, [f"{bid}_l{i}" for i in range(idx[0])]


def _count_lines(tb_html):
    return len(re.findall(r'<div\b[^>]*\bclass="ln"', tb_html))


def _bg_looks_photographic(bg_path):
    """基于像素梯度与亮度分布判断底图是否包含实景/富纹理画面，替代页码硬编码。"""
    if not bg_path or not os.path.exists(bg_path):
        return False
    try:
        import numpy as np
        from PIL import Image
        im = Image.open(bg_path).convert("RGB").resize((192, 108))
        arr = np.asarray(im, dtype=np.float32)
        gx = np.abs(arr[:, 1:, :] - arr[:, :-1, :]).mean()
        gy = np.abs(arr[1:, :, :] - arr[:-1, :, :]).mean()
        std_rgb = float(arr.std())
        return (gx + gy) >= 3.2 and std_rgb >= 24.0
    except Exception:
        return False


def scene_html(page_no, blocks, gfx_items, dur, W, H, fps=30, log=None,
               font_faces="", stagger_lines=True, bg_path=""):
    """生成单场景 HTML（含图形分层、逐行错峰、循环扫光与合成层防抖清理）。"""
    settle_at, _still_a, _still_b = settle_times(dur)
    hl = pick_headlines(blocks, page_no, H=H)

    # 判断哪些块走逐行错峰
    processed = []
    stagger_map = {}
    enter_ids = []
    for b in blocks:
        nb = dict(b)
        n_ln = _count_lines(nb["html"])
        if stagger_lines and n_ln >= 2 and (nb.get("h") or 0) >= 75:
            tagged, lids = tag_lines(nb["html"], nb["id"])
            nb["html"] = tagged
            stagger_map[nb["id"]] = lids
            enter_ids.extend(lids)
        else:
            enter_ids.append(nb["id"])
        processed.append(nb)

    wave1 = [b for b in processed if b["id"] in hl or (b.get("y") or 0) < H * 0.42]
    wave2 = [b for b in processed if b not in wave1]

    for it in gfx_items:
        enter_ids.append(f"g_{it['id']}")

    body = [
        f'  <img id="bg" class="lyr" data-hf-id="bg" src="assets/bg.png" '
        f'style="left:0;top:0;width:{W}px;height:{H}px;transform-origin:50% 50%;" />'
    ]
    js = []

    # 底图轻微克制呼吸推镜（对含摄影/富纹理底图且未剥离独立 photo 层的页面柔和推镜，在 settle_at 前停止）
    has_photo_gfx = any(it.get("kind") == "photo" for it in gfx_items)
    if (not has_photo_gfx) and (not gfx_items or _bg_looks_photographic(bg_path)):
        js.append(
            '  tl.fromTo(q("#bg"), { scale: 1.0 }, '
            '{ scale: 1.016, force3D: false, duration: %.2f, ease: "sine.out" }, 0.0);'
            % settle_at
        )

    # Helper emitters
    def emit_rise(sel_id, start_t, dur_t=0.75, dy=12, ease="power2.out"):
        js.append(
            '  tl.fromTo(q("#%s"), { opacity: 0, y: %d }, '
            '{ opacity: 1, y: 0, force3D: false, duration: %.2f, ease: "%s" }, %.2f);'
            % (sel_id, dy, dur_t, ease, start_t)
        )
        # 绝不清除 _l 行内元素本身的 horizontal scale transform
        if "_l" not in sel_id:
            js.append(
                '  tl.set(q("#%s"), { transform: "none" }, %.2f);'
                % (sel_id, start_t + dur_t + 0.02)
            )

    def emit_fade(sel_id, start_t, dur_t=0.65, ease="power2.out"):
        js.append(
            '  tl.fromTo(q("#%s"), { opacity: 0 }, '
            '{ opacity: 1, duration: %.2f, ease: "%s" }, %.2f);'
            % (sel_id, dur_t, ease, start_t)
        )

    def emit_pop(sel_id, start_t, dur_t=0.65, s0=0.88, ease="power2.out"):
        js.append(
            '  tl.fromTo(q("#%s"), { opacity: 0, scale: %.2f, transformOrigin: "50%% 50%%" }, '
            '{ opacity: 1, scale: 1.0, force3D: false, duration: %.2f, ease: "%s" }, %.2f);'
            % (sel_id, s0, dur_t, ease, start_t)
        )
        if "_l" not in sel_id:
            js.append(
                '  tl.set(q("#%s"), { transform: "none" }, %.2f);'
                % (sel_id, start_t + dur_t + 0.02)
            )

    def emit_shimmer(bar_id, mw, start_t):
        barw = max(int(mw * 0.42), 180)
        sweep = 1.80 if mw > 450 else 1.55
        if settle_at < 4.8:
            sweep = min(sweep, 1.50)
        period = sweep + 0.35
        js.append(
            '  addShimmerLoop("#%s", %d, %d, %.2f, %.2f, %.2f);'
            % (bar_id, mw, barw, start_t, sweep, period)
        )

    # 1) Render MC1 graphic layers behind editable DOM text layers
    logos = [it for it in gfx_items if it.get("kind") == "logo"]
    photos = [it for it in gfx_items if it.get("kind") == "photo"]
    wides = [it for it in gfx_items if it.get("kind") == "wide_graphic"]
    badges = [it for it in gfx_items if it.get("kind") == "circle_or_badge"]
    cards = [it for it in gfx_items if it.get("kind") == "card"]

    for it in gfx_items:
        gid = f"g_{it['id']}"
        body.append(
            f'  <img id="{gid}" class="lyr gfx" data-hf-id="{gid}" '
            f'data-layout-allow-overlap data-layout-allow-overflow '
            f'src="assets/{it["file"]}" '
            f'style="left:{it["x"]}px;top:{it["y"]}px;width:{it["w"]}px;height:{it["h"]}px;" />'
        )
        # 若为偏上大面积主题图形（如 P01 书法），附加金色循环扫光
        if it.get("kind") == "wide_graphic" and it["y"] < H * 0.45 and (it["w"] * it["h"]) > 80000:
            mw, mh = it["w"], it["h"]
            barw = max(int(mw * 0.42), 180)
            body.append(
                f'  <div id="{gid}_shim" class="shim-wrap" data-hf-id="{gid}_shim" '
                f'data-layout-allow-occlusion '
                f'style="left:{it["x"]}px;top:{it["y"]}px;width:{mw}px;height:{mh}px;'
                f"-webkit-mask-image:url('assets/{it['file']}');mask-image:url('assets/{it['file']}');"
                f'-webkit-mask-size:100% 100%;mask-size:100% 100%;'
                f'-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;">'
                f'<div id="{gid}_bar" class="shim-bar" data-hf-id="{gid}_bar" '
                f'style="left:0;top:-20%;width:{barw}px;height:140%;background:{GOLD};'
                f'transform:translateX(-{barw + 20}px);opacity:0;"></div></div>'
            )

    for i, it in enumerate(logos):
        emit_fade(f"g_{it['id']}", 0.06 + min(i * 0.12, 0.24), 0.68)
    for i, it in enumerate(photos):
        emit_pop(f"g_{it['id']}", 0.08 + min(i * 0.14, 0.28), 0.90, s0=0.94)
    for i, it in enumerate(wides):
        gid = f"g_{it['id']}"
        st = 0.15 + min(i * 0.16, 0.32)
        if it["y"] < H * 0.45 and (it["w"] * it["h"]) > 80000:
            emit_pop(gid, st, 0.90, s0=0.96, ease="power3.out")
            emit_shimmer(f"{gid}_bar", it["w"], 1.15)
        else:
            dur_w = 1.10
            js.append(
                '  tl.fromTo(q("#%s"), { opacity: 0, clipPath: "inset(0 100%% 0 0)" }, '
                '{ opacity: 1, clipPath: "inset(0 0%% 0 0)", duration: %.2f, ease: "power2.out" }, %.2f);'
                % (gid, dur_w, st)
            )
            js.append('  tl.set(q("#%s"), { clipPath: "none" }, %.2f);' % (gid, st + dur_w + 0.02))
    for i, it in enumerate(cards):
        emit_rise(f"g_{it['id']}", 0.45 + min(i * 0.13, 0.65), 0.65, dy=10)
    for i, it in enumerate(badges):
        emit_pop(f"g_{it['id']}", 0.55 + min(i * 0.15, 0.75), 0.65, s0=0.86)

    # 2) Editable DOM text blocks + headline looping shimmers
    for b in processed:
        body.append(
            b["html"]
            .replace('class="tb"', 'class="lyr tb"', 1)
            .replace('<div class="lyr tb"',
                     '<div data-layout-allow-overlap data-layout-allow-overflow class="lyr tb"', 1)
        )
        if b["id"] in hl and b.get("mask") and b.get("mask_box"):
            mx0, my0, mx1, my1 = b["mask_box"]
            mw, mh = mx1 - mx0, my1 - my0
            barw = max(int(mw * 0.42), 180)
            grad = GOLD if b.get("kind") == "image-fill" or page_no <= 4 else WARM
            sid = f"{b['id']}_shim"
            bid = f"{b['id']}_bar"
            body.append(
                f'  <div id="{sid}" class="shim-wrap" data-hf-id="{sid}" '
                f'data-layout-allow-occlusion '
                f'style="left:{mx0}px;top:{my0}px;width:{mw}px;height:{mh}px;'
                f"-webkit-mask-image:url('{b['mask']}');mask-image:url('{b['mask']}');"
                f'-webkit-mask-size:100% 100%;mask-size:100% 100%;'
                f'-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;">'
                f'<div id="{bid}" class="shim-bar" data-hf-id="{bid}" '
                f'style="left:0;top:-20%;width:{barw}px;height:140%;background:{grad};'
                f'transform:translateX(-{barw + 20}px);opacity:0;"></div>'
                f'</div>'
            )
            emit_shimmer(bid, mw, 1.15)
        elif b["id"] in hl and log is not None:
            log.append({"page": page_no, "id": b["id"], "reason": "mask/mask_box 不全，跳过扫光"})

    # Wave 1 & Wave 2 text entrances (supporting per-line stagger!)
    for i, b in enumerate(wave1):
        st = 0.12 + min(i * 0.16, 0.48)
        dy = 14 if b["id"] in hl else 10
        if b["id"] in stagger_map:
            for li, lid in enumerate(stagger_map[b["id"]]):
                emit_rise(lid, st + min(li * 0.22, 0.66), 0.75, dy=dy, ease="power3.out")
        else:
            emit_rise(b["id"], st, 0.80, dy=dy, ease="power3.out")

    for i, b in enumerate(wave2):
        st = 0.58 + min(i * 0.10, 0.60)
        dy = 8 if (b.get("h") or 0) < 160 else 10
        if b["id"] in stagger_map:
            for li, lid in enumerate(stagger_map[b["id"]]):
                emit_rise(lid, st + min(li * 0.18, 0.54), 0.68, dy=dy, ease="power2.out")
        else:
            emit_rise(b["id"], st, 0.68, dy=dy, ease="power2.out")

    js.append("  // 定格阅读窗：[%.2f, %.2f] 完全静止" % (settle_at, dur))

    sid = "scene-%02d" % page_no
    bindable_ids_css = "\n".join("#%s { opacity: 0; }" % eid for eid in enter_ids)
    html_out = f"""<template>
<style>
{font_faces}
* {{ box-sizing: border-box; margin: 0; padding: 0; }}
#root {{
  position: absolute; inset: 0; width: {W}px; height: {H}px;
  overflow: hidden; background: #140808;
}}
.lyr {{ position: absolute; display: block; pointer-events: none; }}
.tb {{ position: absolute; inset: 0; }}
{bindable_ids_css}
.shim-wrap {{ position: absolute; overflow: hidden; pointer-events: none; }}
.shim-bar {{ position: absolute; display: block; pointer-events: none; }}
</style>
<div id="root" data-composition-id="{sid}" data-width="{W}" data-height="{H}" data-hf-id="{sid}-root">
{chr(10).join(body)}
</div>
<script>
(function() {{
  const q = (sel) => document.querySelector(sel);
  const SCENE_DUR = {dur:.2f};
  const SETTLE_AT = {settle_at:.2f};
  const tl = gsap.timeline({{ paused: true }});

  function addShimmerLoop(barSel, boxW, barW, startT, sweepDur, period) {{
    const bar = q(barSel);
    if (!bar) return;
    const wrap = bar.parentElement;
    tl.set(bar, {{ x: -barW - 20, opacity: 0 }}, 0);
    if (wrap) tl.set(wrap, {{ visibility: "hidden" }}, 0);
    for (let t = startT; t + sweepDur <= SETTLE_AT - 0.05; t += period) {{
      if (wrap) tl.set(wrap, {{ visibility: "visible" }}, t);
      tl.fromTo(bar,
        {{ x: -barW - 10, opacity: 0.94 }},
        {{ x: boxW + 20, opacity: 0.94, force3D: false, duration: sweepDur, ease: "sine.inOut" }},
        t);
      tl.set(bar, {{ opacity: 0 }}, t + sweepDur);
      if (wrap) tl.set(wrap, {{ visibility: "hidden" }}, t + sweepDur);
    }}
  }}

{chr(10).join(js)}
  window.__timelines = window.__timelines || {{}};
  window.__timelines["{sid}"] = tl;
}})();
</script>
</template>
"""
    return html_out, stagger_map


def filter_bindable(blocks, html, page_no, log):
    """与 HTML 实际 id 对账：不可绑定的块一律排除（防悬空选择器）。"""
    present = ids_in_html(html)
    keep = []
    for b in blocks:
        if b.get("domAllowed") is False:
            log.append({"page": page_no, "id": b["id"],
                        "reason": "domAllowed=false（A0 降级，无 DOM 元素）"})
            continue
        if b["id"] not in present:
            log.append({"page": page_no, "id": b["id"],
                        "reason": "HTML 中查不到 id=%s（块被跳过）" % b["id"]})
            continue
        keep.append(b)
    return keep


def build_page(src_page_dir, out_page_dir, dur=6.0, fps=30, gfx_dir="", stagger_lines=True):
    meta = json.load(open(os.path.join(src_page_dir, "blocks.json"), encoding="utf-8"))
    html = open(os.path.join(src_page_dir, "index.html"), encoding="utf-8").read()
    page_no = meta["page"]
    m = re.search(r'data-width="(\d+)"\s+data-height="(\d+)"', html)
    W, H = (int(m.group(1)), int(m.group(2))) if m else (1920, 960)

    blocks = []
    log = []
    non_editable = {b.get("id"): b.get("text", "")[:40]
                    for b in meta.get("nonEditableDisplayArt", [])}
    for b in meta["blocks"]:
        m_div = re.search(
            r'<div\b[^>]*\bclass="[^"]*\btb\b[^"]*"[^>]*\bid="%s"[^>]*>' % re.escape(b["id"]),
            html)
        if not m_div:
            if b["id"] in non_editable:
                log.append({"page": page_no, "id": b["id"],
                            "reason": "NON_EDITABLE_DISPLAY_ART（A0 降级，底图保留原文）"})
            else:
                log.append({"page": page_no, "id": b["id"],
                            "reason": "index.html 里没有该块（正则未匹配到 div）"})
            continue
        start = m_div.start()
        depth = 0
        end = -1
        open_re = re.compile(r"<div\b[^>]*>|</div>")
        for mm in open_re.finditer(html, start):
            tok = mm.group(0)
            if tok.startswith("</div"):
                depth -= 1
                if depth == 0:
                    end = mm.end()
                    break
            else:
                depth += 1
        if end < 0:
            log.append({"page": page_no, "id": b["id"], "reason": "div 未闭合（配平失败）"})
            continue
        seg = html[start:end]
        nb = dict(b)
        nb["html"] = seg
        nb["domAllowed"] = b.get("domAllowed", True)
        blocks.append(nb)

    bindable = filter_bindable(blocks, html, page_no, log)
    seen = {r["id"] for r in log}
    for item in meta.get("nonEditableDisplayArt", []):
        if item["id"] not in seen:
            log.append({"page": page_no, "id": item["id"],
                        "reason": "NON_EDITABLE_DISPLAY_ART（%s，底图保留原文）"
                                  % item.get("reason", "FAILED_KEEP_IN_BG")})

    # Optional graphics integration from lib/graphics.py
    gfx_items = []
    page_gfx_dir = os.path.join(gfx_dir, f"p{page_no:02d}") if gfx_dir else ""
    gfx_json_path = os.path.join(page_gfx_dir, "gfx.json") if page_gfx_dir else ""
    if gfx_json_path and os.path.exists(gfx_json_path):
        gfx_meta = json.load(open(gfx_json_path, encoding="utf-8"))
        gfx_items = gfx_meta.get("items", [])

    src_faces = extract_font_faces(html)
    font_faces = "\n".join(src_faces)
    bg_candidate = os.path.join(page_gfx_dir, "bg_pure.png") if page_gfx_dir else ""
    if not bg_candidate or not os.path.exists(bg_candidate):
        bg_candidate = os.path.join(src_page_dir, "assets", "bg.png")
    scene, stagger_map = scene_html(
        page_no, bindable, gfx_items, dur, W, H, fps, log=log,
        font_faces=font_faces, stagger_lines=stagger_lines, bg_path=bg_candidate,
    )
    assert_font_faces_kept(src_faces, scene, page_no)

    os.makedirs(os.path.join(out_page_dir, "assets"), exist_ok=True)
    open(os.path.join(out_page_dir, "index.html"), "w", encoding="utf-8").write(
        scene.replace("<template>", "").replace("</template>", ""))

    src_assets = os.path.join(src_page_dir, "assets")
    dst_assets = os.path.join(out_page_dir, "assets")
    n_copied = 0
    if os.path.isdir(src_assets):
        for root, _dirs, files in os.walk(src_assets):
            rel = os.path.relpath(root, src_assets)
            for f in files:
                sp = os.path.join(root, f)
                dp = os.path.join(dst_assets, f) if rel == "." else os.path.join(dst_assets, rel, f)
                os.makedirs(os.path.dirname(dp), exist_ok=True)
                shutil.copy2(sp, dp)
                n_copied += 1

    if page_gfx_dir:
        bg_pure = os.path.join(page_gfx_dir, "bg_pure.png")
        if os.path.exists(bg_pure):
            shutil.copy2(bg_pure, os.path.join(dst_assets, "bg.png"))
        for it in gfx_items:
            gp = os.path.join(page_gfx_dir, it["file"])
            if os.path.exists(gp):
                shutil.copy2(gp, os.path.join(dst_assets, it["file"]))
                n_copied += 1

    json.dump(
        {
            "page": page_no,
            "durationSec": dur,
            "boundBlocks": [b["id"] for b in bindable],
            "staggerLineBlocks": stagger_map,
            "boundGraphics": [f"g_{it['id']}" for it in gfx_items],
            "excluded": log,
            "assetsCopied": n_copied,
        },
        open(os.path.join(out_page_dir, "motion.json"), "w", encoding="utf-8"),
        ensure_ascii=False, indent=1,
    )

    settle_at, still_a, still_b = settle_times(dur)
    still = {
        "settleAtSec": settle_at,
        "stillWindowSec": [still_a, still_b],
        "durationSec": round(float(dur), 3),
        "pair": ["at-%gs.png" % still_a, "at-%gs.png" % still_b],
        "why": "定格阅读窗：全部动效在 %.2fs 前收束，末尾 %.2fs 完全静止" % (settle_at, dur - settle_at),
        "snapshotAt": "%g,%g" % (still_a, still_b),
    }
    json.dump(still, open(os.path.join(out_page_dir, "still.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    return bindable, gfx_items, log


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("pages_root")
    ap.add_argument("out_dir")
    ap.add_argument("--duration", type=float, default=6.0)
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--gfx-dir", default="", help="lib.graphics 输出目录，若提供则自动接入 MC1 图形动效与纯底图")
    ap.add_argument("--no-stagger-lines", action="store_true", help="关闭多行文字逐行错峰入场")
    a = ap.parse_args(argv)
    root = os.path.abspath(a.pages_root)
    pages = sorted(d for d in os.listdir(root)
                   if d.startswith("p") and os.path.isdir(os.path.join(root, d)))
    all_log = []
    for d in pages:
        src = os.path.join(root, d)
        if not os.path.exists(os.path.join(src, "blocks.json")):
            continue
        out = os.path.join(os.path.abspath(a.out_dir), d)
        b, g, log = build_page(
            src, out, a.duration, a.fps,
            gfx_dir=a.gfx_dir, stagger_lines=(not a.no_stagger_lines),
        )
        all_log.extend(log)
        print("  %s: 绑定文本 %2d 块，图形 %2d 个，排除 %d 条" % (d, len(b), len(g), len(log)))
    json.dump(all_log, open(os.path.join(os.path.abspath(a.out_dir), "motion-log.json"),
                            "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    if all_log:
        print("  排除明细：")
        for r in all_log:
            print("    p%s %s：%s" % (r.get("page"), r["id"], r["reason"]))
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
