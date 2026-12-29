# Antigravity Pulse v0.14.1

将右侧原生共享任务黑板升级为**「三级自治分流 · 机械验真门禁 · 3 次失败熔断 · 验收自动归档 · 逻辑删除回收站与一键撤销」**完整闭环引擎（已实机适配 Antigravity `2.43.1`）。

## 核心亮点 (Highlights)

- **逻辑删除回收站 + 6 秒悬浮一键撤销 + 无损恢复（`v0.14.1`）**：
  - 面板点击 `×` 或运行 `todo-cli.py remove <id>` 默认均为**逻辑删除**（移入独立 `trash` 回收站，默认保留最近 100 条任务及全部汇报记录、分级、备注与计划日期，自动与活跃列表及苹果「提醒事项」隔离）。
  - 删除后右侧面板底部弹出 6 秒 **`已移入回收站 · ↩ 撤销`** 胶囊；筛选栏动态出现 **`回收站 (N)`** 标签页（支持单条 `↩ 恢复`、`彻底删除` 与一键 `清空回收站`），CLI 同步新增 `restore <id>` 与 `trash [--purge <id>|--empty]`。
- **三级自治分级 + 机械验真门禁 + 3 次失败自动熔断（`v0.14.0`）**：
  - 新增任务级自治分级 `tier`（`auto` ⚡自主 / `verify` 🛡验真 / `human` 👤拍板）与 `verifyCmd` Shell 验真门禁。
  - 执行子对话调用 `report <id> --status done` 时自动在剥离宿主敏感环境变量的独立进程组中运行 `verifyCmd`：验真通过才放行完工（`human` 级自动转入 `review` 待人工拍板）；验真失败以退出码 `2` 返回脱敏报错驱动自修复，连续失败达 `maxRetries`（默认 `3` 次）自动熔断转为 `blocked` 并告警总控。
- **跨项目派发 `projectId` 自动继承 + 一键验收归档子对话 + 生命周期闭环守卫（`v0.14.0`）**：
  - `dispatch` 新建专项子对话时自动继承总控（或发起会话）的 `projectId`，消除 `--notify-coordinator` 跨项目反向唤醒的 `PermissionDenied` 问题。
  - 新增 `todo-cli.py accept <id> [--archive]`、待验收卡片 `✓ 验收归档` 按钮与工具栏 `⚡ 派发自主 (N)` 批量派发入口；`Stop` 生命周期钩子对领有进行中任务却未 `report` 即收尾的子对话自动触发单次闭环提醒。

## 安装与升级 (Install / Update)

- **Antigravity 桌面端**：已安装 `v0.9.2+` 的用户将自动后台静默升级到 `v0.14.1`；也可在仓库目录运行 `git pull && python3 manage.py install`。
- **独立版 Antigravity IDE**：通过 **Install from VSIX…** 安装 `antigrative-dashboard-ide-0.14.1.vsix`。
