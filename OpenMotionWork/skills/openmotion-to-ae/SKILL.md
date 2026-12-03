---
name: openmotion-to-ae
description: 把 OpenMotion（HyperFrames）工程转成可编辑的 Adobe After Effects 工程（.aep），保留真实图层、Null 父级、遮罩和贝塞尔关键帧，而不是渲染成视频。固定支持 AE 2025。
whenToUse: 用户要把 OpenMotion/HyperFrames 工程交给美术在 AE 里接手、想在 AE 时间轴上手动调曲线、或问「能不能导进 AE / 能不能打包成可编辑工程」时。
---

# OpenMotion → After Effects

OpenMotion 0.2.1 的渲染引擎就是 HyperFrames（HTML + GSAP），所以这不是换框架，是**同一份源码换一个编辑器**。

用的转换器是 [`korbanovalex/hyperframes-to-after-effects`](https://github.com/korbanovalex/hyperframes-to-after-effects)（MIT）。
它用无头 Chrome 逐帧采样每个元素的外观，再用 ExtendScript 在 AE 里重建图层，最后拿 aerender 渲染出来逐帧比对。

## 先说清楚：什么能转，什么会降级

| 影片里的东西 | AE 里变成 | 可编辑性 |
|---|---|---|
| 一个 GSAP tween | **2 个贝塞尔关键帧** + 真实时间缓动 | ✅ 能拖手柄调曲线 |
| `elastic`/`bounce` | 2 关键帧 + 表达式（Amplitude/Period 滑杆） | ✅ |
| 包裹层带动子元素 | **Null 父级**，关键帧只在父级 | ✅ |
| `transform-origin` | 锚点 | ✅ |
| 图片 / 视频 | footage 层 | ✅ |
| 子合成 | precomp | ✅ |
| HTML `<div>` 盒子 | shape 层 | ✅ |
| 内联 `<svg>`（纯 path/rect/circle） | shape 层 | ✅ |
| **SVG `<svg><text>`** | **整块拍平成 PNG 序列** | ❌ 不能改字、不能调逐字节奏 |
| `box-shadow` / `drop-shadow` | Layer Styles（AE 25.6 上会跳过，见下） | ⚠️ 需手补 |

**唯一的大坑**：如果画面里的文字是写在 SVG 里的（为了精确 baseline 排字，很常见），整块 SVG 会被当成一张图。要文字进 AE 还能改，源工程里的文字必须是 **HTML `<span>` 绝对定位**，不是 `<text>`。

## 前置

- **AE 2025**（固定支持；2023 在本机是空壳目录，不要试）
- AE → 首选项 → 脚本和表达式 → **允许脚本写入文件和访问网络**
- Node 18+、ffmpeg、git
- 工程能被 HyperFrames 正常渲染（Studio 里预览正常）

## 跑

```powershell
# 若已在 OpenMotionWork 目录下，优先参照 tasks\_reference\hf2ae\PIPELINE.md 执行完整 6 步（含 audit 预审与模块拆组）；
# 或直接一键跑：
Copy-Item "$env:USERPROFILE\.dsh\skills\openmotion-to-ae\scripts\run.ps1" <工作目录>
.\run.ps1 -Project "tasks\<taskId>\03-work\build" -Out "tasks\<taskId>\04-deliver\after-effects"
```

脚本会：克隆转换器（首次）→ **打 AE 2025 兼容补丁** → doctor → 采样 → 关掉 AE → 构建 `.aep`。
采样约 60s，可 `-ReuseExport` 复用。

手动跑等价于：

```powershell
python "$env:USERPROFILE\.dsh\skills\openmotion-to-ae\scripts\patch-hf2ae.py" <hf2ae根目录>
node <hf2ae根目录>\scripts\hf2ae.mjs export <工程目录> --out <输出> --fps 30
node <hf2ae根目录>\scripts\hf2ae.mjs build  --out <输出> --aep <输出>\openmotion.aep
```

## 怎么判断这次成功还是断了

**别只看 exit code。** 看 `ae_build_log.txt` 末尾那一行和 `.aep` 体积：

| | 成功 | 中断 |
|---|---|---|
| 日志 | `scene-a: 15 elements, 5 mattes, 3 nulls, 12 parented` → `DONE` | `main: 1 elements, 0 nulls` 后就 `FAILED` |
| `.aep` 体积 | 400KB 以上 | 100–130KB |
| 表现 | 合成里有实图层 | 打开是空壳 |

## 已知坑（都是实测踩过的）

1. **AE 里开着别的工程 → build 直接失败**：`After Effects has a project open with items in it`。
   跑之前必须关掉 AE；`run.ps1` 会自动 `Stop-Process AfterFX`（**会丢未保存改动**，提前跟用户说）。
2. **AE 25.6 隐藏了图层样式的 `useGlobalAngle`** → 原脚本在这里抛错，**整层构建被打断**，产物只有 129KB 空壳。
   必须打 `patch-hf2ae.py`。打完阴影样式会被跳过（日志 `shadow style skipped`），但图层和关键帧完整。
3. **`--ae "2023"` 会报 `After Effects not found`**：本机 2023 是个空目录。**不要传 `--ae`**，让它用 2025。
4. **项目面板里一大堆空文件夹**：转换器按 DOM 路径建层级（`scene-a/div:0/div#stage:0/...`），不影响编辑。
   双击 **`scene-a`** 合成进时间线就行；`main` 只是外壳挂载。
5. **aerender 的合成名是 `scene-a`，不是 `main`**，`-comp "main"` 会报 `No comp was found`。
6. **采样 180 帧很慢**（每层都要算），别用前台等，走后台任务；已有采样就 `-ReuseExport`。
7. **转换后再回源工程改文案不会同步**，两边就此分叉。

## 什么时候不该转

- **用户只是自己调曲线**：直接在 GSAP 改 easing（`power2.out` → `expo.out`、改 stagger/时长）几十秒一轮，比转 AE 快得多。
- **文字是节奏主体、且源工程用的是 SVG `<text>`**：先改源码把文字搬到 HTML，否则转过去文字是死图。
- **要的是成片**：那直接 `openmotion_export_request` 出 MP4，不需要 AE。
