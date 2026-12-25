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

## 安装与运行

- 插件市场搜索 **agent-mesh**，或 `dsh plugin add @tanson515/agent-mesh`
- 要求 DSH `>= 0.2.3`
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
- 可加 `opencode` / `hermes` / `codex` / `antigravity` / `antigravity-desktop` 等类型，详见包内 README
- Antigravity 桌面版需先运行 `agent-mesh-antigravity-sidecar` 安装桥（App 的 Automations 页会出现 `agent-mesh bridge`）；CLI 版需先安装并登录 `agy`
- 环境变量：`AGENT_MESH_CONFIG`、`AGENT_MESH_DATA_DIR`、`AGENT_MESH_PORT`、`AGENT_MESH_HOST`、`AGENT_MESH_TOKEN`、`DSH_HOME`

## 接口

- Gateway：`/health`、`/agents`、`/send`、`/tasks/:id`、`/dashboard`、`/dashboard/data`
- DSH 插件：`POST /dsh-mesh/inject`、`GET /dsh-mesh/session-tail`（`auth: required`，仅 owner Peer）
- DSH 注入体：`{ "sessionId": "session-…", "message": "…", "mode": "queue" | "steer", "wait": true, "timeoutMs": 300000 }`

## 安全性

- gateway 默认只监听本机回环；非回环请求必须带 Bearer token
- 插件托管的 gateway 通过父进程 IPC 注入 DSH 会话，不开放新的免鉴权接口
- Antigravity sidecar 桥只监听 127.0.0.1 并校验 bridge token；它只为已启用的 Antigravity sidecar 工作
- 配置文件可能含 token/机器地址，不要提交到公开仓库

## 相关链接

- GitHub：<https://github.com/tanson515/agent-mesh>
- npm：<https://www.npmjs.com/package/@tanson515/agent-mesh>
- 市场条目：`tanson515/agent-mesh`
