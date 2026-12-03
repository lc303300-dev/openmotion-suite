# -*- coding: utf-8 -*-
"""motionspec.py — 生成 HyperFrames 原生 `*.motion.json` sidecar（蓝图 v4.5 §7.2）。

## 为什么必须有这个文件（关键发现）

`hyperframes check` 的 `motion.enabled` **不取决于** scene 里有没有 GSAP，
而取决于工程根有没有 `*.motion.json`。实测源码（`hyperframes/dist/chunk-XKTLYF4N.js`）：

    motion: {
      ...motionSection,
      enabled: motion.kind !== "none" && !options.range,
      specPath: motion.kind === "none" ? void 0 : motion.path,
      samples: browser.motionSampleCount
    }

    function resolveMotionSpec(projectDir) {
      const path = findMotionSpec(projectDir);   // 找 *.motion.json
      if (!path) return { kind: "none" };        // 没有 -> kind=none -> enabled=false
      ...
    }

所以「scene 有动效但没 sidecar」时，check 会报
`motion: { ok: true, enabled: false, samples: 0 }` —— 看起来通过，
实际**动效层完全没被检查**。这正是「静帧全绿」的机制。

## sidecar schema（实测 `VALIDATORS`）

```json
{
  "version": 1,
  "duration": 50,
  "assertions": [
    {"kind": "keepsMoving",  "maxStaticSec": 2},
    {"kind": "keepsMoving",  "withinSelector": "#scene-01", "maxStaticSec": 2},
    {"kind": "appearsBy",    "selector": "#b00", "bySec": 2.0},
    {"kind": "before",       "a": "#b00", "b": "#b00_shim"},
    {"kind": "staysInFrame", "selector": "#b00"}
  ]
}
```

四种 kind：
  * `keepsMoving`  —— **活性断言**：画面必须一直在动（本模块默认必写）
  * `appearsBy`    —— 某选择器必须在 N 秒内出现
  * `before`       —— a 必须先于 b 出现
  * `staysInFrame` —— 某选择器必须始终在画面内

`keepsMoving` 不带 `withinSelector` 时是「整片活性」，这正是我们要的
「画面到底动没动」。带上 `withinSelector` 可逐 scene 断言。

## 与 A7 的关系

A7 (MOTION_ALIVE) 是**我们自己的**断言（代码层非空 tween + 帧差 > 0），
`motion.json` 是**HyperFrames 原生**的活性检查。两者互为交叉验证：
sidecar 让原生 check 真的跑起来，A7 保证即使原生层被绕过我们也能抓。
"""
from __future__ import annotations

import json
import os
import sys


def build(page_scenes, duration, static_ok=False):
    """构造 sidecar dict。

    page_scenes: [{"name": "scene-01", "blocks": ["b00"], "shim": ["b00_shim"]}]
    duration:    整片时长（秒）

    ## 断言数量必须克制（实测教训）

    第一版对每个 scene、每个文字块、每条扫光都写断言，共 **67 条**。
    结果是 `hyperframes check` 在 samples 阶段**超时**
    （`no progress for 120 s`，总耗时 165s，`motion.samples = 0`），
    于是 motion 层等于没检查 —— 比不写 sidecar 更糟（假绿）。

    ## `#bNN` 跨 scene 必然歧义（实测教训 3）

    第三版给每页首块写 `appearsBy selector: "#b00"`，结果报
    `motion_selector_ambiguous: #b00 matches multiple elements`。

    原因：**10 个 scene 各自都有一个 `#b00`**（每页第一个文字块都从 b00
    编号）。HyperFrames 在主文档范围解析选择器，会把 10 个子文档里的
    `#b00` 全算进来 → 歧义 → 该断言被丢弃（10 条全废）。

    `withinSelector` 也不能救：它同样跨文档失效（见上面教训 2）。

    结论：**sidecar 只做整片级活性断言**，不做逐 scene / 逐块断言。
    逐块/逐页的精确校验交给我们的 A7（在 Python 里逐 scene 抽帧比对，
    不受跨文档选择器限制）。
    """
    assertions = [
        # 整片活性：任何 2.5 秒静止窗都算失败。
        # **不要**加 withinSelector（教训 2），**不要**用 #bNN（教训 3）。
        {"kind": "keepsMoving", "maxStaticSec": 2.5},
    ]
    return {"version": 1, "duration": round(float(duration), 3),
            "assertions": assertions}


def write(out_dir, page_scenes, duration, static_ok=False):
    """写 `<工程根>/index.motion.json`，返回路径与统计。

    文件名用 `index.motion.json`：`findMotionSpec` 在有多个 html 时优先取
    与 html 同名的 sidecar（`index.html` ↔ `index.motion.json`），
    只留一个 sidecar 时直接取它。这里两者都满足。
    """
    spec = build(page_scenes, duration, static_ok)
    p = os.path.join(out_dir, "index.motion.json")
    json.dump(spec, open(p, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    kinds = {}
    for a in spec["assertions"]:
        kinds[a["kind"]] = kinds.get(a["kind"], 0) + 1
    return p, {"total": len(spec["assertions"]), "kinds": kinds}


def scenes_from_project(project_dir):
    """从已合成的工程扫出 scene 名 / 文字块 / 扫光条，供 build() 用。"""
    import re
    comp = os.path.join(project_dir, "compositions")
    out = []
    if not os.path.isdir(comp):
        return out
    for f in sorted(os.listdir(comp)):
        if not f.startswith("scene-") or not f.endswith(".html"):
            continue
        name = f[:-len(".html")]
        html = open(os.path.join(comp, f), encoding="utf-8").read()
        blocks = sorted(set(re.findall(r'<div[^>]*class="[^"]*\btb\b[^"]*"[^>]*id="([^"]+)"',
                                       html)))
        if not blocks:
            blocks = sorted(set(re.findall(r'id="(b\d+)"', html)))
        shim = sorted(set(re.findall(r'id="(b\d+_shim)"', html)))
        out.append({"name": name, "blocks": blocks, "shim": shim})
    return out


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) < 2:
        print(__doc__)
        raise SystemExit(2)
    d = os.path.abspath(sys.argv[1])
    scenes = scenes_from_project(d)
    p, stat = write(d, scenes, 5.0 * max(1, len(scenes)))
    print("写出 %s" % p)
    print("断言 %d 条：%s" % (stat["total"], stat["kinds"]))
    for sc in scenes:
        print("  %s  blocks=%d shim=%d" % (sc["name"], len(sc["blocks"]), len(sc["shim"])))
