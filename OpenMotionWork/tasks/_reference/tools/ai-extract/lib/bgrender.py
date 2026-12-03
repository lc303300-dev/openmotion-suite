# -*- coding: utf-8 -*-
"""bgrender.py — 生成 `full.png`（真值渲染）与 `bg.png`（抹字后的底图）。

## 两图分工

    full.png  设计稿原样渲染，是**唯一颜色真值**：字形颜色、墨迹 bbox 都从这里量
    bg.png    同一页抹掉全部文字后的渲染，供 DOM 文字层压在下面

## 抹字的两类（都看不见普通 text redaction）

1. **image-filled text**：标题其实是「字形裁切 + 内嵌图」，`.ai` 里 `fill is None`。
   要把该 xref 对应的**所有资源名**都注释掉 —— 同一 xref 常被多个名字引用
   （历史 p02：`Im1` 画在画布外、`Im7` 画在标题处，只注释一个会留下双影）。
2. **outlined text**：标题导成字形轮廓 + 阴影填充，PDF 里没有 text 算子。
   按 `.ai` 几何框擦除，且必须用 `PDF_REDACT_LINE_ART_REMOVE_IF_COVERED`
   （`IF_TOUCHED` 会把字形底下的色板一起删掉，实测 p04「陆家嘴」红牌消失）。

## `_bg_sig.txt` 升级（蓝图 §8 铁律 2）

历史签名只有 `ai_m + images_to_drop + ol_boxes`，缺 `sha256` 与渲染宽度，
于是「换了个同名文件」或「2440/3840 静默切换」都会命中错误缓存。新签名：

    ai_sha256 + AI_RENDER_W + layers + scriptVersion

任一项变化即重建。
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys

SCRIPT_VERSION = 4      # 本模块逻辑变更时 +1，强制所有历史缓存失效
                        # v2: ai_sha256 + render_w + layers
                        # v3: 加入 page 字段（修「跨页误命中底图」）
                        # v4: make_bg 文字抹除改三路并集（texttrace + rawdict），
                        #     修 p03 标题「TJ 分段只报第一行」导致的半截残字


def _sig_payload(ai_sha, render_w, drop_names, ol_boxes, glyph_boxes, page_no=None,
                 hide_layers="auto"):
    return {
        "v": SCRIPT_VERSION,
        "hide_layers": hide_layers,
        "ai_sha256": ai_sha,
        "render_w": int(render_w),
        # 页码必须进签名：否则同一输出目录复用不同页时会命中别人的底图
        "page": page_no,
        "images_to_drop": sorted(n for n in drop_names if n),
        "redact_boxes": ["%.2f,%.2f,%.2f,%.2f" % tuple(b) for b in ol_boxes],
        "glyph_boxes": ["%.2f,%.2f,%.2f,%.2f" % tuple(b) for b in glyph_boxes],
    }


def sig_of(payload):
    return hashlib.sha1(
        json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()


def read_sig(path):
    try:
        raw = open(path, encoding="utf-8").read().strip()
        return json.loads(raw) if raw.startswith("{") else {"legacy": raw}
    except Exception:
        return None


def write_sig(path, payload, digest):
    rec = dict(payload)
    rec["sha1"] = digest
    json.dump(rec, open(path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)


def make_bg(ai_path, page_no, out_dir, render_w, drop_names=None,
            redact_boxes=None, glyph_boxes=None, force=False, quiet=False,
            assets_subdir="assets", hide_layers="auto"):
    """产出 <out_dir>/full.png 与 <out_dir>/<assets_subdir>/bg.png。

    两图落位不同（这是历史踩过的坑）：
      * `full.png` 是**真值渲染**，只给管线自己量颜色/墨迹用，留在页根目录；
      * `bg.png` 是**运行时素材**，必须落在 `assets/` 下，与 HTML 里的
        `src="assets/bg.png"` 对齐 —— 否则 Chrome 直接 onerror，整页黑底。
    """
    from . import aicache
    ai_sha = aicache.sha256_file(ai_path)
    drop_names = [n for n in (drop_names or []) if n]
    redact_boxes = list(redact_boxes or [])
    glyph_boxes = list(glyph_boxes or [])

    payload = _sig_payload(ai_sha, render_w, drop_names, redact_boxes, glyph_boxes,
                           page_no=page_no, hide_layers=hide_layers)
    digest = sig_of(payload)

    os.makedirs(out_dir, exist_ok=True)
    assets_dir = os.path.join(out_dir, assets_subdir)
    os.makedirs(assets_dir, exist_ok=True)
    full_png = os.path.join(out_dir, "full.png")
    bg_png = os.path.join(assets_dir, "bg.png")
    sig_path = os.path.join(out_dir, "_bg_sig.txt")

    old = read_sig(sig_path)
    hit = (not force and os.path.exists(full_png) and os.path.exists(bg_png)
           and old and old.get("sha1") == digest)
    if hit:
        if not quiet:
            print("    bg 缓存命中（sha1=%s…）" % digest[:12])
        return {"full": full_png, "bg": bg_png, "sig": digest, "cache": True,
                "payload": payload}

    cmd = [sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                        "make_bg.py"),
           ai_path, str(page_no), out_dir]
    if drop_names:
        cmd += ["--comment-image"] + drop_names
    if redact_boxes:
        cmd += ["--redact-box"] + ["%.2f,%.2f,%.2f,%.2f" % tuple(b) for b in redact_boxes]
    if glyph_boxes:
        cmd += ["--glyph-box"] + ["%.2f,%.2f,%.2f,%.2f" % tuple(b) for b in glyph_boxes]
    if hide_layers:
        cmd += ["--hide-layers", str(hide_layers)]
    env = dict(os.environ, AI_RENDER_W=str(int(render_w)))
    r = subprocess.run(cmd, check=False, capture_output=True, env=env)
    raw_bg = os.path.join(out_dir, "bg.png")
    if r.returncode != 0 or not os.path.exists(raw_bg) or not os.path.exists(full_png):
        raise RuntimeError(
            "make_bg 失败 rc=%d\n%s" % (
                r.returncode, r.stderr.decode("utf-8", "replace")[-1200:]))
    # make_bg.py 两张都写 out_dir；把运行时素材搬进 assets/
    shutil.move(raw_bg, bg_png)
    write_sig(sig_path, payload, digest)
    if not quiet:
        print("    bg 重建：drop=%s redact=%d glyph=%d  -> %s"
              % (drop_names or "无", len(redact_boxes), len(glyph_boxes), digest[:12]))
    return {"full": full_png, "bg": bg_png, "sig": digest, "cache": False,
            "payload": payload}


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    print(__doc__)
