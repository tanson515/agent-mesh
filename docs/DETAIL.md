# Agent Mesh

跨 agent、跨机器的任务总线。任意 agent 或脚本可以通过一个 HTTP 接口，把任务交给本机或另一台机器上的 DSH、opencode、Hermes、Codex、Antigravity（CLI / 桌面）、WorkBuddy（CLI / 桌面桥）等 agent 并取回结果；浏览器看板实时显示所有调用。

## 这个插件带什么

安装 `@tanson515/agent-mesh` 就同时获得：

- **agent-mesh gateway**：默认 `127.0.0.1:4317`，负责调度本机 agent、转发远端任务、保存任务记录
- **DSH 会话注入**：`POST /dsh-mesh/inject` 与只读的 `GET /dsh-mesh/session-tail`（DSH owner 鉴权）
- **DSH 桌面会话续接**：插件自动启动 gateway，并通过父进程 IPC 调用 `sessionController.prompt`，让桌面会话继续处理任务
- **实时看板**：`http://127.0.0.1:4317/dashboard`
- **CLI / MCP**：`agent-mesh`、`agent-mesh-gateway`、`agent-mesh-mcp`，以及包内 `mesh.mjs` / `mesh-mcp.mjs`
- **Antigravity 适配器（0.2.2）**：`antigravity`（`agy` CLI headless，stream-json）；`antigravity-desktop`（桌面 App 会话，通过包内 `antigravity-sidecar` 桥以用户身份 `--as-user` 发消息）
- **DSH 原生会话列表（0.3.0）**：`GET /agents/dsh/sessions?limit=20`（仅插件托管网关；经父进程 IPC 调宿主 `sessionController.list` + `sessionQuery.readTitleSnapshots`，只读，剔除空白与已归档会话；独立网关返回 `supported:false`）
- **运行中 headless 任务取消（0.3.0）**：`POST /tasks/:id/cancel`（只取消 agent-mesh 自己启动的本地 headless 子进程任务：`hermes` / `codex` / `antigravity` CLI / `dsh` headless；只终止本任务登记的 child 进程树，不 kill 主 DSH/桌面进程、DSH 注入会话或其他任务）
- **WorkBuddy 适配器（0.4.0）**：`workbuddy`（WorkBuddy 5.13.2 随附 CLI 的 headless `--print --output-format json`，支持新建/续聊 `--resume`/取消；独立 CLI 登录，与桌面端登录态分开；`result.text`/`sessionId` 回填；默认 `dontAsk`、`--strict-mcp-config` + 空 MCP 防递归）
- **WorkBuddy 桌面桥适配器（0.4.0）与内置桥（0.5.0）**：`workbuddy-desktop`（按 [WORKBUDDY.md](WORKBUDDY.md) 的本地桥契约 v1：`GET /sessions`、`POST /sessions`、`POST /sessions/{id}/messages`，`GET /agents/workbuddy-desktop/sessions` 走桥；只接受回环 URL + Bearer token）。**0.5.0 起桥已内置**（`workbuddy-bridge.mjs`，bin `agent-mesh-workbuddy-bridge`）：网关在配置了 `workbuddy-desktop` 时自动把它作为子进程拉起、网关退出/重载时停止并清理自己写的 endpoint；已有健康外部桥（如 WorkBuddy 侧 `workbuddy-desktop-bridge`）则复用；桥启动失败只记日志并退避重试（不影响网关和其它 agent），90 秒未就绪重启；`--parent-pid` 让桥在网关被强杀时自清理。桥经 WorkBuddy 内置端云远程控制通道 edge-sync + channel-sdk（非公开 OpenAPI；写 `~/.workbuddy/bridge/endpoint.json`）；需要 WorkBuddy 桌面已安装、已登录、在运行，桥运行需 Node 20+（`workbuddyBridge.nodePath` 可指定）；开关 `bridgeAutoStart:false` / `workbuddyBridge.autoStart:false`。本机 0.5.0 实测列真实桌面会话、新建/续聊通过。
- **WorkBuddy 登录助手（0.4.0）**：`agent-mesh-workbuddy-login`（`workbuddy-login.mjs`）临时启动随附 CLI 的 `--serve`，走账号登录 API 打开浏览器授权并把登录态交给 CLI 自己保存

## 安装与运行

