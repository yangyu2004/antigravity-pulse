# Antigravity Pulse v0.10.0

重磅升级：将 Antigravity 原生右侧标签页打造成类蜂群模式的 **「共享任务黑板（总控跨对话派发 + 实时运行态 + 进度回报 + 一键跳转）」**，**零调试端口依赖**，官方客户端自动更新重启后永不消失；顶部常驻精简指标条，并可一键切换完整指标详情。

## 核心亮点 (Highlights)

- **右侧原生共享黑板（彻底告别“更新后插件消失”）**：
  - 基于官方 `SIDECAR_UI_ENTRYPOINT_AUX_PANE` 渲染，不依赖 `--remote-debugging-port`，无论 Antigravity 更新到 `2.37.0` 还是后续版本均常驻可用。
  - 顶部常驻精简 `TPS / 缓存 / 上下文 / 5h / 周` 指标条，可随时切入「指标详情」查看完整统计；使用 `Antigravity (Pulse)` 启动时底栏浮条与全界面汉化照常共存并共享同一份黑板数据。
- **总控跨对话派发与回传闭环**：
  - 支持指定任意对话为 **总控对话**，查看本地全部对话实时状态（运行中绿点 / 空闲）。
  - 支持在右侧黑板或总控对话中，将待办**指派并直接派发给已有具体对话**（`agentapi send-message`）或**一键新建专项对话**（`CreateConversation`），派发消息自动携带任务 ID 与汇报命令。
  - 执行对话调用 `todo-cli.py report <id> --status done|review|blocked --message "..." --notify-coordinator` 即可写回共享黑板状态、记录动态流并反向通知总控验收。
  - 支持在总控栏、任务卡片与黑板动态流中**一键跳转目标对话**（`window.sidecar.ui.toggleConversation`），并支持一键把黑板摘要同步给总控对话。
- **安全与体验加固**：
  - Node Sidecar 与 Python CLI 全链路强制 loopback-only 校验、禁用代理与 3xx 重定向、CLI 参数防注入（`--title=` + `--` + `shell=False`），补齐深浅双主题高对比度适配与窄栏零溢出排版。

## 安装与升级 (Install / Update)

- **Antigravity 桌面端**：已安装 `v0.9.2+` 的用户将自动后台静默升级到 `v0.10.0`；本地仓库可执行 `python3 manage.py install` 立即升级，并在右侧插件栏打开 **Antigravity Pulse** 标签页（或在对话中点击 `Antigravity Pulse` 侧栏入口）。
- **独立版 Antigravity IDE**：通过 **Install from VSIX…** 安装 `antigrative-dashboard-ide-0.10.0.vsix`。
