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
  - **录入 / 排期 / 批量整理待办**：
    - 单条录入：`$CLI add "<标题>" --due today|tomorrow|+3d|YYYY-MM-DD --group "<分组>" --priority high|normal|low --note "<备注>" --source ai`
    - 批量去重同步：`$CLI sync --source ai --json '[{"title":"...","dueDate":"YYYY-MM-DD|today","group":"...","priority":"high|normal|low","note":"...","done":false}]'`
    - 改期 / 延期清零：`$CLI reschedule <id> --due today|tomorrow|YYYY-MM-DD|none` 或 `$CLI reschedule --all-overdue --due today`
  - **总控分配并派发任务给具体对话**（自动通过官方 `agentapi` 下发任务卡并附带回报命令）：
    - 派发已有待办给已有对话：`$CLI dispatch <id> --to <conversation_id> --instruction "<具体要求>"`
    - 一步新建并派发给已有对话：`$CLI dispatch --title "<标题>" --due today --priority high --group "<分组>" --to <conversation_id> --instruction "<具体要求>"`
    - 新建专项对话并派发：`$CLI dispatch <id> --new-title "<新对话标题>" --model flash --instruction "<具体要求>"`
    - 仅指派暂不发消息：`$CLI assign <id> --to <conversation_id>`
  - **执行对话回报进展 / 阻塞 / 完工并唤醒总控**：
    - `$CLI report <id> --status done|review|blocked|in_progress --message "<简短结果>" --notify-coordinator`
  - **快捷勾选与清理**：`done <id>`、`undone <id>`、`remove <id>`、`clear-done`（支持 `--keep-days 7` 或 `--before YYYY-MM-DD` 仅清理历史已完成项；满 300 条时也会自动滚动淘汰最早已完成项）。