- 插件市场搜索 **agent-mesh**，或 `dsh plugin add @tanson515/agent-mesh`
- 要求 DSH `>= 0.2.3 < 0.5.0`（已适配 0.3.x/0.4.x；**0.4.0-rc.2 已于 2026-12-30 实机验证通过**；0.4.0 正式版尚未发布；验证范围见包内 README「DSH 兼容性」）
- 加载插件后会自动启动内置 gateway；默认配置文件在 `$DSH_HOME/agent-mesh/agents.json`，首次自动生成
- 如果配置端口已有外部 gateway 监听，插件不会重复启动，并在日志里提示停掉外部 gateway 以启用 DSH IPC 注入
- 禁用/卸载插件时会停掉由插件启动的 gateway

## 配置

从包里的 `agents.example.json` 复制为 `$DSH_HOME/agent-mesh/agents.json`，按本机情况配置 `agents` 与 `remotes`。

最小示例：

```json
{
  "machine": "my-laptop",
  "host": "127.0.0.1",
  "port": 4317,
  "token": "",
  "agents": { "dsh": { "type": "dsh" } },
  "remotes": {}
}
```

- `token` 为空只允许本机回环访问；跨机时两端设置同一个随机 token 并监听局域网地址
- 可加 `opencode` / `hermes` / `codex` / `antigravity` / `antigravity-desktop` / `workbuddy` / `workbuddy-desktop` 等类型，详见包内 README 与 `docs/WORKBUDDY.md`
- Antigravity 桌面版需先运行 `agent-mesh-antigravity-sidecar` 安装桥（App 的 Automations 页会出现 `agent-mesh bridge`）；CLI 版需先安装并登录 `agy`
- WorkBuddy CLI 需先用 `agent-mesh-workbuddy-login` 登录一次（或 `node workbuddy-login.mjs`）；`workbuddy` 的 `configDir` 默认 `~/.workbuddy-cli`，不会出现在 WorkBuddy 桌面窗口。`workbuddy-desktop` 由网关按配置自动启动内置桥（`workbuddy-bridge.mjs`；WorkBuddy 桌面需已安装、已登录并运行；可用 `bridgeAutoStart:false` 或顶层 `workbuddyBridge.autoStart:false` 关闭，只连外部桥），详见 `docs/WORKBUDDY.md` 第二节
- 环境变量：`AGENT_MESH_CONFIG`、`AGENT_MESH_DATA_DIR`、`AGENT_MESH_PORT`、`AGENT_MESH_HOST`、`AGENT_MESH_TOKEN`、`DSH_HOME`

## 接口

- Gateway：`/health`、`/agents`、`/agents/:id/sessions`（opencode / antigravity-desktop / dsh / workbuddy-desktop）、`/send`、`/tasks/:id`、`/tasks/:id/cancel`、`/tasks`、`/dashboard`、`/dashboard/data`
- DSH 会话列表：`GET /agents/dsh/sessions?limit=20` → `{ agent:"dsh", supported:true, sessions:[{ id, title, cwd, createdAt, updatedAt, running }] }`（时间 ms；按 updatedAt 倒序；剔除 blank 与归档）
- 任务取消：`POST /tasks/:id/cancel` → 200 返回同构 task（`status:"cancelled"`、`result:null`、`error:null`、`cancelReason:"user"`、`cancelledAt`、`cancellable:false`）；409 `not_cancellable`（已结束或非本地 headless 子进程任务）；404
- DSH 插件：`POST /dsh-mesh/inject`、`GET /dsh-mesh/session-tail`（`auth: required`，仅 owner Peer）
- DSH 注入体：`{ "sessionId": "session-…", "message": "…", "mode": "queue" | "steer", "wait": true, "timeoutMs": 300000 }`

## 安全性

- gateway 默认只监听本机回环；非回环请求必须带 Bearer token
- 插件托管的 gateway 通过父进程 IPC 注入 DSH 会话，不开放新的免鉴权接口
- Antigravity sidecar 桥只监听 127.0.0.1 并校验 bridge token；它只为已启用的 Antigravity sidecar 工作
- WorkBuddy CLI 子进程只使用清理后的环境（剔除继承的 `CODEBUDDY_*`/`WORKBUDDY_*` 变量，包括桌面端凭证交接变量），使用独立配置目录与独立登录，不读写桌面端登录态；默认 `--strict-mcp-config` + 空 `mcpServers` 防递归，默认 `permissionMode=dontAsk`
- `workbuddy-desktop` 只接受回环 URL 并要求 endpoint 文件里的 Bearer token；内置桥只监听 127.0.0.1 随机端口、随机 Bearer token、endpoint 文件 0600，退出时只清理自己写的 endpoint（只复用外部桥时不杀外部桥、不删其 endpoint）；不要泄露 `~/.workbuddy/bridge/endpoint.json`；桌面桥任务不支持取消（返回 409 `not_cancellable`）
- 任务取消只终止本任务登记的 headless child 进程树，不按进程名查杀；DSH 注入会话/桌面进程没有 child 句柄，取消返回 409 而不 kill 任何东西
- 配置文件可能含 token/机器地址，不要提交到公开仓库

