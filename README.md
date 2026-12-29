# Antigravity Pulse (Shared Blackboard, Multi-Chat Dispatch, Quota Monitor & Localization)

适用于 **Google Antigravity**（macOS / Windows / Linux，已实机适配 `2.43.1`）的**右侧原生共享任务黑板（自治分级派发 · 自动验真门禁与 3 次失败熔断 · 逻辑删除回收站与一键撤销 · macOS 苹果提醒事项 iCloud 双向同步）**、全局待办清单、性能与配额状态栏、原生界面汉化与中文对话自动命名插件。

## 核心特性

1. **右侧原生「共享任务黑板」（周视图排期 · 延期加重警示 · 总控跨对话派发 · 零调试端口依赖）**
   - 直接挂载为 Antigravity 官方原生右侧 Tab（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`），**不依赖 `--remote-debugging-port`**，客户端自动更新重启后依然常驻可用。
   - **按日 / 周视图排期与延期警示**：顶部 7 天周日历条（周一～周日）直观展示每日任务数、清零绿勾与往日延期红点，提供「按天 / 本周 / 未排期 / 全部」四视图切换与当日进度条；过期未完成任务自动置顶深红预警区（`⚠ 延期 N 天`），支持单条与批量一键改期到今天。
   - **总控跨对话派发与三级自治门禁**：指定任意对话为「总控对话」，按 `auto`（⚡自主）/ `verify`（🛡验真）/ `human`（👤拍板）分级并配置 `verifyCmd` 验真命令；新建专项对话自动继承总控 `projectId`；汇报完工前自动跑机械验真，连续 3 次失败自动熔断转 `blocked` 并告警总控。
   - **状态流转、一键验收归档与逻辑删除回收站**：支持五态管理（待分配 / 进行中 / 待验收 / 阻塞 / 已完成）、`✓ 验收归档` 一键完成并归档执行子对话、删除默认移入 `trash` 回收站（提供 6 秒悬浮 `↩ 撤销` 与 `restore` 无损恢复），以及点击任意任务一键跳转到目标对话。
   - 顶部常驻精简 `TPS / 缓存 / 上下文 / 5h / 周` 指标条，随时切换完整「指标详情」视图；若通过 `Antigravity (Pulse)` 启动，底栏浮条与全界面汉化同步共存并共享同一份黑板数据。
2. **Token 吞吐率、缓存命中率与配额监控**
   - 在输入框模型选择栏旁实时显示**生成速率（`tok/s`）**、**缓存命中率**、**上下文窗口占用**，以及 **5 小时 / 周配额详情**与本机 Token 用量热力图，支持**简/繁中文与英文一键切换**。
3. **新建中文对话标题自动重命名**
   - 后台自动检测中文提问并通过宿主本地接口根据对话意图重命名为精炼中文标题（不覆盖历史与手动修改标题）。
4. **非侵入式宿主界面实时汉化**
   - 通过现有 CDP 运行时注入通道安全实现 Antigravity 宿主英文界面、设置项与动态状态的实时中文化（支持 `zh-CN` / `zh-TW` / `en` 随时切换还原），不修改 `app.asar`，自动避开代码块、对话正文及模型标识。
5. **macOS 苹果「提醒事项（Reminders）」iCloud 双向同步（可选启用）**
   - 原生 Swift `EventKit` + Python 三路合并引擎（[`compat/reminders-sync/`](compat/reminders-sync/README.md)），底层硬隔离仅访问专用 `Pulse待办` iCloud 列表；在 iPhone / Apple Watch / Mac「提醒事项」随手打勾或新建提醒，20 秒内自动同步回反重力共享黑板。
6. **默认开启的后台静默自动更新**
   - 内置常驻 Sidecar 自动更新巡检与独立后台更新守护程序（`compat/auto-updater.py`），自动校验 SHA-256 下载并原子替换新版本，等待 AI 空闲后热重载生效。

---

## 快速安装 (Quick Install)

### macOS / Linux

```bash
git clone https://github.com/yangyu2004/antigravity-pulse.git
cd antigravity-pulse
./install.sh
```

### Windows (PowerShell)

```powershell
git clone https://github.com/yangyu2004/antigravity-pulse.git
cd antigravity-pulse
.\install.ps1
```

安装完成后，**完全退出并重新打开 Antigravity** 即可生效（后续客户端升级无需重复打补丁）。

> **Antigravity 2.33.0+ 重要说明**：新版 Antigravity 默认关闭了远程调试端口（启动时会清理 `DevToolsActivePort`），直接点击原版图标或官方自动更新重启后，将只能看到右侧原生插件面板。安装脚本现已**自动生成快捷启动器**：
> - **macOS**：`~/Applications/Antigravity (Pulse).app`（拖入程序坞替换原图标即可一键启动）
> - **Windows**：桌面与开始菜单 `Antigravity (Pulse).lnk`（固定到任务栏即可）
> - **Linux**：`~/.local/share/applications/antigravity-pulse.desktop`
> - 或直接运行一键重启：`python3 manage.py launch --restart`（全程不修改任何应用包或签名；开启本地 `--remote-debugging-port=0` 期间本机同用户进程可访问 Chromium 调试通道）

---

## 常用管理与待办命令

```bash
python3 manage.py status                         # 查看插件与内联注入运行状态
python3 manage.py todo list                      # 查看未完成待办事项
python3 manage.py todo add "整理发布说明" --group 发布 --priority high
python3 manage.py todo done <id>                 # 标记待办完成
python3 manage.py todo remove <id>               # 逻辑删除待办（移入回收站，可用 restore <id> 无损恢复）
python3 manage.py todo clear-done --keep-days 7  # 清理 7 天前的历史已完成待办（省略参数则全清）
python3 manage.py reminders enable               # (macOS) 一键授权并启用苹果「提醒事项」双向同步
python3 manage.py reminders status               # 查看苹果「提醒事项」同步状态
python3 manage.py auto-update --force            # 立即手动触发一次自动更新检查与升级
python3 manage.py disable / enable               # 临时停用 / 重新启用插件
./uninstall.sh                                   # 完整卸载插件（Windows 执行 .\uninstall.ps1）
```

---

## 目录结构

- `compat/`：CDP 运行时注入器（`runtime-ui.mjs`）、底栏状态条与待办整理弹窗（`inline-widget.cjs`）、全局待办存储与 CLI（`todos.mjs` / `todo-cli.py`）、用量热力图面板（`usage-ui.cjs`）、界面汉化与多语言字典（`host-i18n.cjs` / `i18n.cjs`）
- `sidecars/panel/`：后台常驻 Sidecar 服务（`main.mjs`）、配额与会话速率采集（`store.mjs` / `metrics.mjs`）与新建中文对话自动重命名（`title-renamer.mjs`）
- `rules/AGENTS.md`：中文工具摘要规范与全局待办 CLI 同步约定
- `manage.py` / `install.sh` / `install.ps1`：零依赖跨平台安装、启停、待办管理与卸载脚本

## License

MIT License（基于 [antigrative-dashboard](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard) 扩展定制）。详见 [LICENSE](LICENSE)。
