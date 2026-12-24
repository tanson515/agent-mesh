# Changelog

## 2026-12-25

### fix: 0.2.1 — 续接已有 opencode v2 会话（不再误走 v1 接口；长会话也能识别新回复）

- **根因**：`gateway.mjs` 的 `opencodeSend` 只在「新建会话」成功访问 `/api/session` 时置 `isV2=true`；任务带 `session` 续接已有会话时跳过了版本判定，`isV2=false` 导致走旧版 `POST /session/{id}/prompt_async`。当前 opencode 桌面版 v2 不支持该旧路由，返回 HTTP 405，消息没有送达；新建会话路径不受影响。
- **修复**：抽出 `opencodeReadMessages`，读取已有会话历史时同时返回命中的 API 版本（v2 `/api/session/:id/message` 的 `{data:[]}`，或 v1 数组）；`opencodeSend` 对指定会话先读历史、以实际命中的版本决定发送路由，无历史可判时只做 `GET /api/session?limit=1` / `GET /session` 只读探测。v2 发送继续用 `POST /api/session/:id/prompt {text}` + 轮询，v1 保留 `prompt_async` 旧路。
- **同轮实测追加**：405 修复后，真实长会话发消息已成功、opencode 也回了，但任务仍一直 `running`。原因是 v2 消息接口默认只返回最近 50 条，新增 assistant 回复的同时旧消息被挤出窗口，assistant 数量不变；`opencodePollReply` 用“assistant 数量 > 发送前基线”判断新回复，永远不成立。改为保存发送前的 assistant `id` 集合 + 最新时间（`opencodeBaselineOf` / `opencodeNewAssistants`），按“没见过的 id”认新回复；无 id 旧接口退回时间或数量判断。结果里的 `baselineAssistants` 仅作统计。
- **再追加（真实重跑又抓到）**：消息已能 6 秒内返回，但拿到的是半句进度「我会再做一次严格只读复查…」，不是最终答复。v2 的中间 assistant 消息也带 `finish:"tool-calls"`，旧逻辑 `Boolean(latest.finish)` 把任意 finish 当结束。修复为：`finish` 为 `tool-calls`（兼容 `tool_calls`）时绝不提前返回，只认非 tool-calls 的终结原因（如 `stop`）或其后的本轮 `idle`；无 finish 的旧格式才退回“有文本且无运行中工具”。实测最终 `stop` 长答复 1.7K 字被完整取回。
- **同轮最终追加**：拿到的是最终答复但只剩开头 84 字、句子中断。真实 v2 会在正文仍流式写入时先暴露 `finish:"stop"`（`time.completed` 尚未落）；实测约 2.6 秒后正文写全并在末尾追加 `type:"idle"`。现对 v2 只在「最新 assistant 之后出现本轮 idle」才取回正文；不再用 finish=stop 提前收工。v1 没有 idle，继续按 finish/tool 回退。
- **回归**：新增 `test/opencode.test.mjs`，真实启动 gateway 对接假 opencode v2 HTTP 服务（初始正好 50 条消息、先返回 `finish:"tool-calls"` 中间消息、400ms 后先给只含半句且 `finish:"stop"` 的流式消息、再过 250ms 才补全正文并追加 `idle`、窗口始终截断到 50 条），断言续接已有 `session` 走 `/api/session/:id/prompt`、携带 Basic 认证、旧 `/session/` 路由零命中、不把中间进度或半截正文当完成、窗口满时仍能拿到完整最终回复；`npm test` 同时跑 DSH IPC 插件测试与此回归。
- **范围**：本提交把本机已部署的 opencode 认证 + v2 轮询热修一并纳入公开源码（此前只热修在安装目录，导致公开 0.2.0 包缺少它）；不含其他改动。0.2.1 已于 2026-12-25 发布到 npm 官方源（staged publishing，经安全密钥批准）。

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
