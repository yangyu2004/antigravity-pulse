# Changelog

## 0.14.1 — 2026-12-28

- **删除升级为逻辑删除（`trash` 回收站 + 6 秒悬浮一键撤销 + `restore` 无损恢复）**：
  - `compat/todos.mjs` 与 `compat/todo-cli.py` 在保持 `schema: 1` 向下兼容的前提下新增顶层 `trash` 回收站（默认保留最近 100 条被删任务及其完整汇报记录、分级、备注与计划日期，自动与 `items` 隔离，不污染活跃上限与苹果「提醒事项」列表）：
    - 面板点击 `×` 或执行 `todo-cli.py remove <id>` 默认均为**逻辑删除**（移入 `trash`）；
    - 右侧面板删除后底部弹出 6 秒可点击的 **`已移入回收站 · ↩ 撤销`** 胶囊；筛选栏动态出现 **`回收站 (N)`** 标签页（跨所有日期与未排期统一展示被删项，支持单条 `↩ 恢复`、`彻底删除` 与一键 `清空回收站`）；
    - CLI 新增 `todo-cli.py restore <id>`（支持唯一前缀无损恢复）与 `todo-cli.py trash [--purge <id>|--empty]`。

## 0.14.0 — 2026-12-28

- **共享任务黑板升级为「自主执行 · 自动验真门禁 · 3 次失败熔断 · 验收归档」闭环引擎**：
  - **三级自治分流与机械验真门禁（`compat/todos.mjs` & `compat/todo-cli.py`，保持 `schema: 1` 100% 向下兼容）**：
    - 新增任务级可选字段 `tier`（`auto` ⚡自主 / `verify` 🛡验真 / `human` 👤拍板）、`verifyCmd`（确定性 Shell 验真命令）、`maxRetries`（默认 `3` 次）、`retryCount` 与脱敏 `lastVerify` 记录。
    - `todo-cli.py` 新增 `verify <id>` 独立验真子命令；升级 `report <id> --status done` 在落盘前自动在剥离宿主敏感环境变量的独立进程组中执行 `verifyCmd`：验真通过（`exit 0`）才放行完成（`human` 级自动卡在 `review` 待人工拍板）；验真失败（`exit != 0`）拒绝口头报完工并以退出码 `2` 返回脱敏报错驱动执行对话自修复，连续失败达 `maxRetries`（默认 3 次）自动触发熔断转为 `blocked` 并告警总控对话。
  - **修复跨项目派发 `PermissionDenied` + 一键批量派发自主项 + 一键验收归档子对话（`sidecars/panel/conversations.mjs` & `main.mjs`）**：
    - `dispatch` 新建专项子对话时自动向 `ConversationService/GetConversation` 查询并继承总控（或发起会话）的 `projectId`，彻底打通执行子对话 `--notify-coordinator` 反向唤醒总控的跨会话权限闭环。
    - 新增 `todo-cli.py accept <id> [--archive]` 与 `/api/board/accept` 接口：一键将 `review` 任务验收完成并通过 `ConversationService/UpdateConversation` 自动归档已完成使命的执行子对话；新增 `/api/board/dispatch-auto` 批量派发待分配自主项。
  - **原生生命周期守卫（`hooks/lifecycle-hook.js`）与右侧栏面板升级（`index.html` / `app.js` / `styles.css` / `i18n.cjs`）**：
    - `Stop` 钩子严格遵循宿主 `hooks.json` 协议（`fullyIdle !== false` 且 `!continuationActive`），对领有进行中黑板任务却未执行 `report` 即收尾的子对话自动触发单次闭环提醒；`PreToolUse` 支持在 `settings.json` 的 `guardrails` 中按需开启总控纯路由防越权（`coordinatorPureRouter`）、多行/引号感知的命令拦截规则与临时交接文件无痕收尾检查。
    - 右侧共享黑板新增自治分级选择与徽章、编辑抽屉 `verifyCmd` 配置、验真状态角标（`✓ 已验真` / `✗ 验真 n/3` / `⚙ 门禁`）、待验收卡片 `✓ 验收归档` 按钮与工具栏 `⚡ 派发自主 (N)` 按钮，同步补齐简/繁/英三语词条。

## 0.13.0 — 2026-12-23

- **新增 macOS 苹果「提醒事项（Apple Reminders）」iCloud 三路双向同步引擎（`compat/reminders-sync/` & `manage.py reminders`）**：
  - **独立 EventKit 辅助应用（`helper/main.swift`）与单列表硬隔离锁**：原生 Swift `EventKit` 编译为无 Dock 图标应用 `PulseRemindersSync.app`（`LSUIElement`），在底层强校验目标列表标题必须为 `Pulse待办`（跨其他个人提醒列表的读、写、删请求一律以 `calendar_guard_failed` 拒绝）；直接由 `.app` 承接 `launchd` 每 20 秒后台调度，保证 macOS 14+ `NSRemindersFullAccessUsageDescription` TCC 权限责任链稳定不掉权。
  - **三路（3-Way Merge）双向打勾与元数据同步（`sync_engine.py`）**：
    - **Pulse → 提醒事项**：自动同步未完成待办标题、`[阻塞]`/`[待验收]` 状态前缀、备注与最新汇报、纯日期 `YYYY-MM-DD`（不附加闹钟打扰）、高/普通/低优先级映射、完成状态及删除（首次启用自动跳过历史已归档项）。
    - **提醒事项 → Pulse**：在 iPhone / iPad / Apple Watch / Mac「提醒事项」的 `Pulse待办` 列表中勾选完成、取消勾选或直接新建提醒，20 秒内经官方 `compat/todo-cli.py` 自动同步回 Pulse 共享黑板并回填唯一 `[pulse:<id>]` 锚点，同时保留用户在提醒事项备注中手写追加的自定义行。
    - **防误删与熔断保护**：删除与状态改写强制核对唯一精确锚点 `[pulse:<id>]`；单轮删除达到 10 条自动触发 `mass_delete_blocked` 熔断；同步状态与日志全程 `0600` / `0700` 原子落盘、`fcntl.flock` 防重入与 1 MiB 自动滚动截断。
  - **一键生命周期管理与 33 项离线回归单测**：`manage.py` 新增 `python3 manage.py reminders <enable|status|sync|dry-run|disable>` 子命令（自动兼容并复用本机已授权的 LaunchAgent 标签）；新增 `tests/test_reminders_sync.py` 覆盖首次同步、双向打勾、并发冲突合并、锚点防劫持与批量误删熔断等 33 项单测；已在 macOS Antigravity `2.43.0` 实机验证。

## 0.12.1 — 2026-12-15

- 共享黑板派发前核对任务状态和目标对话。发送过程中收到完成汇报或重新指派时，面板和 CLI 保留最新状态，并记录本次派发。
- 手动刷新保留编辑、派发和汇报抽屉里的草稿与选区。黑板和指标分别渲染，任务版本和日期均未变时省去重复传输任务列表。
- 恢复已完成任务也遵守 200 条活跃任务上限。恢复已有任务不会淘汰其他归档。
- 后台整理标题时保护安装前的长提问标题，保留旧占位标题的修复流程。
- IDE 新对话显示“尚无请求”，轮询时跳过未变化的分组名称。布局测试等待弹窗入场动画结束后再测量。
- 底栏点击固定卡片，点击外部关闭。从用量窗口返回时焦点回到缓存按钮。未手动指定额度组时优先匹配输入框已选模型，避免切换后仍显示上次请求的额度。

## 0.12.0 — 2026-12-10

- **适配 Antigravity `2.39.0` 桌面端新特性与界面变更**：
  - **右侧原生 Tab 动态角标标题（`window.sidecar.ui.setTabTitle`）**：联动 `2.39.0` 新增 Sidecar SDK 接口，按优先级实时在右侧栏标签上展示 `Pulse · ⚠延期 N`、`Pulse · 今日 N`、`Pulse · 今日 ✓` 或 `Pulse (N)`，无需点开面板即可一眼看到当日清零或延期状态。
  - **Gemini 4 模型族与新档位归一化**：`sidecars/panel/context.mjs` 新增对 `Gemini 4 Argon / Carbon / Hydrogen / Neon`（含 `-trial` 与 `(XHigh)` 推理强度）及 `gemini-3.8-flash-tiered` 的显示名标准化，同时严格保持未公开验证的 Gemini 4 官方容量参考为 `null`，仅采信宿主上报的 `maxContextTokens`。
  - **12 月节日雪花蒙层避让与 `2.39.0` 新增词条全量汉化**：`compat/inline-widget.cjs` 在输入框密度测算中自动忽略 `[data-testid^="holiday-"]` 雪花/冰霜装饰层，防止底栏误判碰撞收缩；`compat/host-i18n.cjs` 补齐 `Overview`（概览面板）、`Customize Sections`、`Files` / `Terminal` / `Subagents`、`hide snow` / `Hide Seasonal Touches`、新版 `/btw` 模型选择器提示、`Turbo` 权限预设、秒级相对时间（`5s ago`）与轮数统计（`5 turns`）简繁汉化。
