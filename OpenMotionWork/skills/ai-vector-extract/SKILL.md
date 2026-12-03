---
name: ai-vector-extract
description: 从 Illustrator 文件（.ai）提取真实字体实例、字号、字距、逐块坐标与图形素材，产出可 1:1 重建的规格包。核心规则是"可变字体实例只能从 Illustrator 取，PDF 段读不到"。
whenToUse: 拿到设计师给的 .ai 或 AI 导出的 PDF 画板、要按原稿重建版式或动态、或需要知道"每块文字到底用哪个字体实例（XLight / Medium / Condensed）"时。典型触发：「按这个 PDF 做动效」「复刻这个版式」「字重不对」「字体有问题」。
---

# 从 Illustrator 提取真值

## 铁律（三条，违反会返工）

**1. 字体实例必须经 Illustrator，纯 Python 读 `.ai` 读不到。**

`.ai` = PDF 兼容段 + Illustrator 私有段。能纯 Python 读到的：

| 能读到 | 读不到 |
|---|---|
| 文字内容、墨迹框坐标、字号、颜色 | **哪块文字对应哪个可变字体实例** |
| 矢量路径、图片（含 smask）、画板尺寸 | |
| 文档用到的实例清单（PS 段 `%%DocumentFonts` 明文） | |

证据：PDF 段 4 个 Futura 子集的 `OS/2.usWeightClass` 全是 `500`、`usWidthClass` 全是 `5 (Normal)`——AI 导出时嵌的是**未实例化的可变字体**；`/BaseFont` 只写基础名 `FuturaNowVar-Roman`，实例名被丢弃。PS 段有实例清单但无位置。这层映射只在 AI 的内存对象里。

**2. 绝不用墨迹宽度反推字重。** 实测过：`Text Cn XLight` 与 `Headline Cn Medium` 的宽度比差异不足以区分（会错 25% 以上），反推只会得到看似合理的错值。

**3. 坐标用 PDF 的墨迹框，字体/字距用 AI 的 TSV。** AI 的 `geometricBounds.top` 是**文本框顶**（含行间空隙），直接当字形顶会整体下移 100+px；它的 `left/right` 才是字形边界（与 PDF bbox 逐像素吻合）。

## 一条命令

```powershell
<skill>/scripts/prep-ai.ps1 <文件.ai> <任务目录> [-FontsDir <字体目录>] [-Width 1080] [-Height 1440]
```

- Illustrator 没运行 → **自动拉起**；已开 → 复用；新开的文档处理完关闭且不保存。
- 约 60–90 秒（含冷启动 AI / 打开 20MB+ 文档）。
- 以 `PREP_OK` + 退出码 0 判定成功。

## 产出

```
<任务目录>/
├─ 01-ref/<文件>.ai
├─ 02-assets/
│  ├─ images/pN_imgM.png       位图（smask 已合成，不会出黑板）
│  ├─ svg/pN-art.svg           每页矢量（网格/选框/锚点/logo 曲线）
│  └─ fonts-web/*              按实际用字子集化的字体
└─ 03-work/spec/
   ├─ text-dump.tsv            AI 真值
   ├─ pages.spec.json          合并规格（每块带 confidence + matchReason）
   └─ report.md                人读报告
```

## fontStyle → CSS（拿到 `pages.spec.json` 后照这张表落）

| fontStyle | CSS |
|---|---|
| `Headline Cn Medium` | `font-variation-settings: "wght" 500, "wdth" 75, "opsz" 24` |
| `Headline Cn XLight` | `"wght" 200, "wdth" 75, "opsz" 24` |
| `Text Cn Medium` | `"wght" 500, "wdth" 75, "opsz" 12` |
| `Text Cn XLight` | `"wght" 200, "wdth" 75, "opsz" 12` |
| `Thin`/`Light`/`Normal`/`Medium`/`ExtraLight` | 对应 MiSans 字重族 |
| `SemiBold`（思源宋体） | `font-weight: 600` |

- `letter-spacing` = `tracking / 1000 × font-size`（`-100` → −0.1em，`300` → +0.3em，`1460` → +1.46em）。
- `Futura Now Var` 轴范围：`wght 100–1000`、`wdth **75**–100`、`opsz 12–24`。**`wdth` 最小只到 75**——若算出 62/50，一定错了。
- 同一文字块若混排（如「璞·Gallery」= Futura + MiSans + AdobeSong），用字体栈而非单一家族。

## 已踩过的坑（照抄修法）

| 现象 | 根因 | 修法 |
|---|---|---|
| 字体文件报 `bad sfntVersion` | CID/CFF 字体 | 走 `extract_font` 原始字节，别用 fontTools 直读 |
| 图片是一块黑板 | 透明度在 `smask`，`extract_image` 不合成 | 取 `smask` 作 alpha 通道合成 |
| `.ttc` 报 `TTLibFileIsCollectionError` | 字体集合需指定子字体 | 单体字体优先；`--font-number=0` |
| `SemiBold` 匹配成 `Bold` | 全名子串匹配命中第一个 | 样式关键字精确优先 |
| 字号对但字重错 | 用了可变字体默认实例 | 必须用 `font-variation-settings` 显式给三轴 |
| 排版换行错乱 | `white-space: pre-line` 会按容器宽度折行 | 用 `pre` |
| 多行文本只显示第一行 | `line-height` 算成「总高÷字号」 | 应为「总高÷(字号×行数)」 |
| `clip-path` 不生效 | 同一元素同时有 `overflow:hidden` | 裁切与揭示拆成两层 |

## 纪律

- **不静默使用低置信结果**：`prep-ai.ps1` 结尾会打印 `low` 数量；`PREP_OK` 只代表流程走完。`low > 0` 时先读 `report.md`。
- **画板外文字剔除阈值 20%**：可见面积低于此判为邻页溢出（AI 里文字常跨画板排布），记入 `droppedOffCanvas`。
- **竖排（`dir=(0,1)`）按列合并**，不要逐字当独立元素。
- 字体缺失时脚本会回退系统字体目录；仍缺就写进 `report.md` 的「缺失字体」，不要用替代字体蒙混。
- 产出的是**素材与真值**，不是场景。每页怎么动是设计决策，由后续步骤决定。

## 与本机其它 Skill 的边界

- 本 skill 只管「取出真值」；生成 HTML/CSS/JS 场景、渲染、导出属于 OpenMotion 工作流。
- 若只是要 PDF 里的矢量/字体/图片（不需要实例映射），`tasks\_reference\pdf-poster\pdf2assets.py` 更轻。
