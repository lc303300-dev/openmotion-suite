# -*- coding: utf-8 -*-
"""assemble.py — 把逐页产物合成**单个** HyperFrames 工程根（可直接 archive import）。

    python assemble.py <book_dir> <out_dir> [--title "..."] [--duration 5.0]

## 为什么必须有这一步（实测踩过）

`openmotion_project_archive(action="import")` 的校验原话是
**"Expected one HyperFrames project folder"** —— ZIP 根下必须是
**一个**工程（有 `index.html` + `hyperframes.json`），
不能是 `p01/ p02/ …` 十个并列目录。第一版直接把 `out_all/` 打包，
import 直接报 `INVALID_PROJECT_ARCHIVE`。

## 产物结构（与历史工程 `d29f3b06` 完全一致）

    <out>/
        index.html          主时间轴：10 个 scene-host 顺序排布
        hyperframes.json    {"paths": {blocks/components/assets}}
        compositions/
            scene-01.html … scene-10.html   每页一个 scene（从 pNN 迁入）
        assets/
            gsap.min.js
            p01/bg.png … p10/bg.png         底图
            p01/fonts/* …                   字体（跨页共享同一份内容）
            p01/hl_*.png …                  蒙版
            p01/tex_*.png …                 纹理

## 关键约束

1. **`data-fps="30"` 写死在主容器**（AGENTS §0.1 默认规格）。
2. 每个 scene-host 带 `data-start` / `data-duration`，**不要**在 host 上
   写 `data-hidden`（会导致整页不渲染，见 AGENTS §6.1）。
3. 字体文件按内容哈希命名，跨页同名即同一份 —— 只复制一次，不重复占体积。
4. `gsap.min.js` 必须就位（从历史工程复制，或由调用方指定）。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys

HYPERFRAMES_JSON = {
    "$schema": "https://hyperframes.heygen.com/schema/hyperframes.json",
    "paths": {"blocks": "compositions",
              "components": "compositions/components",
              "assets": "assets"},
}

MAIN_TMPL = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>{title}</title>
  <script src="assets/gsap.min.js"></script>
  <style>
    * {{ box-sizing: border-box; margin: 0; padding: 0; }}
    html, body {{ width: {W}px; height: {H}px; overflow: hidden; background: #000; }}
    #main {{ position: relative; width: {W}px; height: {H}px; overflow: hidden; background: #000; }}
    .scene-host {{ position: absolute; inset: 0; width: {W}px; height: {H}px; overflow: hidden; }}
  </style>
</head>
<body>
  <div id="main" data-hf-id="root-main" data-composition-id="main" data-start="0"
       data-duration="{total:.2f}" data-width="{W}" data-height="{H}" data-fps="{fps}">
{hosts}
  </div>
  <script>
    window.__timelines = window.__timelines || {{}};
    window.__timelines["main"] = gsap.timeline({{ paused: true }});
  </script>
</body>
</html>
"""

HOST_TMPL = ('    <div id="scene-{n:02d}" class="clip scene-host" data-hf-id="host-scene-{n:02d}" '
             'data-composition-id="scene-{n:02d}" data-composition-src="compositions/scene-{n:02d}.html" '
             'data-width="{W}" data-height="{H}" data-start="{start:.2f}" '
             'data-duration="{dur:.2f}" data-track-index="{n}" data-track-kind="graphics" '
             'style="z-index:{n};"></div>')


def find_gsap(workspace_root):
    """找一个可用的 gsap.min.js（优先历史工程里的那份）。"""
    cands = []
    projects = os.path.join(workspace_root, "data", "projects")
    if os.path.isdir(projects):
        for d in os.listdir(projects):
            p = os.path.join(projects, d, "assets", "gsap.min.js")
            if os.path.exists(p):
                cands.append(p)
    node = os.path.join(workspace_root, ".openmotion-home")
    for root, _dirs, files in os.walk(node):
        if "gsap.min.js" in files:
            cands.append(os.path.join(root, "gsap.min.js"))
            if len(cands) > 6:
                break
    return cands[0] if cands else None


