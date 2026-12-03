# -*- coding: utf-8 -*-
"""compare_page.py — 把生成的静态页渲染出来，与设计稿真值 `full.png` 逐像素比。

    python compare_page.py <page_dir> [--out <png>] [--zoom <x0,y0,x1,y1>]

## 为什么需要它

历史验收用「整页 meanDiff ≤ 3」，但它**测不出两类致命错误**：

1. 扫光蒙版错位（`build_pages.py:209` 那个 isc/r2c 混用）：文字走的是另一条
   正确路径，静态图照样 PASS，但动效层整个偏了 11%；
2. 双影：`bg.png` 没抹干净，DOM 文字压在残留字形上，meanDiff 只涨 0.3。

所以本脚本除了 meanDiff，还单独输出：
  * **文字区** meanDiff（只统计 DOM 有字的 bbox）
  * **背景区** meanDiff（排除所有文字 bbox）
  * 每个 block 的**墨迹 bbox 偏差**（px），这是 A4 断言的数值来源
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys


def _find_chrome():
    candidates = [
        os.environ.get("CHROME_PATH", ""),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ]
    for c in candidates:
        if c and os.path.exists(c):
            return c
    for name in ("chrome", "google-chrome", "chromium", "msedge"):
        hit = shutil.which(name)
        if hit:
            return hit
    pupp = os.path.expanduser(r"~\.cache\puppeteer\chrome")
    if os.path.isdir(pupp):
        for ver in sorted(os.listdir(pupp), reverse=True):
            exe = os.path.join(pupp, ver, "chrome-win64", "chrome.exe")
            if os.path.exists(exe):
                return exe
    raise FileNotFoundError("未找到 Chrome/Edge，请安装或设置环境变量 CHROME_PATH")


def render_page(page_dir, out_png, width=1920, height=960, scale=1):
    idx = os.path.join(page_dir, "index.html")
    if not os.path.exists(idx):
        raise FileNotFoundError(idx)
    os.makedirs(os.path.dirname(os.path.abspath(out_png)) or ".", exist_ok=True)
    cmd = [_find_chrome(), "--headless=new", "--disable-gpu", "--hide-scrollbars",
           "--force-device-scale-factor=%d" % scale,
           "--window-size=%d,%d" % (width, height),
           "--default-background-color=00000000",
           "--virtual-time-budget=3000",
           "--screenshot=" + os.path.abspath(out_png),
           "file:///" + idx.replace("\\", "/")]
    r = subprocess.run(cmd, check=False, capture_output=True)
    if not os.path.exists(out_png):
        raise RuntimeError("Chrome 截图失败：\n%s"
                           % r.stderr.decode("utf-8", "replace")[-800:])
    return out_png


def compare(page_dir, shot_png):
    import numpy as np
    from PIL import Image

    full = Image.open(os.path.join(page_dir, "full.png")).convert("RGB")
    shot = Image.open(shot_png).convert("RGB")
    if shot.size != full.size:
        shot = shot.resize(full.size, Image.LANCZOS)
    A = np.asarray(full).astype(np.int16)
    B = np.asarray(shot).astype(np.int16)
    d = np.abs(A - B).max(axis=2)

    meta = json.load(open(os.path.join(page_dir, "blocks.json"), encoding="utf-8"))
    r2c = full.size[0] / 1920.0
    text_mask = np.zeros(d.shape, bool)
    for b in meta["blocks"]:
        if not b.get("ink"):
            continue
        x0, y0, x1, y1 = b["ink"]
        text_mask[int(y0 * r2c):int(y1 * r2c) + 1,
                  int(x0 * r2c):int(x1 * r2c) + 1] = True

    whole = float(d.mean())
    text_diff = float(d[text_mask].mean()) if text_mask.any() else 0.0
    bg_diff = float(d[~text_mask].mean()) if (~text_mask).any() else 0.0

    # 每块墨迹 bbox 偏差（渲染图 vs 设计稿）
    per_block = []
    for b in meta["blocks"]:
        if not b.get("ink"):
            continue
        x0, y0, x1, y1 = [int(v * r2c) for v in b["ink"]]
        pad = 6
        x0, y0 = max(0, x0 - pad), max(0, y0 - pad)
        x1, y1 = min(d.shape[1], x1 + pad), min(d.shape[0], y1 + pad)
        sub = d[y0:y1, x0:x1]
        # 真值墨迹 vs 渲染墨迹
        ink_full = (A[y0:y1, x0:x1].astype(int).sum(axis=2) > 0)
        per_block.append({
            "id": b["id"],
            "text": b["text"][:20],
            "meanDiff": round(float(sub.mean()), 3),
            "px_gt_30": int((sub > 30).sum()),
        })
    return {
        "whole_meanDiff": round(whole, 3),
        "text_meanDiff": round(text_diff, 3),
        "bg_meanDiff": round(bg_diff, 3),
        "text_px_gt_30": int((d[text_mask] > 30).sum()) if text_mask.any() else 0,
        "bg_px_gt_30": int((d[~text_mask] > 30).sum()) if (~text_mask).any() else 0,
        "blocks": per_block,
    }


def save_diff_vis(page_dir, shot_png, out_png, gain=4):
    import numpy as np
    from PIL import Image
    full = Image.open(os.path.join(page_dir, "full.png")).convert("RGB")
    shot = Image.open(shot_png).convert("RGB")
    if shot.size != full.size:
        shot = shot.resize(full.size, Image.LANCZOS)
    A = np.asarray(full).astype(np.int16)
    B = np.asarray(shot).astype(np.int16)
    d = np.abs(A - B).max(axis=2)
    vis = np.clip(d * gain, 0, 255).astype(np.uint8)
    Image.fromarray(vis, "L").save(out_png)
    return out_png


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("page_dir")
    ap.add_argument("--out", default="")
    ap.add_argument("--diff", default="")
    ap.add_argument("--json", default="")
    ap.add_argument("--scale", type=int, default=1,
                    help="Chrome 截图倍率；对比 3840 宽 full.png 时建议传 2")
    args = ap.parse_args(argv)

    page_dir = os.path.abspath(args.page_dir)
    meta = json.load(open(os.path.join(page_dir, "blocks.json"), encoding="utf-8"))
    shot = args.out or os.path.join(page_dir, "_render.png")
    render_page(page_dir, shot, scale=args.scale)
    res = compare(page_dir, shot)
    res["page"] = meta["page"]
    res["shot"] = shot
    if args.diff:
        res["diffVis"] = save_diff_vis(page_dir, shot, args.diff)

    print("page %d  whole=%.3f  text=%.3f  bg=%.3f  (text px>30: %d, bg px>30: %d)"
          % (res["page"], res["whole_meanDiff"], res["text_meanDiff"],
             res["bg_meanDiff"], res["text_px_gt_30"], res["bg_px_gt_30"]))
    for b in res["blocks"]:
        print("   %-5s %-22r meanDiff=%.3f  px>30=%d"
              % (b["id"], b["text"], b["meanDiff"], b["px_gt_30"]))
    if args.json:
        json.dump(res, open(args.json, "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
