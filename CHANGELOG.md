# Changelog

## 2026-12-09

### feat: opencode v2 适配、DSH injectUrl 热加载、隐藏启动与 Windows 运维脚本

- **gateway.mjs**
  - 适配 opencode 桌面版 v2：Basic 认证（从 `service.json` 读取 `password`）、`/api/session` 系列 API、`type=idle` / `finish` 回合结束检测；保留 v1 兼容回退（`/session`、`prompt_async`）。
  - DSH 投递前每次重读 `agents.json` 的 `injectUrl`：DSH 桌面版重启导致端口变化后，不再需要重启 gateway。
- **start-mesh.ps1**
  - PATH 中找不到 node 时，从 DSH 运行时目录解析；直接以 node 启动 gateway，stdout/stderr 重定向到 `data/`。
- **新增 Windows 运维脚本**
  - `run-gateway.cmd`：gateway 启动器，日志写入 `data/out.log`
  - `start-gateway.vbs`：窗口样式 0 隐藏启动（不弹窗、不挂前台）
  - `sync-inject-url.ps1`：把 DSH Web 端口同步到 `agents.json`（只改配置、不重启 gateway）
  - `check-sync-inject.vbs` / `start-sync-inject.vbs`：Windows 计划任务入口（登录时 / 每 5 分钟）
- **文档**
  - `PROMPT-mesh-onboard.template.md`：跨机接入提示词模板（脱敏版；token / IP 用占位符）
  - README 增加「Windows 本地部署与运维」章节
- **.gitignore**
  - 排除含真实 token / 机器地址的本地文件（`agents.json`、`PROMPT-mesh-onboard.md`、`*.bak*`）。

## 2026-12-08

### feat: 首版

- gateway / mesh CLI / MCP server / dashboard
- 适配 DSH（桌面宿主 inject 与 headless 回退）、opencode、Hermes、Codex
- 跨机转发（remotes）、任务落盘、Bearer 鉴权
