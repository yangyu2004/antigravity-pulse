# Antigravity Pulse v0.12.0

全面适配 **Antigravity `2.39.0`**（原生右侧 Tab 动态角标、Gemini 4 模型族识别、节日雪花装饰层避让与新版概览面板汉化），并针对连续多日高频重度使用暴露出的真实痛点进行系统性打磨。

## 核心亮点 (Highlights)

- **Antigravity `2.39.0` 原生适配**：
  - **右侧标签页实时角标（`setTabTitle`）**：按优先级在右侧栏标签直接显示 `Pulse · ⚠延期 N` / `Pulse · 今日 N` / `Pulse · 今日 ✓`，不切面板也能掌控全局。
  - **Gemini 4 模型族与节日雪花适配**：支持 `Gemini 4 Argon / Carbon / Hydrogen / Neon`（含 `XHigh` 档位）与 `gemini-3.8-flash-tiered` 名称归一化；底栏密度探测自动忽略 `2.39.0` 输入框节日雪花装饰层；补齐右侧 `Overview` 概览面板、节日开关、`/btw` 模型说明与 `Turbo` 权限预设简繁汉化。
- **日常高频痛点深度清理**：
  - **告别「僵尸分组」与 200 条容量撞墙**：未完成视图自动隐藏无活跃任务的历史归档分组并显示各组未完成数；总容量升至 `300` 条（满额自动滚动淘汰最早已完成项，活跃上限 `200` 条），`todo-cli.py clear-done` 新增 `--keep-days <N>` / `--before <YYYY-MM-DD>`；底栏启用 `todosRevision` + `todosToday` 增量轮询，日常空转 JSON 传输开销降低约 99%。
  - **黑板每日效率三件套**：新增全宽实时搜索栏（支持标题/分组/会话/汇报检索及跨日期命中提示）、今日卡片一键 `↪ 推到明天`、以及识别到新一日 `YYYYMMDD【总控】` 对话时的 `⚡ 切换` 一键换班提示。
  - **中文标题自动重命名自愈**：不再向服务端写入 `新建中文对话` 占位符，扫描窗口扩展至 192KB，并自动分批自愈历史卡在 `新建中文对话` 的会话。

## 安装与升级 (Install / Update)

- **Antigravity 桌面端**：已安装 `v0.9.2+` 的用户将自动后台静默升级到 `v0.12.0`；本地仓库可执行 `python3 manage.py install` 立即热更新，并在右侧插件栏查看 **Antigravity Pulse** 标签页。
- **独立版 Antigravity IDE**：通过 **Install from VSIX…** 安装 `antigrative-dashboard-ide-0.12.0.vsix`。
