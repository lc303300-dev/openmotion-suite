# -*- coding: utf-8 -*-
"""aicache.py — `.ai` 解析结果的全局共享缓存（蓝图 §8 铁律 2）。

病根：`.ai` 里 337 MB 的 Illustrator 私有数据（PGF/AI text stream）解析一次要
1–2 分钟，历史脚本把它缓存在**任务目录**里，于是删任务目录＝丢缓存，每轮重解析。

本模块把缓存统一落盘到 `tasks\\_cache\\ai\\<aiSha256>\\`，跨任务、跨版本共享：

    tasks\\_cache\\ai\\<sha256前16位>\\
        meta.json      ← {sha256, size, mtime, source, storiesSha256, schema}
        stories.json   ← 解析产物（artboards + stories）

设计要点：
  * **键是内容哈希**，不是文件名/路径 —— 同一设计换个名字重新保存，仍然命中；
  * meta.json 里记 `sha256` 与 `schema`，Schema 升版自动失效重建；
  * 解析失败不写缓存，避免半截文件被永久复用；
  * 缓存目录只读不删（蓝图硬边界：禁删 `tasks\\_cache\\ai\\`）。
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile

SCHEMA = 1

# 工作区根 = tasks\_reference\tools\ai-extract\lib\aicache.py 上溯 5 层
HERE = os.path.dirname(os.path.abspath(__file__))
WORKSPACE = os.path.abspath(os.path.join(HERE, "..", "..", "..", "..", ".."))
CACHE_ROOT = os.path.join(WORKSPACE, "tasks", "_cache", "ai")
VENDOR = os.path.join(WORKSPACE, "tasks", "_reference", "tools", "ai-extract", "vendor")


def sha256_file(path, chunk=1 << 20):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            b = fh.read(chunk)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def cache_dir_for(ai_path):
    """按内容哈希定位缓存目录（不存在则建）。"""
    key = sha256_file(ai_path)[:16]
    d = os.path.join(CACHE_ROOT, key)
    os.makedirs(d, exist_ok=True)
    return d


def _extract_with_node(ai_path, out_json):
    """调用 ai-file 解析器（Node）导出 artboards + stories。"""
    script = os.path.join(VENDOR, "extract_ai_text.mjs")
    if not os.path.exists(script):
        raise RuntimeError(
            "缺少 .ai 解析器：%s\n"
            "请在 %s 下 `npm install ai-file illustrator-pgf`（vendor 目录随管线发布）。"
            % (script, VENDOR)
        )
    r = subprocess.run(
        ["node", script, ai_path, out_json],
        check=False, capture_output=True, cwd=VENDOR,
    )
    if r.returncode != 0 or not os.path.exists(out_json):
        raise RuntimeError(
            "解析 .ai 失败 rc=%d\nstdout: %s\nstderr: %s"
            % (r.returncode,
               r.stdout.decode("utf-8", "replace")[-800:],
               r.stderr.decode("utf-8", "replace")[-800:])
        )
    return out_json


def load(ai_path, refresh=False, quiet=False):
    """取解析结果（命中缓存则直接返回）。返回 dict{artboards, stories}。"""
    ai_path = os.path.abspath(ai_path)
    if not os.path.exists(ai_path):
        raise FileNotFoundError("源文件不存在：%s" % ai_path)

    d = cache_dir_for(ai_path)
    meta_path = os.path.join(d, "meta.json")
    stories_path = os.path.join(d, "stories.json")

    if not refresh and os.path.exists(meta_path) and os.path.exists(stories_path):
        try:
            meta = json.load(open(meta_path, encoding="utf-8"))
        except Exception:
            meta = {}
        if meta.get("schema") == SCHEMA:
            if not quiet:
                print("  [aicache] hit  %s  (%.1f MB stories.json)"
                      % (os.path.basename(d), os.path.getsize(stories_path) / 1e6))
            return json.load(open(stories_path, encoding="utf-8"))

    if not quiet:
        print("  [aicache] miss -> parsing %s (%.1f MB, 约 1-2 分钟)"
              % (os.path.basename(ai_path), os.path.getsize(ai_path) / 1e6))

    # 解析到「缓存目录内的临时文件」，成功后同盘原子替换。
    # 注意：不能把临时文件放系统 temp —— C: 与工作区常在异盘，
    # os.replace 跨盘会抛 WinError 17（实测踩到）。
    tmp_json = os.path.join(d, "_stories.tmp.json")
    try:
        _extract_with_node(ai_path, tmp_json)
        data = json.load(open(tmp_json, encoding="utf-8"))
        if not data.get("artboards") or not data.get("stories"):
            raise RuntimeError("解析产物为空：artboards=%d stories=%d"
                               % (len(data.get("artboards") or []),
                                  len(data.get("stories") or [])))
        os.replace(tmp_json, stories_path)
        meta = {
            "schema": SCHEMA,
            "source": ai_path,
            "sha256": sha256_file(ai_path),
            "size": os.path.getsize(ai_path),
            "artboards": len(data["artboards"]),
            "stories": len(data["stories"]),
            "storiesSha256": sha256_file(stories_path),
        }
        json.dump(meta, open(meta_path, "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
        if not quiet:
            print("  [aicache] stored -> %s  (%d artboards / %d stories)"
                  % (d, meta["artboards"], meta["stories"]))
        return data
    finally:
        try:
            if os.path.exists(tmp_json):
                os.remove(tmp_json)
        except Exception:
            pass


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) < 2:
        print(__doc__)
        raise SystemExit(2)
    data = load(sys.argv[1], refresh="--refresh" in sys.argv)
    print("artboards:", len(data["artboards"]), "stories:", len(data["stories"]))
