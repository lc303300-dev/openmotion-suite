# OpenMotion / HyperFrames → After Effects 生产管线（Agent 主导版）

本管线将 **确定性解析/构建底座（`hf2ae`）** 与 **Agent 主观能动性（结构预审、语义改写、视觉验收闭环）** 结合，把 HTML/CSS/GSAP 视频工程高质量转换为结构清晰、模块分合、可二次编辑的 `.aep` 工程。

> 核心原则：**数学算坐标、曲线拟合、批量写关键帧交给脚本；语义升维（扫光/遮罩原生化）、预合成拆组、分轨音频规划、视觉兜底验收由 Agent 主导。**

---

## 一、管线总览（6 步标准作业流）

```
Stage 0  环境检查与永久目录就位     node hf2ae.mjs doctor <project>
   │
Stage 1  Chrome 采样导出            node hf2ae.mjs export <project> --out <permDir> --fps 30
   │
Stage 2  Agent 预审（关键！）        node hf2ae.mjs audit --out <permDir>
   │      ├─ 有 115MP/超大 SVG seq? → 查 <mask>/<filter>（单路径 mask 已支持直出 Trim+Dash）
   │      ├─ 有文字 seq / bake?       → background-clip:text 已直出 ShimmerText+Sweep；其余评估原生化
   │      ├─ 单合成图层 > 25 层?      → 生成 sections.json（--sections）拆为模块化预合成
   │      ├─ 音频是混音单轨?          → 读前置 audio_cues.json/干声 生成 audio-map.json（--audio-map）
   │      └─ 有 CJK 子集字体?         → 核对系统安装情况，告知用户 AE 改新字需完整 TTF/OTF
   ▼     （若调整了 sections / audio-map，重跑带参数的 export 并再过一遍 audit）
Stage 3  AE 构建 `.aep`             node hf2ae.mjs build --out <permDir>
   │      └─ 必读 ae_build_log.txt：确认 0 FAILED、mattes 数量正常、阴影回退无异常
   ▼
Stage 4  aerender 实拍 + 帧对比     node hf2ae.mjs verify <project> --out <permDir> --frames 8
   │      └─ 必看 verify/compare.png + 关键动画瞬时抽帧（扫光中段、擦除遮罩中段、结尾静止窗）
   ▼
Stage 5  交付 `.aep` + 边界说明     交付 <permDir>（含 assets/ + project.aep）与实拍验收结论
```

---

## 二、目录与环境硬纪律

1. **禁止将 `--out` 放到 `data\_scratch\`**：`.aep` 强依赖外部 `assets/` 路径；临时区若被清理，AE 会在缺失素材帧开始输出全屏纯黑（已实测踩坑）。固定放在任务永久交付区，例如 `tasks\<taskId>\04-deliver\after-effects\`。
2. **After Effects 预设要求**：AE 需开启 *首选项 → 脚本和表达式 → 允许脚本写入文件和访问网络*。
3. **字体提醒**：Windows AE 只认**为所有用户安装**的 `.ttf / .otf`，不认 `.woff2`；OpenMotion 工程里的字库多为字符子集化，在 AE 中仅修改位置/时间或原有汉字可直接用系统回退，若需**增改全新汉字**，本机须安装完整版字体。

---

## 三、Agent 主动结构设计规范（Stage 2 必查）

### 1. 模块化预合成拆分（`--sections <sections.json>`）

当 `audit` 发现根合成图层超过 `25` 层（如长卷、多页 PPT、多站点海报），Agent 应按语义模块编写 `sections.json` 传给 `export`：

```json
[
  {
    "id": "00_Cover",
    "label": "00_Cover (开场封面)",
    "fromComp": "scene-01",
    "targetComp": "main",
    "pattern": "/div#cover-wrapper:0",
    "attachParent": null,
    "ignoreClips": ["div#stage-scale:0"],
    "collapse": false,
    "inF": 0,
    "outF": 108,
    "z": [2],
    "n": 100
  },
  {
    "id": "03_Station_01",
    "label": "03_Station_01 (站点1)",
    "fromComp": "scene-01",
    "targetComp": "scene-01",
    "pattern": "/div#st1-",
    "attachParent": "node:scene-01/div:0/div#stage-scale:0/div#scroll-viewport:0/div#camera-rig:0/div#scroll-world:0",
    "ignoreClips": ["div#stage-scale:0", "div#scroll-viewport:0"],
    "collapse": true,
    "z": [1, 10, 12],
    "n": 11
  }
]
```

**4 条必须遵守的拆分铁律**：
- **Z 轴全局遮罩/路径留底层**：跨板块的路线 SVG（`route-svg`）或公共背景图保留在 `scene-01` 底层，各站点预合成的 `z` 设在其之上，避免跨预合成改变压盖关系。
- **相机跟随层开 `collapse: true`**：被长卷滚动 Null（`attachParent`）带动的预合成必须设 `"collapse": true`（连续栅格化），否则超出 `1440×1920` 画框的下游坐标会被预合成边界裁掉。
- **正则覆全**：注意同一模块下可能同时存在 `div#intro-*` 和 `img#intro-*`（如斜杠/贴图），写 `"/(div#intro-|img#intro-)"` 避免漏层。
- **保留内部擦除遮罩**：`export.mjs` 会自动按 `!matchedClipKeys.has(it.clip)` 精确清理外层裁切并保留子合成内部遮罩（如 `intro-mland-wm`、`cover-mland`）；拆分后务必检查 `audit` 或 `ae_build_log.txt` 中的 `mattes` 计数非零。

