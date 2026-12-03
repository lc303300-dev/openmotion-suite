# OpenMotion Suite

OpenMotion 视频制作环境的**完整可部署插件包**（引擎依赖 + 工作区规范 + 配套技能 + 自动化工具链），换电脑克隆后可直接部署使用：

```text
openmotion-suite/
├── OpenMotion/              # 渲染引擎 + Studio（git submodule，只读参考）
├── bootstrap.mjs            # 一键初始化 / 搬迁重绑定脚本
├── README.md
└── OpenMotionWork/          # 工作区本体：规则、经验、模板、技能与工具链
    ├── AGENTS.md            # 工作区全套纪律、默认规格、避坑库与 L1+DSH 路由
    ├── TASKS.template.md    # 空白任务总账模板（首次部署自动初始化为 TASKS.md）
    ├── dsh-cli-launcher.mjs # 宿主 CLI 启动器（从 dsh-harness.json 动态读取路径）
    ├── skills/              # 配套技能集（openmotion-to-ae / ai-vector-extract）
    └── tasks/
        ├── _template/       # 新建任务目录骨架
        └── _reference/      # 核心工具链与沉淀经验
            ├── dsh-worker/  # L1→DSH 派单器（dispatch / guard / om_batch / 三类工单模板）
            ├── hf2ae/       # HyperFrames → After Effects 转换管线（含 audit / AE 25 适配）
            ├── tools/       # ai-extract（.ai 提取）、layer_decomp、psd_layers、collage_border、pack_zip
            └── pdf-poster/  # PDF 画板 → 动效流水线 + PITFALLS.md
```

---

## 一、新电脑首次部署（部署即用）

### 前置依赖
- **Node.js ≥ 22.18**、`git`、`DeepSeek Harness`（DSH）
- **Python 3.10+** 及常用视觉/字体库（用于 `.ai`/PDF 提取与成片验收）：
  ```bash
  pip install pymupdf pillow numpy opencv-python fonttools brotli
  ```
- 若使用 After Effects 导出（`openmotion-to-ae` / `hf2ae`）：安装 **Adobe After Effects 2025**，开启 *首选项 → 脚本和表达式 → 允许脚本写入文件和访问网络*。
- 若使用 `.ai` 实例精确提取（`ai-vector-extract`）：需安装 **Adobe Illustrator**。

### 一键初始化
```bash
git clone --recurse-submodules <本仓库地址> openmotion-suite
cd openmotion-suite/OpenMotionWork
node ../bootstrap.mjs --harness "<DeepSeek Harness 安装目录>" --with-worker
```

`bootstrap.mjs` 会自动完成：
1. 从上游 `v0.2.1` tag 构建并安装 OpenMotion 单机运行时到 `OpenMotionWork/.openmotion-home/` 与 `OpenMotionWork/data/`；
2. 写入 `OpenMotionWork/dsh-harness.json`（定位本机 Harness，不写死任何机器盘符）；
3. 初始化空白 `TASKS.md`（若不存在）；
4. 将 `OpenMotionWork/skills/*`（`openmotion-to-ae`、`ai-vector-extract`，含最新版 `hf2ae`）同步到 `~/.dsh/skills/`；
5. 自动安装 `tasks/_reference/tools/ai-extract/vendor/` 的 npm 依赖（`ai-file` / `illustrator-pgf`）；
6. （加 `--with-worker` 时）初始化 `~/.dsh/profiles/om-worker/` 并自动挂载 `dsh-workbuddy` 与 Comfly 全系配置（支持直接复用桌面端 WorkBuddy 登录态；若尚未登录 WorkBuddy 且未配置 Key，会自动弹窗引导显式粘贴至 `~/.dsh/profiles/om-worker/deepseek.key.txt`，按回车可跳过改用全程 L1）。

> 完成后重启 DSH，在新会话调用一次 `openmotion_get_project`，确认返回的 `dataDirectory` 等于本机 `OpenMotionWork/data`。

---

## 二、搬迁 / 复制已有 `.openmotion-home` 到新路径

如果直接把旧电脑的 `.openmotion-home/` 与 `data/` 拷到新位置，秒级重绑定即可（无需重新联网构建）：

```bash
cd openmotion-suite/OpenMotionWork
node ../bootstrap.mjs --rebind --harness "<DeepSeek Harness 安装目录>" --with-worker --dry-run
node ../bootstrap.mjs --rebind --harness "<DeepSeek Harness 安装目录>" --with-worker
```

---

## 三、配套技能与工具清单

| 组件 | 位置 | 作用 |
|---|---|---|
| `openmotion-to-ae` + `hf2ae` | `OpenMotionWork/skills/openmotion-to-ae/` + `tasks/_reference/hf2ae/` | HTML/GSAP 工程转可编辑 `.aep`（原生扫光、Trim+Dash、模块拆组、AE 25 适配） |
| `ai-vector-extract` | `OpenMotionWork/skills/ai-vector-extract/` | 通过 Illustrator 提取 `.ai` 可变字体真实实例与坐标 |
| `ai-extract` 全链路 | `OpenMotionWork/tasks/_reference/tools/ai-extract/` | `.ai` → 整行可编辑 HTML → 分层图形 → 动效 → 校验 → 打包 → MP4 验收 |
| `dsh-worker` | `OpenMotionWork/tasks/_reference/dsh-worker/` | 默认 L1+DSH 派单底座（`dispatch.mjs` / `guard.mjs` / `om_batch.py` / A·B·C 工单；支持全程 L1 直调 `om_batch.py`，不强制启用 `om-worker`） |
| `pdf-poster` | `OpenMotionWork/tasks/_reference/pdf-poster/` | 静态 PDF 海报 1:1 转动态 + 30 条踩坑记录 |

---

## 四、Git 入库边界（保持仓库永远干净）

- **入库**：引擎 submodule、部署脚手架（`bootstrap.mjs`、`dsh-cli-launcher.mjs`）、`AGENTS.md`、`TASKS.template.md`、`skills/`、`tasks/_template/`、`tasks/_reference/`。
- **永不入库**（已在 `.gitignore` 屏蔽）：`.openmotion-home/`、`data/`、`dsh-harness.json`、`TASKS.md`、各机本地任务目录 `tasks/202*/`、客户素材与成片（`.mp4/.mov/.ai/.psd/.ttf`）、`node_modules/`、`__pycache__/`、临时目录与 API Key。