- **基于真实高频日常使用的 4 项痛点治理与体验升级**：
  - **彻底清理已完成任务的「僵尸分组」胶囊**：`compat/todos.mjs` 将活跃分组（`groups`，按未完成数降序）与归档分组（`doneGroups`）分离；右侧黑板与底栏弹窗在查看未完成任务时仅展示仍有待办的活跃分组并附带计数（如 `神笔运维 (3)`），消除大量 0 待办历史分组挤占筛选栏的问题。
  - **已完成历史自动滚动淘汰 + 按天数归档清理 + CDP 99% 增量轮询减负**：总容量上限提升至 `300` 条（活跃上限 `200` 条），满 `300` 条时自动滚动淘汰最早的已完成归档项，彻底避免日常累积触发 `Todo list is full`；`clearCompleted` 与 `todo-cli.py clear-done` 新增 `--keep-days <N>` / `--before <YYYY-MM-DD>` 选择性归档；底栏 `getMetrics` 支持 `todosRevision` + `todosToday` 增量比对（未变更仅返回 `{todosUnchanged: true}`，跨零点自动失效重拉）。
  - **黑板日常高频操作提效**：新增全宽实时搜索栏（支持标题 / 分组 / 备注 / 指派会话 / 汇报记录检索与跨日期命中提示）、视图模式记忆（`ag-pulse-board-scope`）、今日未完成卡片一键 `↪ 推到明天` 与编辑抽屉「今天 / 明天 / 清空」快捷日期按钮、以及检测到新一日 `YYYYMMDD【总控】` 会话时的 `⚡ 切换 YYYYMMDD【总控】` 一键换班按钮与下拉框总控置顶排序。
  - **修复中文标题自动重命名卡在 `新建中文对话` 的问题**：`sidecars/panel/title-renamer.mjs` 停止向服务端 `annotations.title` 写入占位符 `新建中文对话`（避免遮蔽宿主自带摘要），将首轮有效提问扫描窗口从 48KB 扩大至 192KB，并在后台按优先级分批自动自愈历史遗留的 `新建中文对话` 会话（不覆盖用户手改中文标题、无饥饿无重复 RPC）。

## 0.11.0 — 2026-12-03

- **右侧共享黑板新增「按日期周视图 + 延期任务加重警示」**：
  - **顶部 7 天周视图日历条（周一～周日）**：支持上周 / 本周 / 下周切换与一键「回今天」，直接展示每天的待办计数、当日全部清零绿勾（`✓`）以及历史未完成天的红点与红字角标（`1!`）；提供「按天 / 本周 / 未排期 / 全部」四视图快捷切换，默认聚焦今日任务与当日完成进度条（`已完成 X/Y` / `当日已清零 ✓`），每天的活互不堆积。
  - **延期任务置顶加重标识与一键改期**：所有本地日历日期早于今天的未完成任务（`dueDate < today`，全程严格采用本地自然日与 DST 免疫的整数日差，杜绝 UTC 零点翻天误判）自动置顶在醒目深红边框预警区（`⚠ 已延期 (N)`），卡片配备 4px 红色左竖条、红底微染、粗红 `⚠ 延期 N 天 · MM/DD` 徽章、单条 `↪ 改到今天` 与批量 `↪ 全部改到今天` 按钮；历史未排期任务保持 `schema: 1` 100% 向下兼容，并可通过「未排期」入口一键排到今天。
  - **后端存储、CLI、总控播报与底栏浮条全链路日期联动**：
    - `compat/todos.mjs` 新增 `dueDate`、`today`、`overdueCount`、`todayActiveCount`、`todayDoneCount`、`unscheduledCount`、`setDueDate`、`rescheduleOverdue`（支持按 ID 子集原子批量改期）及跨午夜零点自动失效缓存机制；`sync` 对已有项忽略空日期仅在显式 `none`/`clear` 时清空。
    - `compat/todo-cli.py` 新增 `add --due`、`dispatch --due`、`reschedule <id>|--all-overdue --due` 及 `list --date|--overdue|--week|--unscheduled`，并在 `board` 输出中置顶警示延期任务；`sidecars/panel/conversations.mjs` 在派发简报与总控摘要中自动标注计划日期与延期天数；`compat/inline-widget.cjs` 同步展示延期红标与日期徽章。
    - 同步更新 `rules/AGENTS.md` 内置规则与三语词条（`zh-CN` / `zh-TW` / `en`），全量通过双主题视觉自检（对比度均达 WCAG AA 4.92:1–8.52:1）与两轮独立代码/界面复审。

## 0.10.0 — 2026-12-02

- **右侧原生 Tab 升级为「共享任务黑板 + 总控跨对话派发」（零调试端口依赖，客户端自动更新永不消失）**：
  - 将 Antigravity 原生右侧栏面板（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）重构为类蜂群模式的**共享黑板**（`共享黑板` / `指标详情` 双视图 + 顶部常驻精简 `TPS / 缓存 / 上下文 / 5h / 周` 指标条），即使客户端更新重启后未开启 `--remote-debugging-port` 也能 100% 独立运行；有调试端口时底栏浮条与全界面汉化照常共存并共享同一份黑板数据。
  - **总控与跨对话派发闭环**：
    - `compat/todos.mjs` 与 `compat/todo-cli.py` 在保持 `schema: 1` 向下兼容前提下，扩展 `coordinator`（总控对话）、五态流转（`todo`/`in_progress`/`review`/`blocked`/`done`）、`assigneeConversationId`/`assigneeTitle`、`dispatchedAt`/`dispatchCount`、`reports[]` 汇报记录与 `events[]` 黑板动态流。
    - 新增 `sidecars/panel/conversations.mjs`（回环严格校验 `ConversationService` + `agentapi send-message` 异步桥接），提供 `/api/board`、`/api/conversations`、`/api/board/dispatch`、`/api/board/report`、`/api/board/digest` 接口。
    - `compat/todo-cli.py` 新增 `board`、`conversations`、`coordinator`、`assign`、`dispatch`（支持派给已有对话或一键新建专项对话，自动附带汇报命令）、`report --notify-coordinator`（更新黑板并反向唤醒总控对话），且绕过系统/环境变量代理与重定向。
    - 右侧黑板支持一键将当前对话设为总控、选择已有对话或新建专项对话派发任务、查看各对话实时运行态绿点、点击卡片或动态流一键跳转目标对话（`window.sidecar.ui.toggleConversation`）、记录进展/验收并同步摘要给总控。
  - 同步更新 `rules/AGENTS.md` 内置规则，让总控对话与执行对话开箱即具备完整黑板读写、派活与回报能力；已在 macOS Antigravity `2.37.0` 实机验证。

## 0.9.13 — 2026-12-02

- **修复待办弹窗「✦ 整理当前对话」在 Antigravity `2.36.0` 下无法自动发送提取指令的根因**：
  - 根因定位：Antigravity `2.36.0` 的语音备忘按钮带有 `data-tooltip-id="input-send-button-record-tooltip"` 且在 DOM 顺序中位于真正的发送按钮 `[data-testid="send-button"]` 之前，导致旧版逗号分隔的单个 `querySelector` 按 DOM 顺序误点了「录制语音备忘」而非「发送消息」。
  - `compat/inline-widget.cjs` 新增按严格优先级查找并隔离当前输入盒的 `findExtractSendButton()`，显式排除 `record`/`voice`/`mic`/`cancel`/`stop` 及「录制/语音/取消/停止」按钮，并支持 `host-i18n` 繁体「發送」与不区分大小写的 `send` `aria-label` 回退。
  - 加固 `triggerExtractFromChat()` 提交流程：新增 `ClipboardEvent('paste')` 回退与 NBSP/零宽字符归一化校验（避免 Lexical 字符变形导致重复粘贴）、最多 240ms 轮询等待 React 启用发送按钮（兼容生成中排队发送）、内置完整 `todo-cli.py sync --source ai --json` 参数示例（旧会话无需依赖规则也能一次写入）、全程异常恢复与切会话中止保护；若极端情况下无发送按钮且 `Enter` 未提交，则诚实提示「已填入输入框，请按回车发送」而非误报已发送。
  - `compat/i18n.cjs` 补齐三语 `todoExtractFilled` 词条；`sidecars/panel/tests/side-question-card.test.mjs` 新增 Antigravity `2.36.0` DOM 顺序、异步轮询、NBSP 归一化、嵌套子代理隔离、繁体回退与异常恢复回归测试。