### 2. 音乐与独立音效分离（`--audio-map <audio_map.json>`）

OpenMotion 渲染工程常把音频提前混为一轨（`mix_*.m4a`）。导出 AE 前，Agent 应检查前置任务目录（如 `02-assets/audio/sfx_clean/` 与 `03-work/audio_cues.json`），生成 `audio_map.json` 传给 `export`：

```json
{
  "replaceOriginalAudio": true,
  "tracks": [
    {
      "id": "bgm-main",
      "label": "BGM_29.8s (已淡出干声)",
      "src": "F:/.../bgm_29_8s.wav",
      "cid": "main",
      "start": 0,
      "dur": 29.8,
      "mediaStart": 0,
      "vol": 1.0,
      "precomp": null,
      "comment": "主配乐",
      "enabled": true
    },
    {
      "id": "bgm-full",
      "label": "BGM_完整原曲_152s (静音备选)",
      "src": "F:/.../full_bgm.mp3",
      "cid": "main",
      "start": 0,
      "dur": 29.8,
      "mediaStart": 0,
      "vol": 0.42,
      "precomp": null,
      "comment": "完整未裁剪原曲备份",
      "enabled": false
    },
    {
      "id": "sfx-01",
      "label": "01_paper_tag_snap (0.26s)",
      "src": "F:/.../paper_tag_snap.wav",
      "cid": "main",
      "start": 0.26,
      "dur": 0.42,
      "mediaStart": 0,
      "vol": 0.65,
      "precomp": "SFX (25段独立音效)",
      "comment": "封面主标题弹贴",
      "enabled": true
    }
  ]
}
```

效果：主合成音轨保持纯净可控；全部独立拟音碎片以精确 `startTime`、dB 电平与中文备注统一收拢在一个 `SFX` 预合成中。

---

## 四、已内建到工具底座的能力（无需重复造轮子）

| 模块 | 已固化能力 | 文件 |
|---|---|---|
| 原生文字扫光 | `background-clip:text` + `linear-gradient` → 实时可编辑文本 + 倾斜羽化渐变条（`ALPHA` 遮罩，2 关键帧） | [sampler.js](scripts/lib/sampler.js)、[export.mjs](scripts/lib/export.mjs)、[build.jsx](scripts/ae/build.jsx) |
| SVG 遮罩路线 | 单路径 `<mask>`（`stroke-dashoffset`）+ 虚线 → 原生 `Trim Paths` + 虚线描边；光栅兜底封顶 `4096px` | [sampler.js](scripts/lib/sampler.js)、[export.mjs](scripts/lib/export.mjs) |
| 中文字体识别与回退 | `fontkit` 检测中文字形覆盖，缺失时按衬线/无衬线走思源/微软雅黑/宋体回退（不再误用 `Arial Narrow`） | [fonts.mjs](scripts/lib/fonts.mjs)、[build.jsx](scripts/ae/build.jsx) |
| AE 25 中文版适配 | 隔离 `useGlobalAngle` 隐藏属性异常并回退 `ADBE Drop Shadow`；`aerender` 自动切换 `"H.264 - 匹配渲染设置 - 15 Mbps"` 等模板并传绝对路径 | [build.jsx](scripts/ae/build.jsx)、[verify.mjs](scripts/lib/verify.mjs)、[ae.mjs](scripts/lib/ae.mjs) |
| 预审与验证 | `audit` 自动巡检路径/层级/序列/音频/字体；`verify` 输出 8 点 SSIM/RGB PSNR 与并排 `compare.png` | [audit.mjs](scripts/lib/audit.mjs)、[verify.mjs](scripts/lib/verify.mjs) |

---

## 五、边界与人工接入时机（必须向用户如实说明）

1. **不可 100% 原生化的元素**：CSS 3D 透视会压平为 2D 投影；WebGL/Canvas 特效（如 3D 翻书 Shader）作为透明 PNG 序列进 AE；GSAP 高频抖动默认展开为密集关键帧。
2. **`aerender` 异常后 AE 进程锁**：若历史运行中 `aerender` 曾因错误码退出，Windows 下 `AfterFX.exe -r` 可能静默挂起；此时请用户在桌面手动打开一次 AE 2025 清除弹窗，即可恢复全自动或直接通过 `文件 → 脚本 → 运行脚本文件` 执行 `<out>/run_build.jsx`。
