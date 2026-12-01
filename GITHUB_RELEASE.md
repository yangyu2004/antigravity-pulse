# Antigravity Pulse v0.9.12

全功能增强状态栏、配额监控、原生界面实时汉化，现正式升级为 **「全局待办事项整理清单（AI + 手动双录入）」**，与 Antigravity `2.34.0–2.36.0` 官方自带的执行步骤卡片彻底互补、零重叠。

## 核心升级 (Highlights)

- **彻底告别聊天区重复步骤卡，升级为全局待办事项整理清单**：
  - 不再往对话消息区注入 `.ag-pulse-inline-chat-host` 步骤卡片（并自动清除旧版残留），去除高频聊天 DOM 扫描，运行更轻量。
  - 底栏胶囊与弹窗全新改版为跨窗口共享的**待办整理面板**：支持手动录入、优先级（高/普通/低）、分组整理、行内编辑、勾选完成、按状态/分组/AI 来源筛选与一键清理已完成。
- **AI + 手动双录入闭环**：
  - 新增 `compat/todos.mjs`（原子落盘 + 文件锁 + 外部改动实时热加载）与 `compat/todo-cli.py` / `manage.py todo`（`add`/`list`/`sync`/`done`/`undone`/`remove`/`clear-done`）。
  - 弹窗底部提供「✦ 整理当前对话」快捷入口（有草稿时拒绝覆盖），配合内置 `rules/AGENTS.md` 可让 AI 自动按标题去重整理并同步进全局清单。
- **三语支持与 2.36.0 实机适配**：
  - 补全简中/繁中/英文待办词条，已在 macOS Antigravity `2.36.0` 实机验证。

## 安装与升级 (Install / Update)

- **Antigravity 桌面端**：已安装 `v0.9.2+` 的用户将自动后台静默升级到 `v0.9.12`；`2.33.0+` 用户请使用 `Antigravity (Pulse)` 启动器或 `python3 manage.py launch --restart`。
- **独立版 Antigravity IDE**：通过 **Install from VSIX…** 安装 `antigrative-dashboard-ide-0.9.12.vsix`。