## 0.9.12 — 2026-12-01

- **产品定位升级：移除聊天区步骤卡片，改造为「全局待办事项整理清单（AI + 手动双录入）」**：
  - 将实时执行步骤交还 Antigravity 官方原生 `update_steps` 卡片，彻底停止在对话消息区注入 `.ag-pulse-inline-chat-host` 并自动清理历史残留节点，同时去除每 600ms 的高频聊天树运行态 DOM 扫描。
  - 新增跨进程并发安全的全局待办存储引擎 `compat/todos.mjs`（原子落盘 `0o600`、文件锁、基于 `stat` 的外部写入秒级热加载、按优先级与时间自动排序、按归一化标题去重批量同步）及零依赖 CLI `compat/todo-cli.py`（同时接入 `manage.py todo` 子命令）。
  - 将底栏原任务进度胶囊与悬浮卡全面改版为 `#todo-chip` / `#todos-card`：支持手动添加、高/普通/低优先级切换、分组标签与自动补全、双击行内编辑、勾选完成、按状态/分组/AI 来源筛选、一键清理已完成及安全的「✦ 整理当前对话」快捷触发（草稿保护不覆盖）。
  - `compat/runtime-ui.mjs` 与 `sidecars/panel/main.mjs` 新增 `todos` 桥接协议及 `/api/todos` 接口；`compat/i18n.cjs` 补全简中/繁中/英文待办词条；`rules/AGENTS.md` 同步 AI 写入全局待办的 CLI 约定。
  - 兼容 `Antigravity 2.36.0`，并保持 IDE 扩展在未启用待办快照时胶囊自动隐藏、布局零回归。

## 0.9.11 — 2026-11-25

- **原生联动 Antigravity `2.34.0+` 官方 `update_steps` 步骤卡片（彻底消除双卡片重影）**：
  - `sidecars/panel/task-monitor.mjs` 新增 `parseOfficialSteps()`，直接从 `transcript.jsonl` 解析官方 `update_steps`（`pending`/`in_progress`/`done`/`skipped`/`failed`）与 `update_focus`，同步驱动底部进度百分比胶囊、实时状态文案与卡死监控，并将 `update_steps`/`update_focus` 从工具步骤时间线过滤（不再生成 `调用工具 update_steps` 噪音）。
  - `compat/inline-widget.cjs` 新增 `hasOfficialStepPlan()`：检测到回复气泡内已有官方 `[data-testid="step-plan"]` / `[data-testid="step-plan-chip"]`（或 `tp.hasNativeStepPlan`）时自动避让隐藏插件自绘卡片；仅当发生卡死预警时弹出精简单行 `⚠️ … ⚡ 重新调起` 唤醒横幅（隐藏重复步骤列表），在无官方步骤卡的旧版本或纯工具流场景中继续按需兜底渲染。
- **更新 `rules/AGENTS.md` 与产品文档定位**：
  - 废除每次多步任务手写 `scratch/task_steps.json` 的规则要求，改为优先使用官方原生 `update_steps` / `update_focus`，保留三段式对话节奏与简明中文 `toolSummary` 规范（后端仍向后兼容读取历史 `task_steps.json`）。
- **补齐官方新步骤卡片与进度时间线汉化**：
  - `compat/host-i18n.cjs` 补充 `Not started`、`In progress`、`Done`、`Skipped`、`Failed`、`Task not found`、`Hide/Show plan`，以及 `N/M steps · F failed · S skipped`、`Plan, N of M steps done`、`Worked for Xs · N updates`、`N updates` 等动态正则词条。
- **包含安全加固与稳定性修复（`1f7ac6d`）**：
  - 合并本地已完成的安全边界加固、监控/用量统计稳定性优化及对话卡片防闪烁修复，并补充回归测试。

## 0.9.10 — 2026-11-22

- **紧急适配 Antigravity `2.34.0+` 移除命令行 `--csrf_token` 导致全指标离线的问题**：
  - Antigravity `2.34.0` 安全加固后不再通过 `language_server` 启动参数暴露 `--csrf_token`，导致插件本地发现失败并显示「当前版本未提供可用的本地检测凭据」、底部状态栏离线（吞吐率/缓存/上下文/配额/用量与中文自动重命名全部停摆）。
  - 在 `sidecars/panel/client.mjs` 新增 `endpointFromEnv()`，支持优先读取官方 Sidecar 注入的 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`（严格限制回环 HTTP 且仅在唯一运行中的 `--standalone` 进程确实监听该端口时采信，保留 `<= 2.33.0` 命令行凭据优先并杜绝跨代混用）。
- **适配 `2.34.0` 渲染层控件与新增界面汉化**：
  - 在 `compat/inline-widget.cjs` 的输入区探测补齐 `[data-testid="input-send-button"]`、`[data-testid="input-stop-button"]` 与 `[data-testid="input-cancel-button"]`。
  - 在 `compat/host-i18n.cjs` 补充 `2.34.0` 新增界面词条（`N files changed`、`Review`、`Response actions`、`Breadcrumb`）并统一「审核」译名与修复漏翻。
- **跨平台安装即自动生成一键调试启动器（macOS / Windows / Linux）**：
  - `manage.py install` 现自动调用 `install_launcher()` 创建带 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1` 的桌面快捷启动器（新增 Windows 桌面 / OneDrive 桌面 / 开始菜单 `.lnk` 快捷方式生成，参数全部经环境变量传入 PowerShell COM 并设 30s 超时保护），卸载时同步清理。
  - 更新 `COMPATIBILITY.md` 与 `README.md` 记录 Antigravity `2.34.0`（Electron `44.9.1` / Chromium `152.0.7977.167`）实机验证结果。

## 0.9.9 — 2026-11-18

- **修复开启新轮对话或切换空会话时上一条回答仍残留未完成卡片的 Bug**：
  - 在 `compat/inline-widget.cjs` 新增 `isCardHostUnfinished()` 与 `pruneSupersededCards()`，当新回复挂载（含底部显示 `Working`、`showInlineCard: false` 或轮次 `turnStepIdx` 已切换）时，自动清理早期回答上尚未完成的 `.ag-pulse-inline-chat-host` 卡片（保留已全部 `completed` 的历史复盘卡片）。
  - 修复空白新会话（无 `data-cascade-id`）以及 `taskProgress === null` 或 `!lastResponse` 时未调用 `clearCardInScope(scope)` 导致旧卡片残留的边界问题。
- **修复上一轮提前排队消息导致新一轮计时与旧 `task_steps.json` 串联的 Bug**：
  - 修复 `sidecars/panel/task-monitor.mjs` 中 `USER_INPUT` 的时间下界判定：若已存在上一轮（`turnStepIdx >= 0`），提前排队输入（`created_at` 早于上一轮结束时间）的 `turnStartMs` 将钳位至 `prevTurnEndMs`（且不早于 `lastGrowthMs`），防止误继承上一轮的 `task_steps.json` 并保证耗时从新轮实际开始归零计时。

## 0.9.8 — 2026-11-18

