# 手账拼贴 & 长画卷动效 · 实战复盘与管线升级清单

> 来源项目：`20261202-1705-sanya-resort-guide`（金茂·雲鹭满湾《雲鹭公园志 / 北纬18°度假指南》，`1440×1920 @30fps`，`28.00s`，`v1 → v10` 全周期复盘）。
> 本文提炼本次 10 轮迭代中**真正消耗时间的问题、根因、永久解法与对应公共工具**，避免在同类拼贴/绘本/长图导览项目重复踩坑。

---

## 一、7 大实战问题复盘

| # | 踩坑现象（本次实发） | 根因 | 永久规矩 / 解法 |
|---|---|---|---|
| **1** | **复合插画靠视觉/AI 拆分不完美，返工重拆（v1→v4）** | 5 号 11 层花丛、8 号蓝椰树、结尾 M 徽标组存在高度叠压与半透明柔边，纯视觉割图容易带背景色边或误切叶子 | **复杂前后景插画优先向设计师索取分层 `.psd` + 导出的图层 PNG**（用 `tools\psd_layers.py` 对位）；**无 PSD 时（如 `.ai` 内已被拍扁的合层位图），先切片并记录 `target_box`，用 `tools\layer_decomp.py` 走 Seedream Layer Decomposition 自动拆层并复核 `z_index` 遮挡**，严禁靠 OpenCV/视觉强行盲抠 |
| **2** | **开场《雲鹭公园志》扫光蒙版出现方块感 & 字体错位（v2→v8）** | 先用纯方块做扫光遮罩显假；随后改用 PDF 栅格裁切的 `cover_title_mask.png` 盖在浏览器 DOM Webfont 文本上，两套字形基线与轮廓差 `15–40px` 导致高光下偏 | **严禁跨源用 PDF 栅格图作为 DOM Webfont 的 `mask-image`**。对 DOM 文本扫光必须用**同源纯 CSS `background-clip: text` 叠层**（`.cover-shimmer-glyph` 复用完全相同的 `@font-face` 与排版坐标，在目标文字入场落定后触发） |
| **3** | **3D 翻书早期硬生生 + 拼接跳变（v1→v5）** | Canvas2D 折角多边形与底层 DOM 切页未精准像素对齐，且实时翻书几何在 3D 折叠边界露出白缝/撕裂 | **封底直拍定格 + 解析 WebGL 圆柱卷曲 Shader**：先用 Chromium 在封面静止帧抓取 `cover_page_flat.png`，再在转场起点用 WebGL Fragment Shader 接管全画布平滑卷曲，实现零跳变物理翻页 |
| **4** | **走线穿模压住拼贴 & 贴纸突兀冒出（v2→v5）** | 虚线图层 `z-index` 未全局置底；站内贴纸按绝对时间盲弹，而非随虚线头部位置同步触发；段间硬停顿破坏呼吸感 | ① `#route-svg` **强制 `z-index` 低于全部前景贴纸/气泡/插画**；② 用 SVG `maskPath.getTotalLength()` / `getPointAtLength()` 实时同步白点头部并驱动站内贴纸入场；③ 使用连续非零呼吸缓动 `easeBreath(u)` 替代死板匀速或长停顿 |
| **5** | **音效 49 处密集吵闹 & 不贴合纸质感（v5→v8）** | 一开始为每段走线 `paper_whoosh`、每个序号标 `marimba_pop`、每个气泡与贴纸全部堆叠音效，且旧 `sticker_pop` 听感偏电子塑料 | **先克制后补充**：用真实纸质 foley（`paper_collage_pop` / `paper_tag_snap`，并裁掉前导静音），**走线滑行保持静音交由 BGM 推进**，仅在翻书、贴纸落纸、气泡弹出、特色道具（网球/花丛）与收尾徽标设 `18–26` 个干净听觉锚点 |
| **6** | **用户增量换图漏掉统一描边风格（v9→v10）** | 用户补充新抠图 `资源 1001.png` 时未自动检测并补齐其余卡片共有的 `#7da6c1` 蓝色手账撕纸边 | 换图前先抽查同类素材外观特征（色调、描边像素宽）；用 `tools\collage_border.py` 自动按 `#7da6c1`、`14.5px` 抗锯齿外扩描边并保持原中心 `pt` 坐标 |
| **7** | **重复手工清理 `.hyperframes`、查 `data-hidden`、写单行验证命令与 中文路径 `cv2.imread` 失效** | `snapshot`/`render` 会落盘 `.hyperframes\`；Windows 下 `cv2.imread` 不支持中文路径静默返回 `None`；`verify_mp4.py` 原先写死多页 PPT 参数 | 已将防呆检查直接焊入公共脚本（见第二节），彻底省去手工前置后置脚本 |
| **8** | **多 worker 渲染下只抽 3 帧防抖漏检单 worker 亚像素差异** | HyperFrames 默认启用 `6` 个并行 Chrome worker，第 `N` 帧由第 `N % 6` 号 worker 渲染；若只抽 `f795..f797`（3 帧）会漏掉每 6 帧循环出现一次的个别 worker 字形边沿差（如本次 `v10` 上 `f798 / f804` 处 `#st8-badge` 165px 差异） | **`verify_mp4.py` 已把邻帧防抖窗扩大至连续 `7` 帧（覆盖完整 `6-worker` 周期）**，杜绝 3 帧窗口采样盲区 |

