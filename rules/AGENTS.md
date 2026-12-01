---
trigger: always_on
---

# Antigravity Pulse 展示与待办整理约定

- 调用 `run_command` 时，`toolSummary` 优先填写 6–16 字的简明中文意图（如 `查询数据库表结构`、`运行全套单元测试`），不加 `命令:` 前缀。
- 多步任务直接使用宿主原生 `update_steps` / `update_focus` 同步进度，执行工具期间静默连续推进，不每调一次工具就刷过渡段落。
- 当用户要求「整理待办 / 记到待办清单 / 同步待办 / 查看或勾选待办」时，使用全局待办 CLI（`python3 ~/.gemini/config/plugins/antigravity-pulse/compat/todo-cli.py`）读写共享清单，底部状态栏会实时同步显示：
  - 查看待办：`python3 ~/.gemini/config/plugins/antigravity-pulse/compat/todo-cli.py list --all --json`
  - 单条录入：`python3 ~/.gemini/config/plugins/antigravity-pulse/compat/todo-cli.py add "<标题>" --group "<分组>" --priority high|normal|low --note "<备注>" --source ai`
  - 批量整理同步（自动按标题去重/合并/勾选完成）：`python3 ~/.gemini/config/plugins/antigravity-pulse/compat/todo-cli.py sync --source ai --json '[{"title":"...","group":"...","priority":"high|normal|low","note":"...","done":false}]'`
  - 勾选完成/取消/删除：`done <id>`、`undone <id>`、`remove <id>`、`clear-done`。
