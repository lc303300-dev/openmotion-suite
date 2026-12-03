# TASK · B 类：创意源码速写单（预算 6–10 步 · 发挥 250+ tok/s 写码优势）

## 任务目标

根据 L1 已定调的画布规格、元素清单与时间轴节拍，整块编写或更新 `03-work\src\` 源码，经 `om_batch verify-pack` 门禁校验与抽帧后导入 OpenMotion Studio 交付预览。

## 路径与标识

- WORK_DIR: `tasks\<taskId>\`
- SRC_DIR: `tasks\<taskId>\03-work\src`
- SNAP_DIR: `data\_scratch\<taskId>\snap`
- WRITE_WHITELIST: `03-work,04-deliver,task.json,00-brief.md`
- REPORT: `tasks\<taskId>\03-work\REPORT.md`
- TITLE: `<工程标题>`
- PROJECT_ID: `<NEW 或 已有 projectId>`
- OLD_PROJECT_ID: `<NONE 或 需 trash 的旧 projectId>`

## L1 已锁定设计规格（严格按此写码，禁止擅自改视觉/运镜）

- **画布与帧率**：`<如 1920×1080 | data-fps="30" | 总时长 8.0s>`
- **素材路径（全部已就位，禁止自行探测）**：
  - `<例如 assets/bg.png ...>`
- **DOM 结构与动效节拍**：
  - `<0.00–1.50s: ...>`
  - `<1.50–6.50s: ...>`
  - `<末尾定格窗 7.45–8.00s: 完全静止>`
- **字体与防抖红线**：禁对文字层加 `will-change` / `backface-visibility` / `force3D: true` / `-webkit-font-smoothing: antialiased`；多场景严禁 `document.currentScript.parentElement`。
- **模板动效参考（可选）**：若 L1 简报给出了参考模板 ID（`REF_TEMPLATE_IDS`），写码前先调 `openmotion_get_template` 读取其结构与 GSAP 写法作为动效/转场灵感（不改变 L1 已锁定规格）。

## 要做的事（源码整写，本地命令合进 1 条批处理）

1. **直接写全源码（1–3 次 `write`）**：按上面规格一次性把 `index.html`、`hyperframes.json`（`{"$schema":"https://hyperframes.heygen.com/schema/hyperframes.json"}`）、`index.motion.json`（`{"version":1,"duration":<总时长>,"assertions":[{"kind":"keepsMoving","maxStaticSec":2.5}]}`）写进 `03-work\src\`（单文件 ≤ 250 行；`gsap.min.js` 无需手拷，`om_batch` 会自动补齐）。
2. **1 条 `pwsh` 跑完门禁 + 打包 + 抽帧**：
   `python tasks\_reference\dsh-worker\om_batch.py verify-pack --src "tasks\<taskId>\03-work\src" --out-zip "tasks\<taskId>\03-work\bundle.zip" --task "<taskId>" --snap-dir "data\_scratch\<taskId>\snap" --at "<0.0,1.4,2.8,5.6,7.4>"`
   （如需局部 3× 特写，追加 `--zoom "<at>|<selector>|3|<subdir>"`；若为静态单加 `--allow-static`）。
3. **MCP 导入与预览**：`openmotion_project_archive(action="import")` 导入 `bundle.zip` → `openmotion_get_project` → `openmotion_edit_project` 补 `title` / `namingLanguage:"zh-CN"` / `requirements`（禁传 `files`）→ 若 `OLD_PROJECT_ID != NONE` 则 `trash` 旧工程 → `openmotion_open_preview` 拿 `PREVIEW_URL`。
4. **防呆初筛（1 次 `read_image`）**：仅看 `CONTACT_SHEET` 确认无白屏/黑屏/破图/豆腐块/元素消失并输出 `SANITY_CHECK: PASS|FAIL`（不微调审美）。
5. **1 条 `pwsh` 更新台账**：
   `python tasks\_reference\dsh-worker\om_batch.py ledger --task "<taskId>" --status "previewed" --project-id "<PROJECT_ID>" --version-id "<VERSION_ID>" --revision "<REVISION>" --preview-url "<PREVIEW_URL>" --title "<TITLE>"`

## 验收与回执

- `om_batch verify-pack` 必须 `BATCH_STATUS: PASS`、`CHECK_ERRORS: 0`、`MOTION_ENABLED: True`。
- 同一报错最多自修 **2 次**；修不好立刻停手写 `STATUS: BLOCKED`。
- 最终答复末尾必须包含单行大写键：
  `PROJECT_ID` / `REVISION` / `VERSION_ID` / `PREVIEW_URL` / `CONTACT_SHEET` / `FINAL_FRAME` / `ZOOM_SHOTS` / `CHECK_ERRORS` / `SANITY_CHECK` / `STATUS`（选填 `ERROR_SUMMARY`）
