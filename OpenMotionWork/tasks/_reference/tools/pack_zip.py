# -*- coding: utf-8 -*-
"""pack_zip.py — 把「已导入素材的 OpenMotion 工程」+「新写的源码」打成一个可导入的 ZIP。

为什么不用 openmotion_edit_project 直接传源码：几十 KB 的 HTML 通过对话搬运又慢又容易抄错。
打包导入是等价的（工程、素材、字体都进新工程），只是 projectId 会变。

用法:
    python pack_zip.py <project_dir> <build_dir> <out.zip>

    project_dir  已有工程的目录（含 assets/、hyperframes.json 等）；
                 也可传 NONE / --STANDALONE / - 表示无源工程，仅把 build_dir 校验后打包
    build_dir    你生成的新源码目录（含 index.html、compositions/…）
    out.zip      输出

导入之后记得补一次元数据（requirements / assetNames），不传 files 就不会动源码：
    openmotion_edit_project(projectId, requestId, expectedRevision, expectedVersionId,
                            requirements=..., namingLanguage="zh-CN", assetNames=[...])

旧的空壳工程用 openmotion_manage_project(action="trash") 回收。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
import zipfile

# 垃圾目录（连同内容整棵跳过）
JUNK_DIRS = {".hyperframes", "node_modules", ".git", ".DS_Store", ".thumbnails",
             "__pycache__"}

# 蓝图 v4.4 §4.2 硬规则：这些**必须排除**，否则 ZIP 白胖且污染工程
#   _cache_*.json  历史 .ai 解析缓存副本（几十 KB~几 MB，运行时不需要）
#   full.png       设计稿真值渲染（管线内部用来量颜色/墨迹，运行时不需要）
#   01-ref/        参考素材（源 .ai、抽帧），绝不该进工程
EXCLUDE_DIR_NAMES = {"01-ref", "_snap", "_archive"}
EXCLUDE_FILE_RE = re.compile(
    r"^(_cache_.*\.json|_stories\.json|_bg_sig\.txt|_check\d*\.json"
    r"|_run_.*\.log|_verify_.*\.log"
    r"|full\.png"
    r"|_(crop|render|diff|full|bg|v|im|p\d+|probe|pi)_.*\.(png|html)"
    r"|contact-sheet.*\.jpg|frame-\d+.*\.png"
    r"|motion\.json|motion-log\.json|pages\.spec\.json)$")

# **必须保留**：bg.png 是运行时底图，删了页面就是黑底（实测踩过）
KEEP_ALWAYS = {"bg.png", "index.html", "hyperframes.json"}


def _excluded(rel_path, name):
    """判断某个相对路径是否应排除。KEEP_ALWAYS 优先级最高。"""
    if name in KEEP_ALWAYS:
        return False
    parts = rel_path.replace("\\", "/").split("/")
    if any(p in EXCLUDE_DIR_NAMES for p in parts[:-1]):
        return True
    if EXCLUDE_FILE_RE.match(name):
        return True
    return False


def _copy_filtered(src_dir, dst_dir, root_label=""):
    """按排除规则复制目录树，返回 (copied, skipped)。"""
    copied, skipped = 0, []
    for root, dirs, files in os.walk(src_dir):
        dirs[:] = [d for d in dirs if d not in JUNK_DIRS and d not in EXCLUDE_DIR_NAMES]
        for f in files:
            src = os.path.join(root, f)
            rel = os.path.relpath(src, src_dir)
            if _excluded(rel, f):
                skipped.append(root_label + rel)
                continue
            dst = os.path.join(dst_dir, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
            copied += 1
    return copied, skipped


REF_RE = re.compile(r"(?:\.\./)*assets/[A-Za-z0-9_\-./]+")


def main(argv):
    if len(argv) < 4:
        print(__doc__)
        return 2
    project_dir, build_dir, out_zip = argv[1], argv[2], argv[3]
    pkg = out_zip + ".pkg"
    shutil.rmtree(pkg, ignore_errors=True)
    os.makedirs(pkg, exist_ok=True)

    # 1. 工程自带的素材与元数据（project_dir 为 NONE / --STANDALONE / - 时跳过此步）
    standalone = project_dir.strip().upper() in ("NONE", "--STANDALONE", "-")
    skipped_all = []
    if standalone:
        print("standalone 模式：跳过工程目录复制，直接打包 build_dir")
    else:
        for name in os.listdir(project_dir):
            if name in JUNK_DIRS or name in EXCLUDE_DIR_NAMES:
                continue
            src = os.path.join(project_dir, name)
            dst = os.path.join(pkg, name)
            if os.path.isdir(src):
                n, sk = _copy_filtered(src, dst)
                skipped_all.extend(sk)
            else:
                if _excluded(name, name):
                    skipped_all.append(name)
                    continue
                shutil.copy2(src, dst)

    # 2. 用新源码覆盖（同样走排除规则）
    n2, sk2 = _copy_filtered(build_dir, pkg)
    skipped_all.extend(sk2)

    if skipped_all:
        print("已排除 %d 个非运行时文件：" % len(skipped_all))
        for s in skipped_all[:12]:
            print("   -", s)
        if len(skipped_all) > 12:
            print("   …另有 %d 个" % (len(skipped_all) - 12))

    # 2b. 硬校验：bg.png 必须还在（删了页面就是黑底）
    bgs = [os.path.join(r, f) for r, _d, fs in os.walk(pkg) for f in fs
           if f == "bg.png"]
    if bgs:
        print("保留运行时素材 bg.png：%d 份，共 %.1f MB"
              % (len(bgs), sum(os.path.getsize(b) for b in bgs) / 1048576))
    else:
        print("WARN 包里没有任何 bg.png（若该页确实无底图可忽略；否则页面会黑屏）")

    # 3. 校验引用到的素材都在包里
    #
    # 关键：`assets/...` 必须相对**引用它的那个 HTML 所在目录**解析，
    # 不能相对包根。历史版本用包根，遇到多页工程（p01/index.html 引用
    # assets/bg.png，实际文件在 p01/assets/bg.png）会整批误报 missing，
    # 于是每页都被判失败。单页工程恰好根目录就是 assets/ 的父目录，
    # 所以这个 bug 一直被掩盖着。
    refs = {}
    for root, _dirs, files in os.walk(pkg):
        for f in files:
            if not f.endswith((".html", ".css", ".js")):
                continue
            fp = os.path.join(root, f)
            try:
                text = open(fp, encoding="utf-8", errors="ignore").read()
            except Exception:
                continue
            for r in REF_RE.findall(text):
                refs.setdefault((root, r), fp)

    missing = []
    for (root, r), fp in sorted(refs.items()):
        target = os.path.join(root, r.replace("/", os.sep))
        if not os.path.exists(target):
            missing.append("%s  (引用自 %s)"
                           % (os.path.relpath(target, pkg),
                              os.path.relpath(fp, pkg)))
    if missing:
        print("!! 缺失素材:")
        for m in missing:
            print("   ", m)
        return 1
    print(f"素材引用 {len(refs)} 项，全部存在")

    # 3b. AGENTS.md §6.1 导出前 HTML 安全门禁（防黑屏/无字/逐帧字体抖动）
    hidden_re = re.compile(r"""\bdata-hidden(?:\s*=\s*(['"])\1)?(?=[\s>])""", re.I)
    jitter_re = re.compile(
        r"""(?:will-change\s*:|force3D\s*:\s*true|-webkit-font-smoothing\s*:\s*antialiased|text-rendering\s*:\s*geometricPrecision)""",
        re.I,
    )
    hidden_hits, jitter_hits = [], []
    for root, _dirs, files in os.walk(pkg):
        for f in files:
            if not f.endswith((".html", ".htm")):
                continue
            fp = os.path.join(root, f)
            rel_fp = os.path.relpath(fp, pkg).replace(os.sep, "/")
            txt = open(fp, encoding="utf-8", errors="ignore").read()
            if hidden_re.search(txt):
                hidden_hits.append(rel_fp)
            if jitter_re.search(txt):
                jitter_hits.append(rel_fp)
    if hidden_hits:
        print("!! 阻断打包：检测到 preview 残留 data-hidden 属性（导出会导致整页/文字不渲染）:")
        for h in hidden_hits:
            print("   ", h)
        return 1
    if jitter_hits:
        print("WARN 检测到可能导致逐帧截图文字抖动的 CSS/GSAP 提示（will-change/force3D/antialiased）:")
        for jh in jitter_hits:
            print("   ", jh)

    # 4. 打包
    if os.path.exists(out_zip):
        os.remove(out_zip)
    with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for root, dirs, files in os.walk(pkg):
            dirs[:] = [d for d in dirs if d not in JUNK_DIRS]
            for f in files:
                full = os.path.join(root, f)
                z.write(full, os.path.relpath(full, pkg).replace(os.sep, "/"))

    size = os.path.getsize(out_zip)
    with zipfile.ZipFile(out_zip) as z:
        n = len(z.namelist())
    print(f"ZIP: {out_zip}  {n} 个文件  {size/1048576:.2f} MB")
    shutil.rmtree(pkg, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main(sys.argv))
