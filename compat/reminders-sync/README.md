# Apple Reminders 双向同步引擎（macOS 14+）

将 **Antigravity Pulse 共享黑板待办（`todos.json`）** 与 **macOS / iOS / Apple Watch 系统「提醒事项（Reminders）」** 中的专用 iCloud 列表 **`Pulse待办`** 进行三路（3-way）双向增量同步。

## 核心设计抓手与安全边界

1. **硬编码单列表隔离锁（`ALLOWED_LIST_TITLE = "Pulse待办"`）**：
   - Swift `EventKit` 辅助应用（`helper/main.swift`）在底层强校验目标日历标题必须等于 `Pulse待办`，任何针对其他个人提醒列表的读、写、删请求直接以退出码 `2`（`calendar_guard_failed`）拒绝。
2. **独立 `.app` TCC 权限责任链**：
   - 编译为独立无 Dock 图标应用 `~/Library/Application Support/PulseRemindersSync/PulseRemindersSync.app`（`LSUIElement = true`），由该 `.app` 直接作为 `launchd` 入口拉起 `sync_engine.py`，确保 macOS 14+ `NSRemindersFullAccessUsageDescription` 权限归属稳定，不污染终端或宿主进程，不触发 `~/Desktop` 目录授权弹窗。
3. **三路双向合并（3-Way Merge）与 `[pulse:<id>]` 锚点保护**：
   - **Pulse → 提醒事项**：自动推送未完成待办（含标题、`[阻塞]`/`[待验收]` 状态前缀、备注与最新汇报、纯日期 `YYYY-MM-DD` 不响闹钟、高/中/低优先级映射、勾选完成与删除）。首次启用自动跳过历史已完成项，不刷屏旧账。
   - **提醒事项 → Pulse**：在 iPhone / Apple Watch / Mac「提醒事项」的 `Pulse待办` 列表中**打勾/取消打勾**或**直接新建提醒**，20 秒内自动经官方 `compat/todo-cli.py` 回写到 Pulse 共享黑板（默认归入 `提醒事项` 分组），并自动回填 `[pulse:<id>]` 锚点。
   - **防误删与熔断**：删除与状态改写强制核对唯一精确锚点 `[pulse:<id>]`（无锚点或锚点不匹配一律拒删）；保留用户在提醒事项备注里手写追加的自定义行；当本地 `todos.json` 被清空且单轮待删远端提醒 `>= 10` 条时自动触发 `mass_delete_blocked` 熔断保护（确需全部清空可传 `python3 manage.py reminders sync --allow-mass-delete`）。
   - **私密原子存储**：状态与日志均以 `0600` / `0700` 权限原子落盘，`fcntl.flock` 防重入，日志超 `1 MiB` 自动截断。

## 快速启用与管理（macOS 14+，需安装 Xcode Command Line Tools `swiftc`）

```bash
# 一键编译、请求提醒事项授权、创建「Pulse待办」iCloud 列表并安装 20 秒后台 LaunchAgent
python3 manage.py reminders enable

# 查看当前同步状态（纯只读，不触发任何权限弹窗）
python3 manage.py reminders status

# 立即手动执行一轮双向同步（或 --dry-run 只读预演）
python3 manage.py reminders sync
python3 manage.py reminders dry-run

# 停用后台定时同步（保留现有待办与 iCloud 提醒数据）
python3 manage.py reminders disable
```
