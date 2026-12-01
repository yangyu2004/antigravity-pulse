# Antigravity Pulse (Organized Todos, Quota Monitor & Host UI Localization)

适用于 **Google Antigravity**（macOS / Windows / Linux，已实机适配 `2.36.0`）的全局待办事项整理清单、性能与配额状态栏、原生界面汉化与中文对话自动命名插件，基于 MIT 协议开源。

## 核心特性

1. **全局待办事项整理清单（AI + 手动双录入，与官方步骤卡片彻底互补）**
   - 不再在对话消息区插入与官方原生 `update_steps` 重叠的步骤卡片；将底栏胶囊升级为**跨窗口共享、持久化落盘的全局待办清单**。
   - **手动整理**：点击底栏「待办」胶囊即可新增待办、设优先级（高/普通/低）、打分组标签、双击行内编辑、勾选完成、按状态/分组/AI 来源筛选及一键清理已完成。
   - **AI 同步录入**：内置跨平台 CLI（`compat/todo-cli.py` / `manage.py todo`）与 [`rules/AGENTS.md`](rules/AGENTS.md) 约定；点弹窗底部的「✦ 整理当前对话」或在对话中直接让 AI 整理待办，AI 自动按标题去重合并写入 `todos.json`，底栏实时同步更新。
2. **Token 吞吐率、缓存命中率与配额监控**
   - 在输入框模型选择栏旁实时显示**生成速率（`tok/s`）**、**缓存命中率**、**上下文窗口占用**，以及 **5 小时 / 周配额详情**与本机 Token 用量热力图，支持**简/繁中文与英文一键切换**。
3. **新建中文对话标题自动重命名**
   - 后台自动检测中文提问并通过宿主本地接口根据对话意图重命名为精炼中文标题（不覆盖历史与手动修改标题）。
4. **非侵入式宿主界面实时汉化**
   - 通过现有 CDP 运行时注入通道安全实现 Antigravity 宿主英文界面、设置项与动态状态的实时中文化（支持 `zh-CN` / `zh-TW` / `en` 随时切换还原），不修改 `app.asar`，自动避开代码块、对话正文及模型标识。
5. **默认开启的后台静默自动更新**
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
python3 manage.py todo clear-done                # 清理已完成待办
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
