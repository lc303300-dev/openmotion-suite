# TASK · A 类：`.ai` 公共管线全自动直通单（预算 4–6 步）

## 任务目标

将指定 `.ai` 设计稿通过已固化的公共管线一次性提取、动效化、合装校验并导入 OpenMotion Studio，交付可编辑工程预览链接（及可选 MP4）。

## 路径与标识

- WORK_DIR: `tasks\<taskId>\`
- WRITE_WHITELIST: `03-work,04-deliver,task.json,00-brief.md`
- REPORT: `tasks\<taskId>\03-work\REPORT.md`
- AI_PATH: `<设计稿绝对路径>`
- TITLE: `<工程标题>`
- SPEC: `pages=all | canvas_w=1920 | duration=6.0 | fps=30 | font_mode=common`
- PROJECT_ID: `<NEW 或 已有 projectId>`
- OLD_PROJECT_ID: `<NONE 或 需 trash 的旧 projectId>`
- DELIVER_MP4: `<NO | tasks\<taskId>\04-deliver\<name>.mp4>`

## 要做的事（严禁拆步探测，按顺序执行）

1. **1 条 `pwsh` 跑完公共管线并打包**：
   `python tasks\_reference\dsh-worker\om_batch.py ai-pipeline --ai-path "<AI_PATH>" --work-dir "tasks\<taskId>\03-work" --title "<TITLE>" --pages all --canvas-w 1920 --duration 6.0 --fps 30 --out-zip "tasks\<taskId>\03-work\bundle.zip"`
   （如需静态工程加 `--static-only`；若某一步报明确缺陷，最多针对性修复 2 次，否则立即写 `STATUS: BLOCKED` 退出）。
2. **MCP 导入与预览**：调 `openmotion_project_archive(action="import")` 导入 `bundle.zip` → `openmotion_get_project` 拿 `revision`/`currentVersionId`/`projectDirectory` → `openmotion_edit_project` 仅补 `namingLanguage:"zh-CN"`、`title`、`requirements`（禁传 `files`）→ 若 `OLD_PROJECT_ID != NONE` 则 `trash` 旧工程 → `openmotion_open_preview` 拿 `PREVIEW_URL`。
3. **（可选）若 `DELIVER_MP4 != NO`，1 条 `pwsh` 出片验收**：
   `python tasks\_reference\dsh-worker\om_batch.py render-verify --project-dir "<projectDirectory>" --out-mp4 "<DELIVER_MP4>" --task "<taskId>" --fps 30 --scenes <N> --scene-dur 6.0`
4. **1 条 `pwsh` 更新台账**：
   `python tasks\_reference\dsh-worker\om_batch.py ledger --task "<taskId>" --status "<previewed|delivered>" --project-id "<PROJECT_ID>" --version-id "<VERSION_ID>" --revision "<REVISION>" --preview-url "<PREVIEW_URL>" --title "<TITLE>"`

## 验收与回执

- `om_batch` 必须返回 `BATCH_STATUS: PASS`（且非静态单 `MOTION_ENABLED: True`、`CHECK_ERRORS: 0`）。
- 同一报错最多自修 **2 次**；修不好立刻停手输出 `STATUS: BLOCKED`。
- 最终答复末尾必须包含单行大写键：
  `PROJECT_ID` / `REVISION` / `VERSION_ID` / `PREVIEW_URL` / `MP4_PATH` / `CHECK_ERRORS` / `STATUS`（选填 `ERROR_SUMMARY`）
