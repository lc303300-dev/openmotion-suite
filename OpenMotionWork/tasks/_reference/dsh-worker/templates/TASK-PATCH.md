# TASK · C 类：精准局部快修单（预算 5–7 步）

## 任务目标

基于 L1 或视觉质检已定位的精确坐标/文案/资源缺陷，对既有工程源码做定点最小修改，复验打包导入 Studio 并回收旧工程。

## 路径与标识

- WORK_DIR: `tasks\<taskId>\`
- SRC_DIR: `tasks\<taskId>\03-work\src`
- SNAP_DIR: `data\_scratch\<taskId>\snap`
- WRITE_WHITELIST: `03-work,04-deliver,task.json,00-brief.md`
- REPORT: `tasks\<taskId>\03-work\REPORT.md`
- TITLE: `<工程标题>`
- OLD_PROJECT_ID: `<需 trash 的旧 projectId 或 NONE>`

## 本轮精确修改点（严禁改动列表之外的样式与运镜）

1. `<文件相对路径 + 行号/选择器>`：把 `<旧值>` 改为 `<新值>`（原因：...）
2. `<文件相对路径 + 行号/选择器>`：把 `<旧值>` 改为 `<新值>`

## 要做的事

1. **定点修改**：用 `edit`（或 1 个带 `assert` 的脚本）一次性完成上述全部修改；严禁重写其余代码。
2. **1 条 `pwsh` 跑完复验 + 打包 + 抽帧**：
   `python tasks\_reference\dsh-worker\om_batch.py verify-pack --src "tasks\<taskId>\03-work\src" --out-zip "tasks\<taskId>\03-work\bundle.zip" --task "<taskId>" --snap-dir "data\_scratch\<taskId>\snap" --at "<关键时间点>"`
3. **MCP 更新与清理**：`openmotion_project_archive(action="import")` → `openmotion_get_project` → `openmotion_edit_project` 补元数据（禁传 `files`）→ 若 `OLD_PROJECT_ID != NONE` 则 `trash` 旧工程 → `openmotion_open_preview` 拿新 `PREVIEW_URL`。
4. **防呆初筛（1 次 `read_image`）**：核对 `CONTACT_SHEET` 修改已生效且无破图/豆腐块，输出 `SANITY_CHECK: PASS|FAIL`。
5. **1 条 `pwsh` 更新台账**：
   `python tasks\_reference\dsh-worker\om_batch.py ledger --task "<taskId>" --status "previewed" --project-id "<PROJECT_ID>" --version-id "<VERSION_ID>" --revision "<REVISION>" --preview-url "<PREVIEW_URL>" --title "<TITLE>"`

## 验收与回执

- 同一报错最多自修 **2 次**；修不好立刻停手写 `STATUS: BLOCKED`。
- 最终答复末尾必须包含单行大写键：
  `PROJECT_ID` / `REVISION` / `VERSION_ID` / `PREVIEW_URL` / `CONTACT_SHEET` / `CHECK_ERRORS` / `SANITY_CHECK` / `STATUS`（选填 `ERROR_SUMMARY`）
