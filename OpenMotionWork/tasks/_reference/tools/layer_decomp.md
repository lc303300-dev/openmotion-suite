# Seedream Layer Decomposition 标准化工作流（`.ai` 合层元素 & 无源文件位图拆层）

> 对应工具：[layer_decomp.py](layer_decomp.py)
> 接口：`Atlas Cloud` `bytedance/seedream-v5.0-pro/layer-decomposition`（及同系列 `v5.5`）
> 网络：海外 API 与对象存储下载默认走本地代理 `http://127.0.0.1:7897`（已在 `AGENTS.md §0` 固化）。

---

## 一、适用边界（先判别，不乱用）

| 素材形态 | 推荐做法 |
| --- | --- |
| 设计师已提供分层 `.psd` + 图层 PNG | 优先用 `tasks\_reference\tools\psd_layers.py`（零生成误差） |
| `.ai` / `.pdf` 中可剥离的活文字、矢量路径、虚线、OCG 底图 | 优先走 `ai-extract` / `pdf2assets.py` 原生提取（1:1 像素精准、文字可编辑） |
| **`.ai` / `.pdf` 中被拍扁的嵌入式合层位图 / 复杂前后景插画** | **先切片导出并记录原画板 `target_box`，再用本工具拆层** |
| 无源分层文件的纯位图、3D 渲染插画、AI 生图 | 直接用本工具拆出透明 RGBA 图层 + 坐标做动效 |

> **禁止**：不要把含大量精细小文字、Logo 排版或需要逐字编辑的整张海报直接送 AI 拆层（文字会被重绘变形）。`.ai` 混合场景务必先用 OCG / chunk 隐藏上方文字与矢量线，只导出纯净合层插画区域。

---

## 二、标准 4 步工作流

### Step 1：准备输入切片与原画板位置（`.ai` 混合场景）
1. 从 `.ai` / `.pdf` 单独渲染出未分层的插画区域 PNG，并把它在目标画板上的 `(x, y, w, h)` 记录下来（即 `--target-box x,y,w,h`）。
2. **尺寸下限**：Atlas Cloud 要求输入图宽和高均在 `[512, 6000]` 像素之间、宽高比 `[1/16, 16]`、体积 `<= 30MB`。
   - 局部切片若某一边小于 `512px`，请提高导出倍率，或加上 `--auto-upscale` 自动等比放大至最小边 `512px`。

### Step 2：调用工具执行拆层（自带代理与参数固化）
```bash
python tasks\_reference\tools\layer_decomp.py decompose <image_path> <out_dir> \
  --target-box <x,y,w,h> \
  --auto-upscale
```
- **透明背景插画**（如孤立植物/贴纸合层图，不需要还原不透明白底）：可追加 `--skip-base`（拼接核验时不叠 `layer_00`）。
- **指定模型或局部框**：默认使用 `bytedance/seedream-v5.0-pro/layer-decomposition`（最多 16 个前景层）；元素极碎时可 `--model bytedance/seedream-v5.5/layer-decomposition`（最多 99 层），或用 `--prompt "Extract ... <bbox>x1 y1 x2 y2</bbox>"` 定向拆解。
- **断点恢复（禁止重复提交付费）**：若网络超时中断，拿终端打印的 `prediction_id` 执行：
  ```bash
  python tasks\_reference\tools\layer_decomp.py resume <prediction_id> <out_dir> --orig-image <image_path> --target-box <x,y,w,h>
  ```

### Step 3：目视验收 `reconstructed.png` 与 `preview.html`
工具运行结束后会在 `<out_dir>` 产出：
- `layers/layer_00.png`（底图）+ `layers/layer_01..NN.png`（透明 RGBA 前景图层）
- `manifest.json`（含 `z_index`、像素/归一化 `bounding_box`、`css_pct`、`target_rect`、`meanDiff`）
- `reconstructed.png` & `reconstructed_fg_only.png`（自动按 `bounding_box` 原位叠合图）
- `preview.html`（可勾选显隐每一层的交互预览页）

**必检两项**：
1. 打开 `reconstructed.png` / `reconstructed_fg_only.png` 核对 `meanDiff` 与边缘干净度。
2. **核对 `z_index` 前后遮挡关系**：当构图存在「植物/人物插在前景山坡、花盆、相框后方」时，模型有时会把地形层排在较低 `z_index` 导致根部外露；此时直接在最终 HTML/CSS 里把前景地形层的 `z_index` 调高即可 1:1 恢复真实遮挡，无需重跑 API。

### Step 4：接入 OpenMotion 动效舞台
直接读取 `manifest.json` 的 `layers[]`：
- 容器相对定位时：使用 `css_pct`（`left%`, `top%`, `width%`, `height%`）+ `z_index`。
- 贴回 `.ai` 原画板时：直接使用 `target_rect`（`[left, top, width, height]`，已按 `--target-box` 自动换算）。

> **严禁 1:1 像素摆放**：输出的前景 PNG 通常是原画板 `bounding_box` 的 **2×~4× 高清紧致裁剪图**（例如 `653×783` 对应框 `153×183`），必须放入 `bounding_box` / `css_pct` / `target_rect` 指定的宽高框内缩放显示。

---

## 三、已知 API 坑与固化参数说明

1. **`optimize_prompt_options: {"mode": "standard"}` 必须显式传入**：实测缺失该字段时（即便使用官方示例 URL 与参数），上游会在 40~80 秒后报 `HTTP 400 / error_code: 1010002`（未扣费）。脚本已将完整 Full Example 结构固化。
2. **海外对象存储下载极慢/超时**：返回图在东南亚 TOS，直连易卡死或 SSL EOF，脚本默认走 `http://127.0.0.1:7897` 并带 3 次重试。
3. **凭证安全**：脚本按 `--api-key` → `ATLASCLOUD_API_KEY` → `--key-file` → `ATLASCLOUD_KEY_FILE` → `.atlascloud.key` → `~/Downloads/Key.txt` 顺序读取，严禁将 Key 写入代码或日志，严禁读取 `.openmotion-home` 内的密钥文件。