## 相关链接

- GitHub：<https://github.com/tanson515/agent-mesh>
- npm：<https://www.npmjs.com/package/@tanson515/agent-mesh>
- 市场条目：`tanson515/agent-mesh`

## 变更记录

- 2027-01-02：0.5.0 — 内置 WorkBuddy 桌面桥并随网关自动启停（`workbuddy-bridge.mjs`、`agent-mesh-workbuddy-bridge`；复用健康外部桥；`bridgeAutoStart`/`workbuddyBridge.autoStart` 开关；`nodePath`/`versionsDir` 配置；退出/重载清理 + `--parent-pid` 自清理；失败退避重试）；更新适配器、说明与安全边界。依据：老板 2027-01-02 指示「要」；本机 4399 临时网关实测与 `npm test` 六套全过。
- 2027-01-02 19:40（恢复支持）：WorkBuddy 侧提供 `workbuddy-desktop-bridge`（内置 edge-sync 端云远程控制通道 + channel-sdk），本机 4317 实测 `workbuddy-desktop` 列 7 条真实桌面会话、新建 `VERIFY_WB_DESKTOP_REAL_OK`、续聊 `VERIFY_WB_DESKTOP_REAL_RESUME_OK`；`workbuddy` CLI 仍可用。代码无改动；此前「不支持」声明作废，README/文档恢复支持说明、本机重新注册 workbuddy-desktop 并热重载网关。依据：WorkBuddy `workbuddy-desktop-official-channel-report.md` 与本机实测。
- 2027-01-02：0.4.0 新增 WorkBuddy 接入：`workbuddy`（CLI headless `--print --output-format json`，解析 JSON 数组/NDJSON，续聊/取消/自动探测 CLI 安装目录）、`workbuddy-desktop`（按 `docs/WORKBUDDY.md` 本地桥协议 v1 的适配器，待 WorkBuddy 侧实现桥）、`agent-mesh-workbuddy-login` 登录助手；更新 README 中英文、`docs/WORKBUDDY.md`（给 WorkBuddy 侧的桥规格与实现要求）、`agents.example.json`、`locale`、MCP/CLI 文案。实测：本机 WorkBuddy 5.13.2 真实 CLI `--print` 7.75s 返回 `VERIFY_WB_ADAPTER_20270102_OK`、续聊 5.4s 返回 `VERIFY_WB_ADAPTER_RESUME_OK`；`npm test` 五套全过（新增 `test/workbuddy.test.mjs` 用假 CLI/假桥）。桌面桥未在真实 WorkBuddy 上实测（5.13.2 无桥）。依据：老板 2027-01-02 指示与 WorkBuddy 两轮调研。
- 2026-12-30：0.3.0 在 DSH 0.4.0-rc.2 实机验收通过（老板 01:18 升级重启；4317 `/health`=0.3.0/ipc true；`GET /agents/dsh/sessions` supported:true 真实会话、limit=200 与 1974 归档零交集；真实 `/send agent=dsh` headless `--json` 10.8s 返回新 sessionId；同测试会话 IPC 注入续聊 6.2s 成功；取消路由 404/409 探测正常）。据此更新「安装与运行」的 DSH 要求说明；0.4.0 正式版仍待未来冒烟。依据：`e2e-live-20261230/验收记录.md`。
- 2026-12-29：0.3.0 文档更新：新增 DSH 原生会话列表（`GET /agents/dsh/sessions`）与任务取消（`POST /tasks/:id/cancel`）说明、DSH 兼容性（0.3.0-rc.5 实机验证；0.4.0-rc.2 接口/源码核对，未实机运行）、要求 DSH 改为 `>=0.2.3 <0.5.0`、安全性补取消边界。依据：老板 2026-12-29 升级 agent-mesh/兼容 DSH 0.4.0/补齐 DSH 会话列表与任务取消的指示；12-29 误派活复盘。
