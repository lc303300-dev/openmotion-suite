# -*- coding: utf-8 -*-
"""patch-hf2ae.py — 给 hyperframes-to-after-effects 的 build.jsx 打兼容补丁（幂等）。

为什么要打：AE 25.6（2025）把图层样式的 `useGlobalAngle` 属性藏起来了，
原脚本 `P("useGlobalAngle").setValue(0)` 直接抛错，整层构建被打断，
结果 .aep 只有 100 多 KB、合成里只有 1 个空层。

补丁把 shadowStyle 的设置段整体 try/catch：失败只跳过阴影样式，不再中断图层。

用法：
    python patch-hf2ae.py <hf2ae 根目录>
退出码 0 = 已就绪（打过或本次打上），1 = 找不到目标文件。
"""
import sys
import os

MARK = "AE 25.x hides useGlobalAngle"

OLD = '''    function shadowStyle(layer, key, tr) {
      var P = addStyle(layer, key);
      try { P("mode2").setValue(1); } catch (eM) { log("  layer style blend mode: " + eM.toString()); } // Normal, like CSS
      P("useGlobalAngle").setValue(0);
      apply(P("color"), tr, function (v) { return [v[4], v[5], v[6], 1]; });
      apply(P("opacity"), tr, function (v) { return v[7] * 100; });
      apply(P("localLightingAngle"), tr, function (v) { return (Math.atan2(v[1], -v[0]) * 180) / Math.PI; });
      apply(P("distance"), tr, function (v) { return Math.sqrt(v[0] * v[0] + v[1] * v[1]); });
      apply(P("blur"), tr, function (v) { return v[2] + Math.max(0, v[3]); });
      apply(P("chokeMatte"), tr, function (v) { var s = v[2] + Math.max(0, v[3]); return s > 0 ? (Math.max(0, v[3]) / s) * 100 : 0; });
    }'''

NEW = '''    function shadowStyle(layer, key, tr) {
      var P = addStyle(layer, key);
      try { P("mode2").setValue(1); } catch (eM) { log("  layer style blend mode: " + eM.toString()); } // Normal, like CSS
      // AE 25.x hides useGlobalAngle until the style is expanded; never let it abort the layer build.
      try {
        P("useGlobalAngle").setValue(0);
        apply(P("color"), tr, function (v) { return [v[4], v[5], v[6], 1]; });
        apply(P("opacity"), tr, function (v) { return v[7] * 100; });
        apply(P("localLightingAngle"), tr, function (v) { return (Math.atan2(v[1], -v[0]) * 180) / Math.PI; });
        apply(P("distance"), tr, function (v) { return Math.sqrt(v[0] * v[0] + v[1] * v[1]); });
        apply(P("blur"), tr, function (v) { return v[2] + Math.max(0, v[3]); });
        apply(P("chokeMatte"), tr, function (v) { var s = v[2] + Math.max(0, v[3]); return s > 0 ? (Math.max(0, v[3]) / s) * 100 : 0; });
      } catch (eS) { log("  shadow style skipped: " + eS.toString()); }
    }'''


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 1
    root = argv[1]
    target = os.path.join(root, "scripts", "ae", "build.jsx")
    if not os.path.exists(target):
        print(f"找不到 {target}；先克隆 hyperframes-to-after-effects 仓库")
        return 1
    with open(target, encoding="utf-8") as fh:
        s = fh.read()
    if MARK in s:
        print("build.jsx 已打补丁，跳过")
        return 0
    if OLD not in s:
        print("build.jsx 结构与预期不符（上游可能改过）；请人工核对 shadowStyle 函数")
        return 1
    with open(target, "w", encoding="utf-8") as fh:
        fh.write(s.replace(OLD, NEW))
    print("补丁已应用：shadowStyle 不再中断图层构建")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main(sys.argv))
