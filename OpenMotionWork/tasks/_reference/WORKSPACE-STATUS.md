# 工作区状态 · OpenMotionWork

> 快照时间：2026-12-03 04:22（Asia/Shanghai） · OpenMotion 0.2.1 单机版
> 本文记录**当前形态**；规则以 [`AGENTS.md`](../AGENTS.md) 为准，任务以 [`TASKS.md`](../TASKS.md) + 各 `task.json` 为准。

## 一句话

**支持全程 L1 直跑，也支持 L1 + DSH（`om-worker`，默认推荐）** 协作体系与全链路公共管线：全流程脚本（`om_batch.py` + `ai-extract` + `hf2ae`）不绑定 DSH 派单，L1 可直接调用；启用 DSH 派单时按三类标准工单收口，不强绑任何单一路线。

## 当前结构

### 工作区根

```
OpenMotionWork\
├── AGENTS.md              # 规则（§10 = L1+DSH 分工与最优路由）
├── TASKS.md               # 任务总账（活跃 17 / 已归档 无）
├── dsh-cli-launcher.mjs   # 勿删
├── tasks\                 # 任务区
├── data\                  # 运行时区（MCP 独占）
└── .openmotion-home\      # 托管运行时，勿改
```

### tasks\（15 个真实任务 + 3 个系统目录）

```
tasks\
├── 20261124-1654-…  …  20261130-1946-wz-star-river-title   # 15 个真实任务
├── _cache\               # .ai / 字体解析缓存（只读不删）
├── _reference\           # 跨任务复用工具与文档（49 个文件 / 490 KB）
└── _template\            # 新任务模板
```

### tasks\_reference\（2 层，彻底干净）

```
tasks\_reference\
├── dsh-worker\                 # L1→L2 派单核心
│   ├── dispatch.mjs            # 派单 + 回执解析 + 两级快照门禁 + 防碎步纪律
│   ├── guard.mjs               # 快照 diff 引擎（无业务路径耦合）
│   ├── guard_test.mjs          # 门禁自检（9/9 PASS）
│   ├── om_batch.py             # DSH 批处理入口（verify-pack / ai-pipeline / render-verify / ledger）
│   ├── TASK-TEMPLATE.md        # 总模板与三类工单选型索引
│   └── templates\              # TASK-AI-PIPELINE.md / TASK-CODE-BUILD.md / TASK-PATCH.md
├── tools\                      # 独立小工具，按需调用
│   ├── ai-extract\             # extract_ai.py + lib\（16 模块）+ vendor\（169 文件 / 2 MB）
│   └── pack_zip.py             # 通用打包器
├── pdf-poster\                 # PDF 画板 → 动效流水线（未动）
│   ├── pack_zip.py / pdf2assets.py / verify_frames.py
│   └── PITFALLS.md / README.md
├── hf2ae\                      # Agent 主导 AE 互通管线（见 hf2ae\PIPELINE.md：原生扫光/Trim+Dash/预合成拆分/分轨音效/中文AE25适配）
└── WORKSPACE-STATUS.md         # 本文
```

## 保留的 5 样东西

