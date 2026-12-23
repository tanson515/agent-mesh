# Changelog

## 2026-12-23

### feat: 0.2.0 — 合并 dsh-mesh-inject，成为带 DSH 插件的 agent-mesh 主项目

- **仓库定位**：agent-mesh 是主项目（跨 agent、跨机器任务总线），`dsh-mesh-inject` 不再是独立项目，而是本包内置的 DSH 插件入口。
- **新增 DSH 插件 bundle**（`index.js`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`docs/DETAIL.md`）：
  - 加载插件时自动启动包内 `gateway.mjs`；DSH 关闭/插件卸载时停止它启动的网关。
  - 默认读取 `$DSH_HOME/agent-mesh/agents.json`，首次自动生成；任务记录与网关日志在 `$DSH_HOME/agent-mesh/{data,logs}`。
  - 若端口已有外部 gateway，则跳过启动并提示；不重复拉起。
- **DSH 会话注入**：gateway 由插件托管时通过 Node IPC 调用宿主 `sessionController.prompt` / `sessionQuery`，避免 HTTP 路由在 `auth: required` 下的 401；保留 `POST /dsh-mesh/inject` 与 `GET /dsh-mesh/session-tail`（owner Peer 鉴权），以及 `/dsh-mesh/*` 路由。
- **npm 包**：`@tanson515/agent-mesh@0.2.0`，`engines` 增加 `dsh >=0.2.3`；新增 `agent-mesh-mcp` bin，`files`/`exports` 包含插件与全部网关文件。
- **配置/文档**：README 突出「不以 DSH 为限」的跨 agent、跨机器定位，补充插件自动启动、配置路径、DSH IPC、MCP 配置与安全说明；旧 `dsh-mesh-inject` 标记合并。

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