- **适配 Antigravity 2.33.0+ 默认关闭 CDP 调试端口的变更**：
  - 核查确认 Antigravity `2.33.0` 移除了默认 `--remote-debugging-port=0` 并在启动时主动清理 `DevToolsActivePort`（需显式传入 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1` 才能启用内嵌状态栏、步骤卡片与界面汉化；渲染层 `/main.js` 关键 DOM 标识在 `2.33.0` 保持兼容）。
  - 优化 `compat/runtime-ui.mjs` 对 `DevToolsActivePort` 缺失（`ENOENT`）的诊断提示与日志节流，避免每 3 秒向 `sidecar.log` 刷屏报错，并在 `manage.py status` 新增 `debugPortActive` 字段。
  - 新增 `python3 manage.py launch [--restart]` 一键带调试端口启动/重启客户端，以及 `python3 manage.py install-launcher` 创建用户级快捷启动器（macOS `~/Applications/Antigravity (Pulse).app` / Linux `.desktop`），全程不修改 `app.asar` 或应用签名。
- **修复 `/btw`（Side Question）分支对话中 Claude 风格步骤卡片不显示的 Bug**：
  - 修复 `compat/inline-widget.cjs` 未识别 `[data-testid="side-question-tab-conversation"]` 兄弟结构、把 `hideModelSelector: true` 的 `/btw` 对话误当成只读子代理标签跳过卡片渲染、以及在无模型选择器/无静态徽章的全屏 `/btw` 视图中因无法挂载底部状态条而连带放弃卡片轮询的问题。
  - `compat/runtime-ui.mjs`、`sidecars/panel/main.mjs` 与 `compat/inline-widget.cjs` 新增 `extraConversationIds` / `auxTaskProgress` 双栏同步机制：主对话保持焦点时，右侧 `/btw` 分栏仍独立渲染并实时刷新自己的步骤卡片；`compat/host-i18n.cjs` 同步放行 `[data-testid="side-question-origin"]` 翻译。

## 0.9.7 — 2026-11-17

- 新增非侵入式宿主界面汉化引擎（`compat/host-i18n.cjs`）：复用插件现有 CDP 运行时注入通道动态翻译 Antigravity 2.32.1 桌面端及 IDE 原生英文 UI（侧边栏、设置页、权限预设、弹窗、计时文本与动态占位符等 600+ 词条及动态正则），全程不修改 `app.asar`，避免触发客户端完整性校验。
- 汉化开关与插件语言偏好自动联动：切换至简体中文（`zh-CN`）或繁体中文（`zh-TW`，支持实时简繁转换）时启用宿主界面汉化，切换回英文（`en`）或注销面板时基于 `WeakMap` 原始值缓存无损还原客户端原生英文文本。
- 安全区域精准隔离：自动跳过插件自身 DOM、代码块（`pre`/`code`/`.monaco-editor`/`.xterm`）、消息正文（`.prose`/`.markdown`/`[data-testid="user-message"]`）与模型选择器标题（`[data-testid="model-selector-trigger"]`），保持模型配额分组与取消/后台任务状态识别稳定不受影响。
- 独立 IDE VSIX（`ide/main.mjs`、`ide/package.py`）与发布校验脚本（`tools/publish-release.py`）同步打包并校验 `compat/host-i18n.cjs`。

## 0.9.6 — 2026-11-16

- **修复定时器条件取消 / 任务清空后仍显示「后台任务运行中」的 Bug**：
  - 修复 `sidecars/panel/task-monitor.mjs` 未清除因 `TimerCondition` 被宿主静默取消的 `schedule` 定时器任务、以及未识别 `manage_task(list)` 返回 `No background tasks are currently running.` 导致看板卡在 `后台任务运行中 (task-xxx)` 的问题。
  - 区分 `Timer:` / `Cron:` 定时器与实际命令后台任务（支持超时过期与 `Stop + DOM 无任务` 自动清理），并将 `inline-widget.cjs` DOM 扫描扩展至最近 8 条响应。

## 0.9.5 — 2026-11-16

- **修复后台异步任务仍在运行（`1 task running`）时任务看板误判为全部完成的 Bug**：
  - 在 `compat/inline-widget.cjs` 中新增对宿主 DOM 底部 `1 task running` / `N tasks running` / `个任务运行中` 状态条的实时扫描，通过 `domRunningTasks` 经 `runtime-ui.mjs` 与 `main.mjs` 传入 `TaskMonitor`。
  - 在 `sidecars/panel/task-monitor.mjs` 中新增对 `transcript.jsonl` 异步后台任务（`Tool is running as a background task with task id: ...` 启动、`Task id "..." finished` / `manage_task kill` / `[Notice]` 停止）的跨轮次追踪；只要仍有后台任务在执行，状态保持为 `running`、追加运行中后台任务步骤且进度保持 `< 100%`，并采用 30 分钟长任务阈值避免 3 分钟误报卡死。

## 0.9.4 — 2026-11-16

- **修复已完成对话误判卡死与展示距上次完成秒数的 Bug**：
  - 修复 `sidecars/panel/task-monitor.mjs` 在旧对话已完成后（如几天前已完成）新发起追问、或打开带 `[Notice]` 系统通知 / 遗留钩子的已完成会话时，`pendingNewUserTurn` 未及时触发或 `!cascadeState` 误把 `{ selfStatus: null }` 当作非空状态，导致把上一轮已完成步骤与「距上次完成时间（如数十万秒）」误判为当前轮卡死倒计时的问题。
  - 新增 `pendingTurnAnchors` 新轮起始时间锚点，确保新发起回合秒级归零计时并忽略旧轮步骤；将 `Stop (fullyIdle)` 与宿主 `[Notice]` 系统消息纳入完成态判定。
  - 修复 `compat/inline-widget.cjs` 的 `syncOptimisticRunningState()`，在乐观切换为运行态时重置 `showInlineCard` 并递增 `turnStepIdx`，避免将上一轮已完成卡片冻结挂载进新气泡的 `Working` 状态。

## 0.9.3 — 2026-11-15

- **Antigravity 2.32.1 客户端适配**：全面验证在 macOS 最新版 Antigravity 桌面客户端（v2.32.1，Electron 26.5.0，Chromium 152.0.7977.167）下的运行表现。CDP loopback 注入通道、状态栏全指标监控、Claude 风格只读步骤卡片、90+ 历史会话恢复及防卡死唤醒机制均实机验证通过。
- **后台自动更新 Sidecar 重载修复**：修复 `compat/auto-updater.py` 中 `reload_idle_sidecar()` 在 macOS 宿主下无法正确识别 Sidecar 进程的问题。重构为优先读取 `~/.gemini/antigravity/sidecar_data/antigravity-pulse/panel/data/active-sidecar.json` 中的权威 PID，校验当前用户权限及 Sidecar 运行特征后发送 `SIGTERM` 触发平滑重启，并保留多模式进程扫描作为兜底。
- **诊断脚本跨平台适配**：修复 `tools/check-live-runtime.mjs` 硬编码 Windows `AppData/Roaming` 路径的缺陷，统一引入 `compat/platform.mjs` 中的 `platformPaths().profile` 动态获取环境配置目录。
- **文档与矩阵更新**：更新 `COMPATIBILITY.md` 兼容性矩阵，记录 Antigravity 2.32.1 实机验收详情。

## 0.9.2 — 2026-11-15

- **锁定 Claude 风格任务看板为纯 AI 实时驱动（只读）**：彻底移除对话气泡内嵌步骤看板与进度弹窗看板的用户点击切换状态交互及 `customSteps` 覆盖逻辑，步骤进度 100% 由 AI 实时执行（`task_steps.json`、`transcript.jsonl`、生命周期钩子与子代理运行态）驱动，杜绝误触篡改与进度冻结。
- **默认开启的后台静默自动更新系统**：新增常驻 Sidecar 自动检测/升级（`AppUpdater.startAutoUpdate`）与跨平台独立自动更新程序（`compat/auto-updater.py` + 系统定时任务 + 生命周期空闲触发），自动完成 SHA-256 校验、完整运行时（含 `hooks`/`rules`）原子替换，并在 AI 空闲时无感热重载。
- **子代理 / Swarm 看板等待防误报与唤醒二次确认**：修复 `swarm_wait` 看板等待误报卡死问题；正常生成期间点击 `⚡ 重新调起` 需二次确认，防止误中止正在运行的回复；优化超长原始 Prompt 标题自动精炼。

## 0.8.14 — 2026-10-30

- Fix [#24](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/24): resolve a sidebar subagent from its local conversation area and composer instead of falling back to the main page's conversation. Focus changes refresh the selected agent promptly; unavailable or ambiguous local identities do not borrow the parent's statistics.
- Keep inline requests with unresolved conversation identity quota-only, avoiding unnecessary reads of the latest conversation. Standalone panel selection and account-wide quotas retain their existing behavior.

## 0.8.13 — 2026-10-30

- Fix [#23](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/23): support relocated user directories such as a Windows `.gemini` junction, including the physical module path supplied by Node. Bind install and recovery operations to validated physical directories while continuing to reject linked plugin roots and runtime entries.
- Distinguish local installation-path failures from package verification in English, Simplified Chinese and Traditional Chinese. Expired update plans request a fresh check, and an uncertain worker result no longer claims the previous version was retained.
- Keep update backups outside the installed runtime when an older sidecar stores its data there, preventing recursive self-copy. Preserve private records and reject transaction/backup overlap or changed directory identities.
- Add real process upgrade regressions for logical junction paths, physical paths and legacy runtime-local data to the cross-platform update gate.
- Refresh the official desktop resource check to Antigravity 2.28.2. This does not establish signed-in GUI acceptance for all platforms or reproduce the separate report of a missing widget.
- Existing updaters that reject a junction before downloading need a one-time manual install of this release. Keep the junction, settings and statistics, then fully restart the App.

## 0.8.12 — 2026-10-29

- Fix [#22](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/22): consume a stable, bounded history-import queue across slices so deleted, temporarily unlisted or evicted candidates cannot cause an endless 250 ms continuation loop. Retain failed imports for retry and preserve saved usage.
- Apply the explicit `usageSync` gate to standalone IDE metrics as well as App metrics. Normal polling, card refreshes and expired-quota refreshes do not request historical backfill.
- Use a synchronous cached ownership boolean in collection guards, with asynchronous verification at runtime boundaries. Stop accepting old collector results after detected takeover, and remove settings-file reads from per-page ownership checks.
- Bound checkpoint persistence and save it once per slice instead of rewriting the full journal after every conversation. Retain an oversized legacy checkpoint for recovery while rebuilding bounded metadata; usage records remain intact.
- Cancel queued statistics/history writes when their owning collector or account is superseded, retain unsigned-history retry counts across restarts, and prevent a concurrent import from caching stale totals under a newer ledger revision.
- Request historical synchronization only when **View token usage** is opened or its top-right **Refresh usage** action is clicked. A full import consumes a finite candidate snapshot; new top-level conversations wait for the next pass, and resource limits retain partial coverage rather than implying completeness.
- Preserve settings, recorded usage and per-conversation statistics during App/IDE upgrades. Retain oversized legacy checkpoint metadata as a recovery file while rebuilding bounded checkpoints; no usage ledger is deleted.

## 0.8.11 — 2026-10-29

- Bound historical usage imports: normal refresh processes at most 25 prioritized conversations and reports partial coverage instead of scanning a 1000+ history library continuously.
- Keep full historical import behind an explicit refresh, with bounded slices, a 15-second pass budget, resumable continuation, capped maps and a 30-second local discovery cache.
- Apply persistent exponential retry backoff to every candidate, including delegated IDs without a local signature. Repeated trajectory pages and excessive page counts stop immediately.
- Keep the current conversation and recent running conversations responsive while historical import runs in the background. Existing ledgers and settings remain unchanged.
- Publish App/CLI ZIP, standalone IDE VSIX and SHA-256 files for the normal v0.8.11 update path.

## 0.8.10 — 2026-10-28

- Promote the accepted v0.8.9 widget-lifecycle and updater fixes to a normal versioned release so App users can discover it through Check for updates.
- Prevent disposed widgets from remounting after delayed preference/layout callbacks; remove identifiable orphan strips while preserving native controls and saved data.
- Include Windows stable-directory update transactions, Python discovery and network/error handling from the previous patch. Existing updaters that already fail installation can still require a one-time manual repair.
- Publish matching App/CLI ZIP, standalone IDE VSIX and SHA-256 files. Fully quit/reopen the host once after installation to clear listeners already running from old code. Retain the v0.8.9 tag and release.

## 0.8.9 patch — 2026-10-28

- Fix disposed widgets remounting after delayed preference reads, reproducing duplicate offline icons beside the live strip after an Antigravity App 2.28.0 update.
- Guard preference completion, scheduled layout and mounting after disposal. Clean up only identifiable orphan plugin strips while preserving native controls.
- Add four browser lifecycle regressions to the shared UI gate: delayed reads, repeated replacement, absent/returning composers and orphan recovery. Check active language/metrics, context/cache cards, usage entry and native hit targets.
- Refresh existing v0.8.9 packages without changing the version or original tag. Reinstall the refreshed package and fully quit/reopen the host once to clear callbacks from old code; settings and statistics are retained.

## 0.8.9 patch — 2026-10-27

- Fix [#21](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/21): the Windows parent command launcher can retain a runtime-directory handle after Node relocates. Keep directory identities stable and atomically replace verified public files on Windows; launch Node/Python from a stable directory. Retain durable backup, crash recovery and private data, and reject linked recovery paths before any file mutation.
- Probe Python 3.10+ before running a worker. Unusable Windows Store aliases and old interpreters can fall back to `py -3` or `python3`; an installation that has started is never retried automatically with another interpreter.
- Preserve Windows static system proxies when the environment contains only `NO_PROXY`, retain explicit protocol overrides, and share a bounded check budget across the API and official-page fallback. Keep certificate and hostname verification enabled.
- Show localized, predefined failure reasons for locked/unwritable files, Python, timeouts, DNS, certificates, proxies and HTTP/connection errors. Do not expose raw exception text, paths or proxy credentials.
- Add real Node/Python subprocess regressions for the host's working directory to Verify/Release gates. Refresh the existing v0.8.9 packages and SHA-256 assets without changing the version or original Git tag. Existing v0.8.9 users and affected older updaters should install the refreshed ZIP manually once and completely reopen the App.

## 0.8.9 — 2026-10-24

- Address [#20](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/20): include delegated subagent Token/cache usage in the selected task's summary, with current-agent and subagent contribution rows. Selecting a child shows its own subtree; TPS, timing, steps, sampled model, context and account quotas retain their original scopes.
- Discover descendants through structured parent/root metadata and legacy/modern `invokeSubagent` result IDs. Exclude ordinary forks and discard embedded messages, prompts and tool-result text through the streaming projection.
- Collect children asynchronously using bounded pagination, request/conversation deduplication, account/backend/ownership checks, retry backoff and manual refresh. Resume unread children first after a bounded pass; preserve coherent known totals during incomplete responses and restarts.
- Ingest each conversation independently into the daily/monthly ledger. Backfill unlisted descendants across batches and recheck older checkpoints once, without adding task totals as a second parent request.
- Cover App, standalone IDE and side panel in English, Simplified Chinese and Traditional Chinese. Single-agent tasks do not initiate child RPCs. See [accounting and limits](docs/USAGE.md#delegated-tasks-boost--teamwork--subagents).

## 0.8.8 — 2026-10-21

- Settle malformed projected-statistics RPC failures directly before closing transport, avoiding an unresolved request when a completed request emits no further error. Add a deterministic regression and bounded fixture/test cleanup.
- Integrate [#18](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/pull/18), with thanks to @Lorin1470: add Traditional Chinese localization across App, IDE, side panel, Token usage, onboarding, update feedback and CLI (`--language zh-TW`).
- Provide explicit English / 简体中文 / 繁體中文 choices, retaining the context footer location and using a keyboard-accessible menu in the panel and usage window. Preserve the bilingual discovery flow, English default and existing selections.
- Persist Traditional Chinese across fresh renderers/backends and independent guide writes. Correct missing-key/error fallback and avoid redundant guide writes during polling.
- Keep UTC+8 accounting boundaries, recorded usage, annual heatmaps, model charts and responsive/theme behavior unchanged. Extend locale, persistence, CLI shell/width, Trusted Types, keyboard, sandbox and narrow-layout regression coverage.

## 0.8.7 patch — 2026-10-15

- Show measured download bytes and percentage in App updates. Use animated phase feedback for checking, verification, extraction, backup and installation; settle smoothly on completion and follow the host theme. A completed check does not animate backwards into a new download, and only the glyph rotates inside its stable icon surface.
- Keep optional worker progress separate from the verified final result. Bound/allowlist progress events, prevent backwards byte counts and keep unavailable progress consumers from failing an installation.
- Reuse verified disk/host checkpoints for settled histories after collector restarts, displaying saved totals while background checks run. Treat the first temporary read failure as synchronization/retry status. Repeated unresolved reads, unreadable ledgers, missing Token components and persistence failures retain coverage warnings.
- Refresh the existing v0.8.7 App/CLI ZIP, IDE VSIX and SHA-256 assets. Version numbers remain 0.8.7; same-version updates require manual reinstall. The original Git tag/source archive is retained; the refreshed release notes identify the patch source commit.

## 0.8.7 — 2026-10-15

- Integrate [#17](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/pull/17): discover historical IDs independently from the App/IDE conversation and brain directories, then read usage from the authenticated local API. Host directories and ledgers remain separate; custom IDE storage does not disable discovery.
- Repair prior partial imports using the shared paginated statistics reader, with existing memory/deadline/revision checks. Persist hashed per-account source signatures and completion/retry checkpoints, retry failed archives with backoff, retain queued manual full refreshes and yield short background batches. Installation no longer starts a separate ledger writer; previous statistics/preferences remain intact.
- Accept official SidecarApp SDKs without the optional `close` prototype method while still checking required exports and loopback binding.
- Eliminate long-chat usage-window open/close stalls caused by native whole-document modal inertness changes. Keep a top-layer dialog, backdrop, Escape, nested year menus, keyboard focus containment/return and composer-replacement recovery. Add a synthetic 20,000-element regression.
- Adopt only the manual App update feature proposed in [#16](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/pull/16). Entry: context details → bottom-right **⋯ → Check for updates**. Checks run only after a click; IDE/CLI and the host application are not update targets.
- Harden updates with exact official asset/version/path identity, required SHA-256 and download size, bounded extraction, link/duplicate-path rejection, coalesced concurrent actions, OS-backed lifecycle locking, durable backup/journals and independent interrupted-update recovery. Slow checks poll asynchronously; a narrowly scoped TLS 1.2 retry retains certificate/hostname validation.
- Preserve the annual heatmap, current model charts and compact controls. The hourly chart, cost estimation, component filters and unrelated layout changes in #16 are not included. CLI behavior is unchanged.
- Publish App/CLI ZIP and IDE VSIX with SHA-256 files. Windows local acceptance and synthetic/browser tests do not establish macOS/Linux signed-in GUI acceptance, future-release startup, physical power-loss or damaged-media recovery. See [usage](docs/USAGE.md) and [update boundaries](docs/UPDATES.md).

## 0.8.6 — refreshed packages 2026-10-15 (initial release 2026-10-14)

- Fix [#12](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/12): count readable uncached input, cache reads/writes and output independently of cache-rate eligibility. Keep conservative coverage, valid zero-input semantics, safe sums and restart recovery without deleting saved usage.
- Simplify Token/cache cards and the inline strip: remove repeated inequality prefixes, calculation prose and coverage-count paragraphs while retaining measured values and unavailable-value dashes. Detailed limits remain in the README.
- Simplify context cards: keep host occupancy, used/total tokens, sampled model, shared quotas/reset times and bottom language controls. Remove duplicate capacity references, unknown compaction fields and logged-text diagnostic UI. Provider references never replace the host denominator.
- Include reviewed #13 IDE process ownership and validated SDK compatibility, #14 context semantics, and #15 bounded optional transcript collection/rewind identity. Transcript diagnostics remain numeric backend data; unsupported compaction/image event cases have synthetic coverage only.
- Preserve the annual activity heatmap, existing model charts, responsive composer controls, statistics/preferences and CLI accounting. The withdrawn hourly drilldown and calendar selection highlight are not included.
- Rebuild the App/CLI ZIP, IDE VSIX and matching SHA-256 files under the existing v0.8.6 release. Align its tag/source archives with the checked build snapshot. The original version number is unchanged; local-only updater/backfill work under review is excluded.

## 0.8.5 — 2026-10-13

- Replace whole-trajectory polling with independent offset reads for steps and generator metadata (`includeMessages: false`), using summaries, cached immutable prefixes and revalidated mutable tails. Incrementally validate/project returned JSON without retaining prompts, attachments or tool output. Preserve tool-only classification rather than substituting reduced verbosity that loses tool-call markers.
- Remove the provisional 512 MiB whole-response cap for statistical streams. Use an 8 MiB projected-statistics/cache budget, bounded parsing and timeouts; ordinary/error responses remain separately bounded. Local synthetic 0/40/640 MiB and 1K/8K/16K/32K-record experiments underpin the budget and document its limits in [long-conversation collection](docs/LONG_CONVERSATIONS.md).
- Preserve offsets, request deduplication, usage identities and rate/cache/context values; invalidate caches on rewinds, settled edits, account/endpoint changes and manual refresh. Periodically recheck idle tails; failed pages cannot replace complete cached revisions. Real Windows metadata/usage parity and synthetic large-page regressions pass; the reporting user's exact conversation remains untested.

## 0.8.4 — 2026-10-13

- Redesign the App side panel as a persistent dashboard: three metric cards also select detail tabs, compact quota summaries stay visible, the default speed details remain open, and long details scroll within a fixed frame. Pointer departure no longer hides selected information; arrow/Home/End keyboard selection is supported. Shared metrics, preference storage and theme adaptation are retained.
- Version panel scripts and styles together from a content hash and serve uncached resources; align the hosted iframe background with its derived theme despite the SDK's inline body background. Prevent mixing new HTML with cached older code/styles during plugin updates.

- Address [#11](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/11): serve the sidecar panel as a self-contained classic script instead of loading ESM dependencies from plugin://. Defer the entry script, wait for DOM readiness, guard missing widgets and prevent duplicate initialization. Both the SDK and standalone preview use the same bundle generator.
- Add one asynchronous, hidden and time-bounded PID-filtered Get-NetTCPConnection fallback when Windows netstat has no listener for a candidate or fails. Recognize localized listening states and try the Windows .gemini log location as a fallback, retaining process/port ownership validation and explicit log overrides.
- Add Chromium checks for ordinary and early classic-script loading, opaque sandboxed iframe execution, metrics/cache/context/quota display, language/manual refresh, automatic recovery and duplicate scripts. Windows signed-in plugin:// verification reproduces the old uninitialized module panel and confirms the restarted classic/deferred panel, matching inline metrics, language switching and manual refresh. The reporting user's machine remains a separate acceptance scope.

## 0.8.3 — 2026-10-12

- Separate App RPC/application failures from endpoint loss. Missing historical trajectories, HTTP 4xx/5xx other than credential failures, and malformed responses no longer trigger process discovery. Coalesce concurrent discovery and back off failed cold starts from 3 seconds to a maximum of 30 seconds; transport/credential failures still recover automatically with bounded scans.
- Restore the data binding subscription after Runtime domain resynchronization and release abandoned bridge requests without disabling the widget. The v0.8.2 candidate was blocked by CI before package publication; the completed fix ships in v0.8.3.
- Track top-frame navigation and default execution contexts, including reversed event ordering. If hooks exist without a trusted main context, resynchronize Runtime events on the same socket. Navigation exceptions remove the failed session's preload before reconnecting. Keep remote/iframe contexts excluded.
- Add local HTTP regressions for history errors, cold-start/auth cooldown and backend restarts, plus real Chromium/CDP delayed-composer and interrupted-navigation coverage. The reporting user's exact environment and failure remain unverified; these tests do not establish the cause of every cold-start failure.

- Isolate pending-hover cancellation from fresh pointer entry in the composer-remount browser regression; retain the cold-hover and auto-dismiss assertions.

## 0.8.1 — 2026-10-12

- Address [#9](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/9) in the App runtime adapter: retain the widget during send/stop/cancel transitions, discover static Teamwork badges without title/span assumptions, and scope visible editors/model controls to their nearest composer owner. Ignore hidden/inert and deeper nested editors; reject ambiguous anchors.
- Recreate the usage controller after a closed-dialog composer teardown, rather than reattaching a strip whose dialog was already disposed. Invalidate pending requests from that mount. Context language choices update usage-entry labels immediately and keep the usage dialog localized. Desktop/IDE browser regressions cover temporary missing composers; English/Chinese Teamwork fixtures cover main/subagent return navigation and clickable localized usage windows after remount.
- Follow the active composer's nearest `data-cascade-id` when nested navigation leaves the route unchanged. Invalid explicit IDs clear conversation statistics rather than inheriting the parent route; late responses remain isolated. Add English/Chinese production-browser regressions for six nesting levels, working controls, DOM-only navigation and ambiguity. Windows signed-in three-level delegation checks cover independent metrics, return navigation and a generating-state screenshot. That host changes the route and renders one composer, so six-level DOM and unchanged-route coverage remain browser fixtures. User acceptance and Linux/macOS GUI checks remain open.
- Prioritize current-request cache-read percentage in the CLI status line, with read tokens as secondary text. Narrow terminals retain context/cache percentages before bars, read counts and state. Keep unknown counter semantics unavailable and expose the reason in allowlisted JSON.
- Calculate percentages only for empirically tested CLI/model counter scopes with zero cache writes; explicitly zero reads with valid nonempty input show 0%. Do not use output, cumulative totals, another request's percentage or desktop history.
- Enable nonzero Gemini 3.8 Flash (High) cache percentages on CLI 1.3.3 after diagnosing a real current-request snapshot with reads greater than input. Earlier previews omitted this model even when reads were available; short artificial Gemini tests returning zero do not establish nonzero-cache support by themselves.
- Do not report busy zero-cache snapshots as completed 0% hits. Thinking/working/tool/initializing with zero reads display `Cache --` without `0 read`; available nonzero reads remain usable while busy, and idle valid zero reads still show 0%. No percentage is borrowed from previous requests. Windows and Linux CLI regressions cover both languages and separate status-line processes.

## 0.8.0 — 2026-10-11

- Make English/Chinese agent installation prompts detect the host and require target confirmation before downloads/configuration changes. Distinguish App, CLI and standalone IDE; the shared ZIP does not mean the App installer should run for CLI users.
- Add local Token usage to the desktop App and standalone IDE: daily/weekly contribution grids, day/week/month model stacks, model filtering, full-count tooltips/tables, and a compact two-column Today / This month cache-card entry. Theme-driven model colors follow custom accent/background changes.
- Keep the usage frame stable across month changes, empty data, missing snapshots, account switches and composer replacement. Use a themed year menu and aligned controls; manual refresh queues behind polling and completes a visible rotation.
- Explain local history import, UTC+8 date boundaries, coverage/billing limits and storage on first opening. Persist acknowledgment independently of language; save failures stay visible and retryable. Local replay controls are excluded from packaged collectors.
- Address [#8](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/8): pair response tokens with their own stream durations, quarantine inconsistent token/retry/duplicate scopes and suspicious brief tool-only windows, and use a same-model median/MAD baseline for short outliers. Do not cap sustained high throughput or invent generation time. Token/cache/context counts remain available.
- Recalculate legacy saved TPS from complete trajectories, retaining other statistics and protecting full coverage from partial backend responses. An unreliable latest request stays unavailable rather than borrowing an older rate.
- Fix hover cards staying open after closing usage: pointer-restored focus no longer reopens or pins a card; keyboard focus and Escape return remain supported. Desktop/IDE regressions cover the full return-and-hover flow.
- Retain usage in a separate account-scoped `usage-v1` ledger, deduplicated by hashed request identity. No prompts, replies or credentials are stored. Available local history is backfilled; deleting chats does not erase already recorded consumption. Desktop and IDE ledgers stay separate; CLI behavior is unchanged.
- Refresh English/Chinese illustrations from the current production renderer and add activity/model-chart previews. Add usage-window/onboarding coverage to the Windows/Linux/macOS CI and release gates. Signed-in Linux/macOS GUI acceptance remains outstanding.

## 0.7.0 — 2026-10-11

- Add a dedicated VSIX adapter for Google's standalone Antigravity IDE. Keep host-specific DOM/conversation discovery separate from the shared renderer; narrow panes show three icons, wide panes expose values, and native controls retain their space.
- Bind each input to its actual conversation and the IDE main language server, excluding desktop/autocomplete/other-profile sources. New or unrecognized conversations do not inherit another chat's samples.
- Prefer response/message IDs when deduplicating model requests; execution IDs shared by tool follow-ups no longer collapse valid requests or lose cache reads.
- Build fixed templates with DOM operations under existing Trusted Types policies. Avoid unchanged label/style/ARIA writes and max-height measurement oscillation so polling preserves card scroll, focus and open menus.
- Retain theme, language, first-use guide and per-account/conversation aggregate history. Gate extension activation and install helpers to Antigravity IDE; use only fresh health records.
- Add dependency-free VSIX packaging, SHA256 validation and an optional host-bundled-runtime install/launch/uninstall helper. Publish ZIP and IDE VSIX independently with checksums, after three-platform automated gates.
- Include merged PR #7 by @qwqZYLqwq: 250ms cold hover, immediate warm transitions, 120ms leave grace, 350ms warm window, guarded delayed callbacks and 16 browser regressions with deterministic macOS startup timing.
- Windows IDE 2.5.5 has real local acceptance. Linux/macOS IDE GUI acceptance remains open; other editor extensions and named/custom IDE profiles remain unsupported. Existing desktop screenshots are explicitly identified as desktop examples.

## 0.6.4 — 2026-10-10

- Address [#6](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard/issues/6): remove the duplicate toolbar language button; retain explicit English / 简体中文 choices at the bottom of context details. Add a compact bilingual first-use tip beside the context chip so users can find the setting despite the English default. Opening the tip locates and focuses the language choices without stealing focus on initial display.
- Persist guide completion independently of the renderer origin. Closing the tip keeps the current language; successfully choosing either language completes onboarding. Failed saves remain visible and retryable. Show the guide in the main composer only; existing saved language choices are retained.
- Protect native subagent labels and SVG sizes when the sidebar narrows the composer. Reserve their natural width, switch to three icons earlier, release all plugin flex space if the icons cannot fit, and restore full statistics when space returns. Avoid repeated full-layout probes and no-op class mutations during continuous dragging.
- Add first-use, dismissal, explicit language choice, save-failure retry, fresh-origin/backend persistence and native-label/icon geometry regressions.
- Refresh English/Chinese README and release artwork from the v0.6.4 widget, without the duplicate toolbar language button: full and icon layouts, separate subagent statistics, speed/cache details and combined context/quotas with language choices at the bottom. Use one color theme and compact two-column details; read the version from the manifest when regenerating images.
- Allow up to 30 seconds for the CLI shell-transport test on Windows CI, where cold CMD/PowerShell/Node startup exceeded the previous 10-second limit. Keep the exit-code and exact rendered-output assertions, with no automatic test retry. Desktop and CLI runtime behavior is unchanged.

## 0.6.3 — 2026-10-10

- Fix a small position jump when reversing a density transition: capture the currently painted copies before the flex layout changes, and retain source metadata for outgoing labels.
- Make intermediate-frame and reversal assertions deterministic using exact WAAPI times. Tighten reversal continuity to under 1px; keep continuous dragging, rapid switching and cleanup tests on real time.
- Includes the responsive motion and resize performance improvements below. v0.6.2 publication was blocked by the macOS motion gate; its existing tag is retained unchanged.

## 0.6.2 — 2026-10-10 (not published)

- Animate responsive full-statistics / three-icon changes with a 240ms interruptible transition: fade outgoing values, move the existing icon shapes and ease the native model name back into view. Keep icon hit targets active throughout.
- Clip inert motion copies away from native composer actions; immediately cancel on unsafe placement, navigation, reparenting or disposal. Preserve host layout styles and avoid replaying motion on metric polls or scrolling alone.
- Add production-renderer browser coverage for in-flight geometry, rapid reversal, outgoing-label cleanup, native hit targets and system reduced-motion feedback. Run `npm run preview:motion` for an interactive local demonstration.
- Fix resize-drag stutter and trailing motion copies: keep one animation clock per density change, clip the existing ribbon as the composer moves, capture visual pieces only for actual transitions, and avoid probing full layout repeatedly while shrinking. Use 12px of recovery headroom to prevent density chatter; retain the complete default transition.

## 0.6.1 — 2026-10-10

- Refresh immediately on parent/subagent navigation instead of inheriting the old polling clock or waiting for its in-flight request. Guard success, failure and cleanup by navigation generation, and avoid listing every conversation when an exact ID is supplied. Preserve queued manual refresh feedback.
- Add a subagent strip inside the host's stable input box, beside its static identity badge. Display current child throughput, cache and context; label detail cards as current subagent statistics and quotas as account-wide balances.
- Reduce narrow composers to three interactive icons (speed, cache and context), hiding only when those icons cannot fit safely. Keep language switching in the context card and restore full statistics when space returns.
- Fix controls disappearing during message scrolling: clipped or covered message controls are not visible collisions. Continue reserving local composer actions and protecting actually painted floating controls.
- Clear statistics immediately on parent/child navigation and reject late or mismatched conversation responses. Add English/Chinese browser coverage for child request ownership, late responses, quota scope and narrow layouts.
- Fix inline dashboard overlap with Agent Manager / Subagent window controls (issue #5). Require a horizontal action row adjacent to its editable composer; reject app headers, distant toolbars and unsupported layouts.
- Use bounded, shrinking inline sizing without changing the host model branch or raising the strip above neighboring buttons. Clip overflowing chips, compact when space is limited and hide the strip if it still cannot fit or intersects host controls.
- Recheck geometry after resize, scroll, host layout mutations and composer replacement; close open cards when placement becomes unsafe and restore the strip when space returns. Keep detail cards in the browser top layer.
- Add browser regressions for header rejection, English/Chinese widths, real control clicks, absolute-position collisions, recovery and preservation of host styles. This shared renderer fix applies to all desktop platforms; signed-in Linux/macOS GUI acceptance remains separate.

## 0.6.0 — 2026-10-10

- Add a standalone Antigravity CLI statusLine adapter: explicit context occupancy, current cache read tokens, agent state, grouped Gemini/Claude-GPT quotas and reset countdowns.
- Prioritize key values with foreground colors and bold text; show quota numbers and bars in green at ≥70% remaining, yellow at ≥30% and <70%, red below 30%, with a textual low-balance alert.
- Give the shared quota label distinct Claude (#DA7756) and GPT (#F8FAFC) foreground colors; use the default foreground for GPT when a light-background terminal hint is supplied.
- Support English/Chinese, CJK/emoji-aware terminal widths, narrow layouts, optional details and monochrome terminals without forcing the terminal background.
- Add independent install-cli/status-cli/uninstall-cli commands, atomic settings updates, recovery of the prior status line, safe reinstall and user-directory runtime storage that survives CLI binary replacement.
- Fix Windows agy Go/CMD quote transport using a literal-path UTF-8 PowerShell encoded invocation; retain POSIX shell quoting for Linux/macOS.
- Keep Unicode installation paths from failing after a successful install on redirected Windows consoles using legacy encodings.
- Include CLI modules in the portable release package and regression suites for payload validation, color thresholds, widths, language persistence, shell transport and lifecycle restoration.
- Add a real Windows CLI 1.3.2 two-turn conversation screenshot. Signed-in Linux/macOS interactive acceptance remains outstanding.
- Omit CLI tok/s and cache hit ratios because the documented input does not establish streaming duration or the needed cache denominator; missing values remain explicit and no transcripts or new metric history are read or stored.

## 0.5.2 — 2026-10-09

- Follow the host's custom background, card and foreground colors for chips, hover cards and quota menus; derive matching controls and tracks with readable text, and restore fallback colors when host tokens disappear.
- Locate localized composers through editable WAI-ARIA roles, stable model identifiers and the nearest DOM containment boundary, independent of send/record/cancel text (issue #4).
- Scope the model label to the selected composer; reject hidden or ambiguous candidates and reattach safely after composer replacement or reparenting.
- Follow the active Antigravity primary color for context rings and context/quota bars; use whitelisted custom dark/light theme seeds as a live configuration fallback (issue #3).
- Keep small emphasized text and refresh feedback readable under custom colors, and restore the default palette when a custom color is removed or invalid.
- Show manual refresh progress with a spinning icon and localized busy state; coalesce repeated clicks, honor reduced motion and queue a forced refresh behind background polling.
- Keep the selected quota group only in the hover card; remove the extra toolbar label when manually switching away from the current model's quota group.
- Keep quota-group clicks inside the widget so the host composer cannot steal focus and close the card; preserve menu selection, keyboard activation and outside-click dismissal.
- Correct macOS language-server logs to `~/Library/Logs/Antigravity/language_server.log`, retain a profile-path fallback and support an explicit `AG_PULSE_LOG` override (issue #1).
- Filter Windows standalone processes before one native `netstat` snapshot; match listening IPv4/IPv6 sockets to exact PIDs without per-process CIM port queries (issue #2).
- Serialize sidecar ownership claims and retire superseded processes; isolate instance bindings, ignore late responses/injections and keep old shutdown from disposing a newer widget (issue #2).
- Promote inline hover cards to the browser top layer so host jump-to-bottom controls cannot cover details inside composer stacking contexts.
- Save the English/Chinese preference in an atomic, app-independent user configuration file; changing host ports, reloading or restarting no longer loses it.
- Share the preference between the inline widget and side panel, migrate existing browser choices once and protect newer selections from stale startup/polling responses.
- Report failed language writes instead of silently treating browser-only storage as a successful save.
- Gate publication on Windows, Linux and macOS data/lifecycle tests, Chromium theme/localization/preference regressions and official Linux/macOS desktop resource/SDK checks. Browser fixtures do not replace signed-in host GUI acceptance.

## 0.5.1

- Follow the Antigravity light/dark theme for toolbar chips, all hover cards, quota menus and warning states; fall back to the OS in standalone previews.
- Share one palette and theme controller between the injected widget and native SDK panel; react to host classes, background tokens and live theme changes without resetting statistics.

- Crop README screenshots around the controls and cards; show a single color theme to avoid repeated artwork.

## 0.5.0

- Consolidate context, five-hour and weekly quotas into one hover card; keep only TPS, cache and context chips in the toolbar on every platform.
- Isolate the current renderer protocol from older sidecars that survive an app update, preventing stale context schemas from replacing valid occupancy readings.
- Add a Codex-style context occupancy ring and hover card to inline and sidecar views, with used/remaining percentages and used tokens versus capacity.
- Read the host's latest request-start context estimate; never infer model capacity or equate cumulative input with context. Unknown/over-capacity data stays explicit.
- Persist only whitelisted numeric context snapshots per conversation and account; allow occupancy to shrink after compaction and clear values when switching chats.
- Add native Windows/Linux/macOS profile and settings paths, PID-owned port discovery, SDK lookup, custom installation overrides and POSIX install/uninstall scripts.
- Run lifecycle and metric tests on all three OS runners, plus Linux/macOS official desktop resource/embedded-SDK checks. Release publication requires those checks.
- Preserve the plugin-owned reconnecting adapter and app.asar integrity protections. Linux/macOS signed-in GUI verification still requires a real user session.

## 0.4.0

- Replace default app.asar patches with plugin-owned runtime attachment; reconnect after app updates and renderer startup document replacement.
- Rediscover backend credentials and validate that the selected HTTP port belongs to the current standalone process.
- Persist numeric TPS/cache statistics per account and conversation with atomic writes, account isolation, and protection against empty/regressing metadata.
- Restore saved statistics with a timestamp when historical RPC data is unavailable; preserve real zero cache hits.
- Keep conversation collection working when quota/list endpoints fail; report storage failures without discarding live metrics.
- Replace old renderer hooks after plugin code updates and expose integration health in status/panel APIs.
- Add history backfill/restart verification and a documented robustness matrix.
- Default migration/uninstall never overwrites unverified application changes. Legacy loader remains explicit opt-in.

## 0.3.0

- Add a DSH-style Token usage card: total tokens, cache hit rate, uncached input, cache reads, output, and optional cache writes.
- Show compact token totals and cache hit rate next to TPS.
- Calculate cache hits from the local Antigravity normalized counters: cached reads divided by uncached input plus cache reads and writes.
- Make English the default UI language; add persistent English / Simplified Chinese switching for inline and sidecar views.
- Translate quota cards, timers, accessibility labels, and backend error states.
- Add cache counter and language-switch regression tests.

## 0.2.0

- Package Antigrative Dashboard as a standalone MIT-licensed project.
- Add install, enable, disable, status, uninstall and release packaging commands.
- Restore the original application on uninstall using verified archive backups.
- Keep the compact widget beside the model selector and hide unused TPS in new chats.
- Keep quota menus open across polling cycles.
- Show actual Antigravity session throughput and independent model-group quotas.
- Validate support for Windows Antigravity desktop 2.19.1 only.

## 0.1.0

- Initial local collector, sidecar panel, and inline toolbar adapter.