| 路径 | 用途 | 状态 |
|---|---|---|
| `dsh-worker\dispatch.mjs` | 拉起 `om-worker`、解析回执、跑 guard 与防碎步熔断 | ✅ 实测可用（B 类压测 92s/15步） |
| `dsh-worker\guard.mjs` | 两级快照（一级 sha256 / 二级 size+mtime） | ✅ 稳态 24–33 ms / 双程 208ms |
| `dsh-worker\om_batch.py` | 批处理底座（`verify-pack` / `ai-pipeline` / `render-verify` / `ledger`） | ✅ 实测可用 |
| `dsh-worker\templates\` | 三类标准工单（A 管线直通 / B 源码速写 / C 精准快修） | ✅ 已写入 `AGENTS.md §10` |
| `dsh-worker\TASK-TEMPLATE.md` | 工单总模板与三类模板选型索引 | ✅ |
| `tools\ai-extract\extract_ai.py` | `.ai` → 可编辑工程页（lib + vendor 自包含） | ✅ `--help` EXIT=0 |
| `tools\ai-extract\lib\verify_mp4.py` | 通用 MP4 验收（含音频流 + 单时间线 `--still-at` + 7 帧 6-worker 防抖） | ✅ 实测可用 |
| `tools\pack_zip.py` | 工程 + 源码打 ZIP + HTML 安全门禁（`data-hidden` 阻断 / 抖动告警） | ✅ 三处修复 + 门禁齐全 |
| `tools\psd_layers.py` | 纯 Python 检视 PSD `luni` 图层名与 bbox + 分层 PNG 文件夹精对位 | ✅ 实测可用 |
| `tools\collage_border.py` | 中文路径安全的 RGBA 抠图外扩抗锯齿描边（默认 `#7da6c1`） | ✅ 实测可用 |
| `LESSONS-COLLAGE-MOTION.md` | 手账拼贴/长画卷动效 8 条实战复盘与避坑手册 | ✅ |

## 已删除（2026-12-01，不可恢复）