def detect_static(html, tag=""):
    """判断一页是否「静帧」。返回问题列表（空 = 有真实动效）。

    蓝图 v4.5 §7.3 门禁 1。判据（任一命中即静帧）：

      1. 根容器带 `data-no-timeline`  —— extract_ai 静态页的标志
      2. 没有 `gsap.timeline(`         —— 完全没建时间轴
      3. 没有 `__timelines[...] =`      —— 时间轴没注册，HyperFrames 驱动不到
      4. 时间轴里没有任何补间          —— 只有空壳 `gsap.timeline({paused:true})`

    第 4 条最隐蔽：主 index.html 里那句
    `window.__timelines["main"] = gsap.timeline({ paused: true })`
    是**空时间轴**，看起来像有动效，实际一帧都不会变。
    """
    import re
    probs = []
    if "data-no-timeline" in html:
        probs.append("带 data-no-timeline（静态页标志）")
    has_timeline = "gsap.timeline(" in html
    has_register = re.search(r"__timelines\s*\[[^\]]+\]\s*=", html) is not None
    tween_re = re.compile(r"\.(fromTo|to|from|set|add|call)\s*\(")
    n_tween = len(tween_re.findall(html))
    if not has_timeline:
        probs.append("无 gsap.timeline")
    if not has_register:
        probs.append("未注册 __timelines[...]")
    if has_timeline and n_tween == 0:
        probs.append("时间轴为空壳（零补间）")
    return probs


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("book_dir")
    ap.add_argument("out_dir")
    ap.add_argument("--title", default="OpenMotion Book")
    ap.add_argument("--duration", type=float, default=5.0)
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--canvas", default="", help="WxH，默认从 p01 读")
    ap.add_argument("--allow-static", action="store_true",
                    help="允许装入静帧页（仅原型/占位场景；正式出片严禁）")
    a = ap.parse_args(argv)

    book = os.path.abspath(a.book_dir)
    out = os.path.abspath(a.out_dir)
    pages = sorted(d for d in os.listdir(book)
                   if d.startswith("p") and os.path.isdir(os.path.join(book, d)))
    if not pages:
        raise SystemExit("找不到任何 pNN 页面目录：%s" % book)

    os.makedirs(os.path.join(out, "compositions"), exist_ok=True)
    os.makedirs(os.path.join(out, "assets"), exist_ok=True)

    # 画布尺寸：从第一页 index.html 读
    W = H = None
    if a.canvas and "x" in a.canvas:
        W, H = [int(v) for v in a.canvas.lower().split("x")]
    else:
        import re
        head = open(os.path.join(book, pages[0], "index.html"), encoding="utf-8").read()
        m = re.search(r'data-width="(\d+)"\s+data-height="(\d+)"', head)
        if m:
            W, H = int(m.group(1)), int(m.group(2))
    if not W:
        raise SystemExit("无法确定画布尺寸，请用 --canvas WxH 指定")
    print("画布 %dx%d @ %dfps，共 %d 页" % (W, H, a.fps, len(pages)))

    hosts = []
    font_owner = {}     # 字体文件名 -> 第一次出现它的页目录（pNN）
    font_copied = set()
    allow_static = a.allow_static
    static_rejects = []
    for i, pd in enumerate(pages, start=1):
        src = os.path.join(book, pd)
        idx = os.path.join(src, "index.html")
        if not os.path.exists(idx):
            print("  WARN 跳过 %s（无 index.html）" % pd)
            continue
        html = open(idx, encoding="utf-8").read()

        # ---- 静帧拒收门禁（蓝图 v4.5 §7.3，防「静帧全绿」）
        #
        # 背景：曾有一次 50 秒完全静止的 PPT 全绿通过
        # ASSERT_STATUS PASS + 技术校验 14/14 + hyperframes check 0 error，
        # 成片只有 1.1 Mbps（静止帧被 H.264 压扁）。
        # 根因是这里**静默接受**了 extract_ai 的静态页（带 data-no-timeline），
        # 因为漏跑了 motion.py。此处焊死：默认拒收，必须 --allow-static 显式放行。
        static_problems = detect_static(html, pd)
        if static_problems:
            msg = "  [静帧] %s：%s" % (pd, "；".join(static_problems))
            print(msg)
            static_rejects.append((pd, static_problems))
            if not allow_static:
                continue        # 不装这一页
            print("    （--allow-static 已放行，该页将作为静帧装入）")

        # scene 文件 = 源页的 @font-face + #root 片段 + <script>（动效）
        #
        # **两处都必须搬，漏一处就静默变静帧**：
        #   ① `@font-face`：不搬则全页字体回退（渲染对比炸，但 check 仍 0 error）
        #   ② `<script>`：不搬则 GSAP 动效全丢，页面变静帧（这就是「静帧全绿」的成因）
        import re
        m_style = re.search(r"<style>(.*?)</style>", html, re.S)
        src_style = m_style.group(1) if m_style else ""
        font_faces = "\n".join(
            ln for ln in src_style.split("\n") if "@font-face" in ln)
        # 字体 URL 也要改成 ../assets/pNN/fonts/（与下面的资源改写保持一致）
        font_faces = font_faces.replace("url('assets/", "url('../assets/%s/" % pd)
        font_faces = font_faces.replace('url("assets/', 'url("../assets/%s/' % pd)
        # 跨页去重：字体只物理复制一份（放在首次出现的 pNN 下），
        # 后面页面的 @font-face 必须改指向**那份**，否则 404
        # （实测：不重写会报 126 个 runtime error，每页缺自己那份字体）
        def _reown(m):
            fn = m.group(2)
            owner = font_owner.setdefault(fn, pd)
            return "%s../assets/%s/fonts/%s%s" % (m.group(1), owner, fn, m.group(3))

        font_faces = re.sub(
            r"(url\(')(?:\.\./)?assets/[^/']+/fonts/([^']+)('\))",
            _reown, font_faces)

        # ---- v4.5.3：必须搬「入场块初始态」样式（`#bNN { opacity: 0; }`）
        #
        # ## 病根（实测用户可见闪烁）
        #
        # `motion.py` 从 v4.5.3 起给每个入场块写 `#bNN { opacity: 0; }`，
        # 目的是防「t=0 全亮 → t=0.05 被 fromTo 拉黑」的闪烁。
        # 但历史 `assemble.py` 重建 `<style>` 时**只保留 `@font-face` 行**，
        # 把这条初始态整个丢掉，于是闪烁在最终工程里依然存在：
        #
        #     t=0.00s  窗口亮度 83.91   ← 全亮
        #     t=0.05s  窗口亮度 43.71   ← 瞬间消失（用户看到的"闪烁"）
        #
        # 只搬 `#... { ... }` 形式的**单行样式规则**，不搬 `*` / `#root` /
        # `.tb` 等布局规则（那些下面自己写，避免重复）。
        INIT_RULE_RE = re.compile(r"^\s*(?:#|\.)[\w-]+\s*\{[^}]*\}\s*$")
        init_rules = "\n".join(
            ln.strip() for ln in src_style.split("\n")
            if INIT_RULE_RE.match(ln)
            and "@font-face" not in ln
            and not re.match(r"^\s*(?:#root|\.tb)\s*\{", ln))

        m = re.search(r'(<div id="root".*?</div>)\s*(?:<script>|</body>)', html, re.S)
        body = m.group(1) if m else html

        # 搬动效脚本（含 __timelines 注册）。丢掉它 = 页面变静帧。
        m_script = re.search(r"(<script>\s*\(function\s*\(\s*\)\s*\{.*?</script>)",
                             html, re.S)
        motion_script = m_script.group(1) if m_script else ""

        scene_html = (
            "<template>\n<style>\n"
            "* { box-sizing: border-box; margin: 0; padding: 0; }\n"
            "#root { position: absolute; inset: 0; width: %dpx; height: %dpx; overflow: hidden; }\n"
            ".tb { position: absolute; inset: 0; }\n"
            "%s\n%s\n"
            "</style>\n%s\n%s\n</template>\n"
            % (W, H, font_faces, init_rules, body, motion_script))
        open(os.path.join(out, "compositions", "scene-%02d.html" % i),
             "w", encoding="utf-8").write(scene_html)

        # 资源：按页前缀归入 assets/pNN/
        sdir = os.path.join(src, "assets")
        ddir = os.path.join(out, "assets", pd)
        os.makedirs(ddir, exist_ok=True)
        if os.path.isdir(sdir):
            for root, _dirs, files in os.walk(sdir):
                rel = os.path.relpath(root, sdir)
                for f in files:
                    sp = os.path.join(root, f)
                    if f.endswith((".woff2", ".ttf", ".otf")):
                        # 字体按内容哈希去重：同名即同一份
                        if f in font_copied:
                            continue
                        font_copied.add(f)
                    dp = os.path.join(ddir, rel, f) if rel != "." else os.path.join(ddir, f)
                    os.makedirs(os.path.dirname(dp), exist_ok=True)
                    shutil.copy2(sp, dp)

        # 改写 scene 内的资源路径：assets/ → ../assets/pNN/
        #
        # scene 文件在 compositions/ 下，assets/ 在工程根，所以必须**回退一层**。
        # 第一版写成 assets/pNN/ 会被解析成 compositions/assets/pNN/，
        # pack_zip 的引用校验直接报 10 处缺失（实测）。
        spath = os.path.join(out, "compositions", "scene-%02d.html" % i)
        s = open(spath, encoding="utf-8").read()
        for a_old, a_new in (
            ("url('assets/", "url('../assets/%s/" % pd),
            ('url("assets/', 'url("../assets/%s/' % pd),
            ('src="assets/', 'src="../assets/%s/' % pd),
            ("url(assets/", "url(../assets/%s/" % pd),
        ):
            s = s.replace(a_old, a_new)
        open(spath, "w", encoding="utf-8").write(s)

        hosts.append(HOST_TMPL.format(
            n=i, W=W, H=H, start=(i - 1) * a.duration, dur=a.duration))
        print("  scene-%02d ← %s" % (i, pd))

    total = len(hosts) * a.duration
    open(os.path.join(out, "index.html"), "w", encoding="utf-8").write(
        MAIN_TMPL.format(title=a.title, W=W, H=H, fps=a.fps, total=total,
                         hosts="\n".join(hosts)))
    json.dump(HYPERFRAMES_JSON,
              open(os.path.join(out, "hyperframes.json"), "w", encoding="utf-8"),
              ensure_ascii=False)

    # gsap
    gsap_dst = os.path.join(out, "assets", "gsap.min.js")
    if not os.path.exists(gsap_dst):
        workspace = os.path.abspath(os.path.join(os.path.dirname(__file__),
                                                 "..", "..", "..", "..", ".."))
        src_gsap = find_gsap(workspace)
        if src_gsap:
            shutil.copy2(src_gsap, gsap_dst)
            print("  gsap.min.js ← %s" % os.path.relpath(src_gsap, workspace))
        else:
            raise SystemExit("找不到 gsap.min.js，请手工放入 %s" % gsap_dst)

    # ---- 合成后复验：每个 scene 必须真的带动效（防「搬了但搬坏」）
    dead = []
    for i in range(1, len(hosts) + 1):
        sp = os.path.join(out, "compositions", "scene-%02d.html" % i)
        if not os.path.exists(sp):
            dead.append(("scene-%02d" % i, ["文件缺失"]))
            continue
        probs = detect_static(open(sp, encoding="utf-8").read())
        if probs:
            dead.append(("scene-%02d" % i, probs))

    if static_rejects and not allow_static:
        print("\n[BLOCKED] %d 页是静帧，已拒装：" % len(static_rejects))
        for pd, probs in static_rejects:
            print("   %s：%s" % (pd, "；".join(probs)))
        print("\n  修法：先跑 motion.py 生成动效页，再 assemble：")
        print("    python -m lib.motion <静态页目录> <动效页目录>")
        print("  仅原型/占位场景可加 --allow-static 显式放行。")
        return 1
    if dead and not allow_static:
        print("\n[BLOCKED] 合成后仍有 %d 个 scene 无有效动效：" % len(dead))
        for name, probs in dead:
            print("   %s：%s" % (name, "；".join(probs)))
        return 1

    # ---- 写 HyperFrames 原生 motion sidecar（蓝图 v4.5 §7.2 门禁 2）
    #
    # **这一步是 motion.enabled 的唯一开关**：没有 `*.motion.json`，
    # `hyperframes check` 就报 `motion: {enabled: false, samples: 0}`，
    # 看着 ok:true 实际动效层完全没跑。实测源码确认：
    #   enabled = motion.kind !== "none" && !options.range
    #   motion.kind = resolveMotionSpec(dir).kind  ← 找 *.motion.json
    if not allow_static:
        from . import motionspec
        scenes = motionspec.scenes_from_project(out)
        spec_path, stat = motionspec.write(out, scenes, total)
        print("  motion sidecar ← %s（%d 条断言：%s）"
              % (os.path.basename(spec_path), stat["total"], stat["kinds"]))
        print("\nDONE  %s  %d scenes  %.1fs  %dx%d@%d  （全部 scene 动效有效 + sidecar 已写）"
              % (out, len(hosts), total, W, H, a.fps))
    else:
        print("  --allow-static 模式：跳过 motion sidecar 写入")
        print("\nDONE  %s  %d scenes  %.1fs  %dx%d@%d  （静态可编辑工程合装完成）"
              % (out, len(hosts), total, W, H, a.fps))
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