---

## 二、本次已落地的管线代码升级（`tasks\_reference\`）

| 文件 | 升级内容 |
|---|---|
| `tasks\_reference\tools\pack_zip.py` | 新增 **Section 3b 导出前 HTML 安全门禁**：检测到 `.html` 含 `data-hidden` 属性直接**报错阻断打包**（`return 1`）；检测到 `will-change` / `force3D: true` / `antialiased` 字体抖动 hints 自动输出 `WARN` 提醒（固化 `AGENTS.md §6.1`）。 |
| `tasks\_reference\tools\ai-extract\lib\verify_mp4.py` | 新增 **音频流检视**（`audioCodec / sampleRate / channels / bitrate`）及 **`--still-at <秒>` 自定义静止窗校验**（支持单场景长画卷如 `--scenes 1 --scene-dur 28.0 --still-at 26.5`，同时 100% 兼容原有 `--scenes 8 --scene-dur 6.0` 多页 PPT 模式）。 |
| `tasks\_reference\tools\psd_layers.py` | **新增通用工具**：纯 Python `struct` 检视 PSD 画布与各层精确 `bbox`（无需外部 `psd-tools`）；支持 `align` 子命令对设计师导出的图层 PNG 文件夹做 `0.5x→1.0x` 全局精对位并输出 `layers_manifest.json`。 |
| `tasks\_reference\tools\layer_decomp.py` | **新增通用工具**：固化 Atlas Cloud `bytedance/seedream-v5.0-pro/layer-decomposition` 拆层管线（Full Example 参数模板 + `127.0.0.1:7897` 代理下载 + `resume` 断点恢复 + `compose` 自动原位拼合、`meanDiff` 核验与 `preview.html`，配套文档 `layer_decomp.md`）。 |
| `tasks\_reference\tools\collage_border.py` | **新增通用工具**：使用 `PIL.Image` 读写（避开 Windows 中文路径 `cv2.imread` 坑）+ `cv2.distanceTransform` 生成平滑抗锯齿撕纸/拼贴外描边（默认 `#7da6c1`），自动计算保持原中心不变的新 `pt` 坐标。 |

---

## 三、待后续验证的进一步提效项

1. **原工程热更新免换 `projectId`**：按 `AGENTS.md §8.1` 设想，后续新长片可将时间轴 JS 与样式外置到 `assets/motion.js` / `assets/style.css`，验证 OpenMotion 对 scene 外部脚本加载稳定后，小改可直接 `openmotion_edit_project` 传单个小文件，避免每次重打 ZIP 生成新 `projectId`。
2. **模板库直调 3D 翻书**：后续如有标准绘本/翻书需求，开场前先用 `openmotion_list_templates` 检索是否有原生可复用 3D 翻书模板再决定自研 Shader 与否。
