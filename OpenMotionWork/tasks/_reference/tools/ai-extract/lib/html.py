# -*- coding: utf-8 -*-
"""html.py — 把 `pages.spec.json` 渲染成**整段可编辑**的静态页。

## 硬约束（每一条都对应一次历史返工）

1. **一行 = 一个 `<div class="ln">`，整段连续文本**。
   禁止逐字绝对定位 `<span>`：那种写法在 Studio 里只能选中单字，
   改文案不会自动回流。行内字距用 `letter-spacing` 反算（见 `_line`）。
   例外：`.ai` 里同一行内字距不匀时，`letter-spacing` 取平均，
   版式误差 ≤ 2px（逐块验收时按这个口径看）。
2. **`font-size` 恒等于设计字号**，`hscale/vscale` 只进 `transform: scale()`。
   写成 `size × hscale` 会让字高多 40%（历史 p04 卡在 3.19 的根因）。
3. **可变字体写 `font-weight: <min> <max>`**，不要写单值 —— 写单值会让浏览器
   直接取默认实例，字重微调失效。
4. **禁 GPU 合成提示**（`will-change: transform` / `backface-visibility` /
   `-webkit-font-smoothing` / `text-rendering: geometricPrecision`）。
   实时预览看不出问题，逐帧截图会让字形每帧重新栅格化 → 导出疯狂抖动
   （实测去掉后文字区帧差 `px>8` 从 11208 降到 16）。
5. **禁 `mix-blend-mode: multiply`** 压动态底图：文字颜色 = 字色 × 背景色，
   底图一动字就抖。
6. **禁 `data-hidden`**：任何 scene host 上出现 `data-hidden=""`，snapshot 与
   render 都会完全跳过该 scene（预览有字、导出没字）。
7. **纹理填充在行级做**：`background-clip:text` + 行起点对齐的
   `background-position`。整段连续文字下纹理天然沿行连续，比逐字贴片更接近原稿。
"""
from __future__ import annotations

import os
import sys

FONT_FORMAT = {".ttf": "truetype", ".otf": "opentype", ".woff2": "woff2",
               ".woff": "woff"}


def _font_face_css(plan, prefix="assets/fonts/"):
    out = []
    for fam, p in plan.items():
        ext = os.path.splitext(p["dst"])[1].lower()
        fmt = FONT_FORMAT.get(ext, "truetype")
        out.append(
            "@font-face{font-family:'%s';src:url('%s%s') format('%s');"
            "font-weight:%s;font-style:normal;font-display:block;}"
            % (fam, prefix, os.path.basename(p["dst"]), fmt, p["cssWeight"]))
    return "\n".join(out)


def _line(ln, block, tex, pad, advances):
    """一整行文字（连续文本 + 行级定位 + letter-spacing 字距校正）。

    advances: {ch: advance_em}，字体里每个字的自然步进（1.0 = 一个全角）。
    字距 = 设计稿平均步进 − 字体自然步进，交给 CSS `letter-spacing`。
    """
    fs = block["size_px"]
    gs = ln.get("glyphs") or []
    if not gs:
        return ""
    ax = gs[0].get("hscale", 1) or 1
    ay = gs[0].get("vscale", 1) or 1

    # 基线 -> 行盒顶部（与逐字版同一套换算，保证纵向不变）
    a, d = block["_asc"], block["_desc"]
    top = block["_baseline"] - ((fs - (a + d) * fs) / 2 + a * fs) * ay + pad
    x = gs[0].get("x", ln["x"])

    n = len(gs)
    ls, ws = 0.0, 0.0
    if n > 1:
        # 双自由度：letter-spacing 管字间基础字距，word-spacing 只补空格差额。
        # Δ_i = (x_{i+1} - x_i) - adv_i，只累加前 n-1 个（末字 advance 不计）。
        d_char, d_space = [], []
        for i in range(n - 1):
            gap = gs[i + 1]["x"] - gs[i]["x"]
            adv_i = advances.get(gs[i]["ch"], 1.0) * fs * ax
            (d_space if gs[i]["ch"].isspace() else d_char).append(gap - adv_i)

        def _median(v):
            v = sorted(v)
            m = len(v) // 2
            return v[m] if len(v) % 2 else (v[m - 1] + v[m]) / 2.0

        if d_char:
            ls = _median(d_char) / max(ax, 1e-6)
        if d_space:
            ws = (_median(d_space) / max(ax, 1e-6)) - ls

    st = ("position:absolute;left:%.2fpx;top:%.2fpx;"
          "font-family:'%s';font-weight:%s;font-size:%.3fpx;line-height:%.3fpx;"
          "letter-spacing:%.3fpx;word-spacing:%.3fpx;font-kerning:none;white-space:pre;"
          % (x, top, block["font"], block["weight"], fs, fs, ls, ws))
    if abs(ax - 1) > 1e-6 or abs(ay - 1) > 1e-6:
        st += "transform:scale(%.6f,%.6f);transform-origin:0 0;" % (ax, ay)
    if tex:
        bx0, by0, bx1, by1 = tex["box"]
        st += ("color:transparent;-webkit-text-fill-color:transparent;"
               "background-image:url('%s');"
               "background-size:%.2fpx %.2fpx;background-position:%.2fpx %.2fpx;"
               "background-repeat:no-repeat;-webkit-background-clip:text;"
               "background-clip:text;"
               % (tex["file"], (bx1 - bx0) / max(ax, 1e-6), (by1 - by0) / max(ay, 1e-6),
                  (bx0 - x) / max(ax, 1e-6), (by0 - top) / max(ay, 1e-6)))
    else:
        rgb = block["fill"]["rgb"] or (0, 0, 0)
        st += "color:rgb(%d,%d,%d);" % tuple(rgb)

    text = ln.get("text") or "".join(g["ch"] for g in gs)
    text = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return ('<div class="ln" data-layout-allow-overflow style="%s">%s</div>'
            % (st, text))


