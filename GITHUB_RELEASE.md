# Antigravity Pulse v0.9.13

修复 `v0.9.12` 待办弹窗中 **「✦ 整理当前对话」** 在 Antigravity `2.36.0` 下无法触发发送的问题，并全面加固 Lexical 文本注入与跨语言发送按钮识别。

## 修复与改进 (Fixes)

- **修复误点「录制语音备忘」导致待办提取无法发送的 Bug**：
  - Antigravity `2.36.0` 的语音录制按钮带有 `data-tooltip-id="input-send-button-record-tooltip"` 且在 DOM 中位于 `[data-testid="send-button"]` 之前，旧版单条 `querySelector` 按 DOM 顺序误点了语音按钮而非发送按钮。
  - 现改为严格优先级查找（`[data-testid="send-button"]` 优先）+ 当前输入盒归属隔离 + `record/voice/mic/cancel/stop` 黑名单过滤，同时兼容繁体 `發送消息` 与大小写 `send` `aria-label` 回退。
- **加固 Lexical 注入与旧会话兼容性**：
  - 文本注入支持 `execCommand('insertText')` → `ClipboardEvent('paste')` → `InputEvent('beforeinput')` 三级回退，并做 NBSP/零宽字符归一化避免重复粘贴。
  - 注入后轮询等待 React 启用真实发送按钮（兼容生成中排队发送）；若未能自动提交则诚实提示「已填入输入框，请按回车发送」，不再误报已发送。
  - 提示词直接携带完整的 `todo-cli.py sync --source ai --json` 参数格式，即使是在升级前开启的旧会话中点击也能一次准确写入全局待办清单。

## 安装与升级 (Install / Update)

- **Antigravity 桌面端**：已安装 `v0.9.2+` 的用户将自动后台静默升级到 `v0.9.13`；也可在本地仓库目录执行 `python3 manage.py install` 立即升级。
- **独立版 Antigravity IDE**：通过 **Install from VSIX…** 安装 `antigrative-dashboard-ide-0.9.13.vsix`。