| 路径 | 内容 | 规模 |
|---|---|---|
| `tasks\_archive\` | 3 个管线测试任务（含 `xue-ppt-v44-e2e.mp4`） | 3264.62 MB |
| `tasks\_reference\_archive\` | 19 断言 + 804 行蓝图 + 模板 + 旧 dsh-worker 产物 | 0.35 MB |
| `dsh-worker\search_openmotion_refs.py` | 独立参考检索器（未接入链路） | 24.9 KB |
| **合计释放** | | **≈ 3.20 GB** |

## 本次验证证据

| 验证 | 结果 |
|---|---|
| `guard_test.mjs`（删后） | **9/9 PASS**，最差 12 ms |
| `extract_ai.py --help`（删后） | **EXIT=0**，参数表完整 |
| `pack_zip.py` 修复核验 | `full\.png`（L42）、`_cache_.*\.json`（L40）、`REF_RE` 支持 `../`（L81）三处齐全 |
| `dispatch.mjs` 解耦 | 无 `pipeline\` / `assertions\` / `ASSERT_A*` 引用；唯一外部路径指向 `tools\pack_zip.py` |
| 磁盘可用 | 279.28 GB → 282.48 GB |

## 规则与入口

- **规则**：`AGENTS.md` §10（L1+DSH 分工与最优路由）。
- **派活**：`node tasks\_reference\dsh-worker\dispatch.mjs --task <taskId> --order tasks\<taskId>\03-work\TASK.md`
- **任务索引**：`TASKS.md`（活跃 17 条，已归档「无」）。

## `ai-extract` 当前能力与已知限制（2026-12-02 00:30）

> 给下一个接手的人：这份工具**能用，但有一处未收敛**，先看这张表再决定复用什么。

### 已验证可用

| 能力 | 实现要点 | 验证结果 |
|---|---|---|
| 按 OCG 图层出底图 | `make_bg.py --hide-layers auto`：`Resources/Properties` 把 MCn 映射到 OCG xref → `set_layer(-1, basestate="OFF", on=keep, off=hide)` → **`fitz.open("pdf", doc.tobytes())` 重载**（不重载不生效） | 文字层整层不渲染，底图零残留 |
| PGF↔PDF 坐标映射 | `geometry.pdf_offsets()`：PDF 文本与 PGF story 文本交叉匹配求每页 `(dx,dy)`，再按「同列 dx / 同行 dy」网格拟合补全 | 8 页 4×2 网格偏移全对（列距 2126 / 行距 1292） |
| 剪切蒙版文字恢复 | 从 PGF 取原文（PDF 里已轮廓化成 clip path，无文本对象） | p02 标题 3 行完整恢复 |
| 整段可编辑 | 一行一个 `<div class="ln">` + `letter-spacing` / `word-spacing` 双自由度 + `font-kerning:none` | 思源类字体 `meanDiff 3.4` |
| 字体精确匹配 | `find_font` 按精确 PS 名索引（AI 打包目录优先 → 系统），不命中报候选、不回退 | 5 套字体全命中（含系统兜底 1 套） |
| 字体档位 | `--font-mode full|common|subset`，默认 `common`（GB2312 6763 + woff2） | 单套 1.7–9.4 MB |

### 已知未收敛

1. **装饰字体字距**：字宽非 1em 的字体（`H-SiuNiu-Bold` 汉字 0.683em、空格 0.208em）仍会挤压。根因是 `advance_map` 对打包后的 woff2 子集读不到字、退回 1.0；已改为读原始字体文件，但**该改动未经完整验证**（最后一次冒烟只覆盖思源）。
2. **纹理还原未接**：`pagespec` 能识别 `kind=image-fill` 与纹理 box，`html.py` 也输出 `background-clip:text`，但纹理图与文字的精确对位未验证。
3. **`positions` 语义**（已确认）：相对行首的 pt 偏移、首项为 0，项数比可见字符多（行尾控制符 + 末端 advance）；取 `positions[i]` 即可，**不要加半字宽**。
4. **`story_bbox_pt` 的 y 语义**：PGF 的 line y 是「文字顶部」而非基线；`offset` 模式必须传 `top_at_baseline=False`，否则整块框偏上一个字高、被判 `no-glyph-pixels`。

### 用法

```powershell
python tasks\_reference\tools\ai-extract\extract_ai.py <ai> <out> --pages 1 --force-bg
# --pages all | 1-3,5        --font-mode common|full|subset
# --hide-layers auto|none|MC1,MC2
```

首次跑会建字体缓存（单套 10–45 s，之后 0 s）。

## 已知注意点

1. `guard` 首次冷读约 168 ms（OS/Defender 缓存未命中），热路径 24–33 ms。
2. `pack_zip.py` 有两份：`pdf-poster\`（PDF 流水线自用）与 `tools\`（通用版），内容不同但都完整。
3. `vendor\node_modules`（169 文件 / 2 MB）是 `ai-extract` 运行必需，**勿删**；`__pycache__` 可再生，已清。
4. 无任何归档目录；`tasks\_archive\` 若将来由 §9.10 重建，属正常任务归档。

## 变更日志

**2026-12-01 · 第一次（归档）**

1. 归档 19 断言、804 行蓝图、MOTION/ORDER 模板、旧蓝图 4 份、dsh-worker 重装产物 → `tasks\_reference\_archive\2026-12-pipeline-v4\`。
2. 抽出 `extract_ai.py + lib\ + vendor\` → `tools\ai-extract\`，修 `aicache.py` 的 `VENDOR`；复制 `pack_zip.py` → `tools\`。
3. 3 个管线测试任务 → `tasks\_archive\2026-12\`；`TASKS.md` 3 行迁入已归档。
4. 解耦 `dispatch.mjs` / `guard_test.mjs` / `guard.mjs`；`guard_e2e.mjs` 归档。
5. 新建 `TASK-TEMPLATE.md`；`AGENTS.md §10` 重写为极简契约。

**2026-12-01 · 第二次（彻底删除）**

1. 核验 `tools\pack_zip.py` 三处修复齐全后，删除 `tasks\_archive\`（3.26 GB）、`tasks\_reference\_archive\`、`search_openmotion_refs.py`，释放 ≈ 3.20 GB。
2. `TASKS.md` 移除 3 条已归档记录（恢复「（无）」）。
3. `AGENTS.md §10` 删除指向 `_archive\` 的归档说明句。
4. 删后复验：`guard_test` 9/9 PASS、`extract_ai --help` EXIT=0。
