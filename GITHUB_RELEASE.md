# Antigravity Pulse v0.13.0

新增 **macOS 苹果系统「提醒事项（Apple Reminders）」iCloud 三路双向同步**：把 Antigravity Pulse 共享黑板上的待办实时同步到 Mac / iPhone / iPad / Apple Watch 的「提醒事项」`Pulse待办` 列表，手机或手表上随手打勾、新建提醒，20 秒内自动回到反重力黑板。

## 核心亮点 (Highlights)

- **Apple Reminders ↔ Pulse 三路双向同步（macOS 14+）**：
  - **Pulse → 提醒事项**：自动同步未完成任务的标题、`[阻塞]` / `[待验收]` 前缀、备注与最新汇报、计划日期（纯日期组件不响闹钟）、高/中/低优先级以及完成/删除状态；首次启用自动跳过历史旧完成项。
  - **iPhone / Apple Watch / Mac 提醒事项 → Pulse**：在 `Pulse待办` 列表中打勾完成、取消完成或直接新建待办，自动通过 `todo-cli.py` 回写到 Pulse 黑板（默认归入 `提醒事项` 分组），并保留你在提醒事项备注中手写追加的内容。
- **单列表硬隔离 + 独立 `.app` TCC 权限链 + 防误删熔断**：
  - 原生 Swift `EventKit` 辅助程序在底层硬锁定仅允许访问 `Pulse待办` 列表，绝不触碰任何其他个人提醒列表。
  - 删除与完成态变更强制校验唯一 `[pulse:<id>]` 锚点，单轮待删 `>= 10` 条自动触发 `mass_delete_blocked` 熔断；状态与日志均以 `0600` 私密权限原子落盘。
- **一键启用与状态管理**：
  - 新增 `python3 manage.py reminders enable | status | sync | dry-run | disable` 命令，随插件安装与后台自动更新同步下发至 `compat/reminders-sync/`；已在 macOS Antigravity `2.43.0` 实机验证并通过 33 项双向同步回归单测。

## 安装与升级 (Install / Update)

- **Antigravity 桌面端**：已安装 `v0.9.2+` 的用户将自动后台静默升级到 `v0.13.0`；启用苹果提醒事项同步可在仓库或插件目录运行 `python3 manage.py reminders enable`（或 `bash ~/.gemini/config/plugins/antigravity-pulse/compat/reminders-sync/scripts/authorize_and_enable.sh`）。
- **独立版 Antigravity IDE**：通过 **Install from VSIX…** 安装 `antigrative-dashboard-ide-0.13.0.vsix`。