def render_page(spec, plan, asc_desc, page_no, duration=5.0, title=None,
                advances=None):
    """返回 (index_html, blocks_json)。

    asc_desc: {font_ps: (ascent_ratio, descent_ratio)}
    advances: {font_ps: {ch: advance_em}}，缺省按全角 1.0 估算（CJK 正确）。
    """
    advances = advances or {}
    canvas_w = spec["frame"]["canvas_w"]
    canvas_h = spec["frame"]["canvas_h"]
    pad = -1.0     # BASELINE_NUDGE_PX

    parts = []
    metas = []
    skipped_non_editable = []
    for b in spec["blocks"]:
        # A0 降级块：底图里字没抹掉，绝不能再叠一层 DOM 文字（会双影）
        if b.get("domAllowed") is False:
            skipped_non_editable.append({
                "id": b["id"],
                "text": b["text"][:40],
                "reason": b.get("redactStatus") or "FAILED_KEEP_IN_BG",
            })
            continue
        a, d = asc_desc.get(b["font"], (0.88, 0.12))
        bb = dict(b)
        bb["_asc"], bb["_desc"] = a, d
        adv = advances.get(b["font"]) or {}
        lines = []
        for ln in b["lines"]:
            bb["_baseline"] = ln["baseline"]
            s = _line(ln, bb, b.get("texture"), pad, adv)
            if s:
                lines.append(s)
        if not lines:
            continue
        parts.append('<div class="tb" id="%s" data-hf-id="%s">%s</div>'
                     % (b["id"], b["id"], "".join(lines)))
        metas.append({
            "id": b["id"],
            "kind": b["fill"]["kind"],
            "font": b["font"],
            "weight": b["weight"],
            "weightProvenance": b["weightProvenance"],
            "size_px": b["size_px"],
            "text": b["text"].replace("\n", "\\n"),
            "ink": b["ink"],
            "x": b["ink"][0] if b["ink"] else None,
            "y": b["ink"][1] if b["ink"] else None,
            "w": round(b["ink"][2] - b["ink"][0], 1) if b["ink"] else None,
            "h": round(b["ink"][3] - b["ink"][1], 1) if b["ink"] else None,
            "mask": b["mask"]["file"] if b.get("mask") else None,
            "mask_box": b["mask"]["box"] if b.get("mask") else None,
            "lines": len(lines),
        })

    faces = _font_face_css(plan)
    html = """<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>{title}</title>
<style>
{faces}
* {{ margin:0; padding:0; box-sizing:border-box; }}
html,body {{ width:{w}px; height:{h}px; overflow:hidden; background:#140808; }}
#root {{ position:relative; width:{w}px; height:{h}px; overflow:hidden; }}
.tb {{ position:absolute; inset:0; }}
</style></head>
<body>
<div id="root" data-composition-id="scene-p{page:02d}" data-width="{w}" data-height="{h}"
     data-start="0" data-duration="{dur}" data-fps="30" data-no-timeline>
  <img id="bg" src="assets/bg.png" data-hf-id="bg"
       style="position:absolute;left:0;top:0;width:{w}px;height:{h}px;">
{blocks}
</div>
<script>window.__timelines = window.__timelines || {{}};</script>
</body></html>
""".format(title=title or ("page %d" % page_no), faces=faces,
           w=canvas_w, h=canvas_h, page=page_no, dur=duration,
           blocks="\n".join(parts))
    return html, {"page": page_no, "blocks": metas,
                  "skipped": spec.get("skipped", []),
                  "nonEditableDisplayArt": skipped_non_editable}


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    print(__doc__)
