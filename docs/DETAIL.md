# Agent Mesh

跨 agent、跨机器的任务总线。任意 agent 或脚本可以通过一个 HTTP 接口，把任务交给本机或另一台机器上的 DSH、opencode、Hermes、Codex、Antigravity（CLI / 桌面）等 agent 并取回结果；浏览器看板实时显示所有调用。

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
- **WorkBuddy 不支持**：WorkBuddy 5.13.2 桌面端没有面向外部程序的本地控制接口（会话服务只在私有 stdio、WBIPC 无会话通道、第三方扩展不能开机常驻、Electron app.asar 完整性校验），WorkBuddy 侧确认第三方无法实现真正的桌面会话桥；agent-mesh 不支持 WorkBuddy（0.4.0 曾加入的 workbuddy/workbuddy-desktop 适配器与登录助手不再属于受支持功能）。详见 [WORKBUDDY.md](WORKBUDDY.md)。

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
- Antigravity 桌面版需先运行 `agent-mesh-antigravity-sidecar` 安装桥（App 的 Automations 页会出现 `agent-mesh bridge`）；CLI 版需先安装并登录 `agy`
- 环境变量：`AGENT_MESH_CONFIG`、`AGENT_MESH_DATA_DIR`、`AGENT_MESH_PORT`、`AGENT_MESH_HOST`、`AGENT_MESH_TOKEN`、`DSH_HOME`

## 接口

- Gateway：`/health`、`/agents`、`/agents/:id/sessions`（opencode / antigravity-desktop / dsh）、`/send`、`/tasks/:id`、`/tasks/:id/cancel`、`/tasks`、`/dashboard`、`/dashboard/data`
- DSH 会话列表：`GET /agents/dsh/sessions?limit=20` → `{ agent:"dsh", supported:true, sessions:[{ id, title, cwd, createdAt, updatedAt, running }] }`（时间 ms；按 updatedAt 倒序；剔除 blank 与归档）
- 任务取消：`POST /tasks/:id/cancel` → 200 返回同构 task（`status:"cancelled"`、`result:null`、`error:null`、`cancelReason:"user"`、`cancelledAt`、`cancellable:false`）；409 `not_cancellable`（已结束或非本地 headless 子进程任务）；404
- DSH 插件：`POST /dsh-mesh/inject`、`GET /dsh-mesh/session-tail`（`auth: required`，仅 owner Peer）
- DSH 注入体：`{ "sessionId": "session-…", "message": "…", "mode": "queue" | "steer", "wait": true, "timeoutMs": 300000 }`

## 安全性

- gateway 默认只监听本机回环；非回环请求必须带 Bearer token
- 插件托管的 gateway 通过父进程 IPC 注入 DSH 会话，不开放新的免鉴权接口
- Antigravity sidecar 桥只监听 127.0.0.1 并校验 bridge token；它只为已启用的 Antigravity sidecar 工作
- 任务取消只终止本任务登记的 headless child 进程树，不按进程名查杀；DSH 注入会话/桌面进程没有 child 句柄，取消返回 409 而不 kill 任何东西
- 配置文件可能含 token/机器地址，不要提交到公开仓库

## 相关链接

- GitHub：<https://github.com/tanson515/agent-mesh>
- npm：<https://www.npmjs.com/package/@tanson515/agent-mesh>
- 市场条目：`tanson515/agent-mesh`

## 变更记录

- 2027-01-02（更正）：明确**不支持 WorkBuddy**。WorkBuddy 5.13.2 桌面端没有面向外部程序的本地控制接口（daemon 会话服务只在私有 stdio、WBIPC 无会话通道、第三方扩展不能常驻、app.asar 完整性校验），官方也未提供本地桥；0.4.0 曾加入的 workbuddy/workbuddy-desktop 适配器、登录助手及「本地桥契约」不再属于受支持功能。README/本文件/agents.example/locale/mesh-mcp 已同步改为不支持声明。依据：老板 2027-01-02 指示与 WorkBuddy 真桥报告。
- 2027-01-02：0.4.0 新增 WorkBuddy 接入：`workbuddy`（CLI headless `--print --output-format json`，解析 JSON 数组/NDJSON，续聊/取消/自动探测 CLI 安装目录）、`workbuddy-desktop`（按 `docs/WORKBUDDY.md` 本地桥协议 v1 的适配器，待 WorkBuddy 侧实现桥）、`agent-mesh-workbuddy-login` 登录助手；更新 README 中英文、`docs/WORKBUDDY.md`（给 WorkBuddy 侧的桥规格与实现要求）、`agents.example.json`、`locale`、MCP/CLI 文案。实测：本机 WorkBuddy 5.13.2 真实 CLI `--print` 7.75s 返回 `VERIFY_WB_ADAPTER_20270102_OK`、续聊 5.4s 返回 `VERIFY_WB_ADAPTER_RESUME_OK`；`npm test` 五套全过（新增 `test/workbuddy.test.mjs` 用假 CLI/假桥）。桌面桥未在真实 WorkBuddy 上实测（5.13.2 无桥）。依据：老板 2027-01-02 指示与 WorkBuddy 两轮调研。
- 2026-12-30：0.3.0 在 DSH 0.4.0-rc.2 实机验收通过（老板 01:18 升级重启；4317 `/health`=0.3.0/ipc true；`GET /agents/dsh/sessions` supported:true 真实会话、limit=200 与 1974 归档零交集；真实 `/send agent=dsh` headless `--json` 10.8s 返回新 sessionId；同测试会话 IPC 注入续聊 6.2s 成功；取消路由 404/409 探测正常）。据此更新「安装与运行」的 DSH 要求说明；0.4.0 正式版仍待未来冒烟。依据：`e2e-live-20261230/验收记录.md`。
- 2026-12-29：0.3.0 文档更新：新增 DSH 原生会话列表（`GET /agents/dsh/sessions`）与任务取消（`POST /tasks/:id/cancel`）说明、DSH 兼容性（0.3.0-rc.5 实机验证；0.4.0-rc.2 接口/源码核对，未实机运行）、要求 DSH 改为 `>=0.2.3 <0.5.0`、安全性补取消边界。依据：老板 2026-12-29 升级 agent-mesh/兼容 DSH 0.4.0/补齐 DSH 会话列表与任务取消的指示；12-29 误派活复盘。
