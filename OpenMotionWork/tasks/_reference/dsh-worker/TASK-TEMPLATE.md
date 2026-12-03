# TASK · DSH (L2) 工单总模板与选型索引

> 优先直接复制 `templates\` 下对应场景模板到 `tasks\<taskId>\03-work\TASK.md`：
> - **A 类**（`.ai` 设计稿走公共管线）：[`templates\TASK-AI-PIPELINE.md`](templates/TASK-AI-PIPELINE.md)（4–6 步）
> - **B 类**（L1 定调 + DSH 250+ tok/s 整写源码）：[`templates\TASK-CODE-BUILD.md`](templates/TASK-CODE-BUILD.md)（6–10 步）
> - **C 类**（已定位行号/坐标的精准局部修改）：[`templates\TASK-PATCH.md`](templates/TASK-PATCH.md)（5–7 步）
>
> 核心原则：**把所有检查 / 打包 / 抽帧 / 台账更新收进 `om_batch.py` 1 条 `pwsh`**，让 DSH 只把步数花在写码和 MCP 上，禁止碎步探测。

---

# TASK · <一句话任务名>（预算 <6–10> 步）

## 任务目标

<2–3 句人话：给谁做什么、交什么形态（Studio 预览 / MP4 / 可编辑工程）>

## 路径与标识

- WORK_DIR: `tasks\<taskId>\`
- WRITE_WHITELIST: `03-work,04-deliver,task.json,00-brief.md`
- REPORT: `tasks\<taskId>\03-work\REPORT.md`
- PROJECT_ID: `<已有 projectId 或 NEW>`

## 要做的事

1. <写码/修改：明确绝对路径与规格，1–2 次 `write` 完成>
2. **1 条 `pwsh` 校验打包**：`python tasks\_reference\dsh-worker\om_batch.py verify-pack ...`
3. **MCP 导入预览**：`archive(import)` → `get_project` → `edit_project`（禁传 `files`）→ `open_preview`
4. **1 条 `pwsh` 刷台账**：`python tasks\_reference\dsh-worker\om_batch.py ledger ...`

## 验收与回执

- 同一报错最多自修 **2 次**；修不好立刻停手，写 `STATUS: BLOCKED` 退出，严禁盲试。
- 回执只写单行大写键：
  `PROJECT_ID` / `REVISION` / `VERSION_ID` / `PREVIEW_URL` / `MP4_PATH` / `CHECK_ERRORS` / `SANITY_CHECK` / `STATUS`（选填 `ERROR_SUMMARY`）
