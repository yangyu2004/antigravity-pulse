---
trigger: always_on
---

# Antigravity Pulse 共享黑板、总控派发与展示约定

- 调用 `run_command` 时，`toolSummary` 优先填写 6–16 字的简明中文意图（如 `查询数据库表结构`、`运行全套单元测试`），不加 `命令:` 前缀。
- 多步任务直接使用宿主原生 `update_steps` / `update_focus` 同步进度，执行工具期间静默连续推进，不每调一次工具就刷过渡段落。
- 统一共享黑板 CLI：`CLI="python3 ~/.gemini/config/plugins/antigravity-pulse/compat/todo-cli.py"`（右侧原生 **Antigravity Pulse** 共享黑板标签页与底部状态栏均实时同步，支持按日期/周视图排期与延期提醒）：
  - **查看黑板全貌**：`$CLI board --json`（总控、今日与延期统计、指派关系、最新回报与动态流）；按日期筛选用 `$CLI list --date today|--overdue|--week|--unscheduled --json`。
  - **查看本地可派发对话与实时运行态**：`$CLI conversations --json`（返回各对话 `id`、`title`、`running`、`runState`）。
  - **指定总控对话**：`$CLI coordinator set --current`（把当前对话设为总控）或 `$CLI coordinator set <conversation_id>`。
  - **录入 / 排期 / 自治分级 / 批量整理待办**：
    - 单条录入（支持 `--tier auto|verify|human` 分级与 `--verify-cmd "<shell门禁>"`）：`$CLI add "<标题>" --due today|tomorrow|+3d|YYYY-MM-DD --tier auto|verify|human --verify-cmd "<验真命令>" --group "<分组>" --priority high|normal|low --note "<备注>" --source ai`
    - 批量去重同步：`$CLI sync --source ai --json '[{"title":"...","dueDate":"YYYY-MM-DD|today","tier":"auto","verifyCmd":"...","group":"...","priority":"high|normal|low","note":"...","done":false}]'`
    - 改期 / 延期清零：`$CLI reschedule <id> --due today|tomorrow|YYYY-MM-DD|none` 或 `$CLI reschedule --all-overdue --due today`
  - **总控分配并派发任务给具体对话**（新建子对话自动继承总控 `projectId` 杜绝跨项目 `PermissionDenied`，并下发验真门禁）：
    - 派发已有待办给已有对话：`$CLI dispatch <id> --to <conversation_id> --instruction "<具体要求>"`
    - 一步新建并派发给已有对话：`$CLI dispatch --title "<标题>" --due today --tier verify --verify-cmd "<验真命令>" --priority high --group "<分组>" --to <conversation_id> --instruction "<具体要求>"`
    - 新建专项对话并派发：`$CLI dispatch <id> --new-title "<新对话标题>" --model flash --instruction "<具体要求>"`
    - 仅指派暂不发消息：`$CLI assign <id> --to <conversation_id>`
  - **执行对话自动验真、回报进展 / 熔断 / 完工并唤醒总控**：
    - 独立跑验真门禁：`$CLI verify <id>`
    - 回报完工（若配置 `verifyCmd` 将自动执行机械校验；连续失败达 `maxRetries` 默认 3 次自动熔断转 `blocked` 并告警总控；`human` 拍板级通过后自动进 `review` 待验收）：`$CLI report <id> --status done|review|blocked|in_progress --message "<简短结果>" --notify-coordinator`
    - 总控 / 人类一键验收并自动归档执行子对话：`$CLI accept <id> --archive --message "<验收备注>"`
  - **快捷勾选、逻辑删除回收站与清理**：`done <id>`、`undone <id>`、`remove <id>`（默认逻辑删除移入 `trash` 回收站，保留最近 100 条全部历史汇报；彻底物理删除加 `--hard`）、`restore <id>`（从回收站一键无损恢复）、`trash`（查看回收站；`trash --purge <id>` 或 `trash --empty` 清空）、`clear-done`（支持 `--keep-days 7` 或 `--before YYYY-MM-DD` 仅清理历史已完成项；满 300 条时也会自动滚动淘汰最早已完成项）。
