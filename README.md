# agent-mesh

简体中文 | [English](README.en.md)

**跨 agent、跨机器的任务中转站（任务总线）**：任意 agent 或脚本可以通过同一套简单 HTTP 接口，把任务交给本机或另一台机器上的 DSH、opencode、Hermes、Codex 等 agent，取回结果，并用实时看板观察全部调用。

它不只会服务 DSH。DSH 插件只是把 **网关 + DSH 会话注入** 打包在一起，让 DSH 用户装一个插件就能用；同样的网关、CLI 和 MCP 也能给其他 agent / 脚本使用。

```
调用方（任意 agent / 脚本 / CLI）
        │  POST /send {agent:"d70/opencode", message:"..."}
        ▼
┌─────────────────────────┐
│ gateway（每台机器一个）  │  注册表：agent 名 → 本机适配器 或 远端 gateway
│  :4317                  │
└───────────┬─────────────┘
            │  本机：直接调用             远端：转发到对方 /send，再轮询 /tasks/:id
            ▼
   DSH / opencode / Hermes / Codex / Antigravity（CLI + 桌面）
```

- **跨机**：每台机器跑一个 gateway；`机器名/agent` 会转发到那台机器并把结果取回。
- **跨 agent**：内置 DSH、opencode、Hermes、Codex、Antigravity（CLI：`antigravity`；桌面 App：`antigravity-desktop`）适配器；新增 agent 只需在 `agents.json` 增加配置。
- **任务异步、结果落盘**：`POST /send` 返回 `taskId`，结果保存在 `data/tasks/`，重开 gateway 后仍可查最近任务。
- **实时看板**：`http://127.0.0.1:4317/dashboard`
- **零依赖**：只需要 Node 18+，没有第三方 npm 依赖。
- **DSH 一体插件**：安装 `@tanson515/agent-mesh` 即包含网关、DSH 会话注入路由、看板、CLI 和 MCP bridge；DSH 加载插件时会自动把网关跑起来。

## 安装

### 方式 A：在 DSH 里作为插件安装（推荐）

在 DSH 插件市场搜索 **agent-mesh**（条目 `tanson515/agent-mesh`），或直接：

```powershell
dsh plugin add @tanson515/agent-mesh
```

要求 DSH `>= 0.2.3`。安装并加载（必要时重启 DSH）后：

- 插件自动启动内置的 agent-mesh gateway（默认 `127.0.0.1:4317`）
- 自动安装 DSH 会话注入和只读会话 tail 路由（`POST /dsh-mesh/inject`、`GET /dsh-mesh/session-tail`）
- 网关通过 DSH 进程内的 IPC 调用 `sessionController.prompt`，因此可以继续桌面会话，不怕 headless CLI 无法续接桌面会话的问题
- 默认配置在 `$DSH_HOME/agent-mesh/agents.json`（通常 `~/.dsh/agent-mesh/agents.json`），首次会自动生成；任务记录在 `$DSH_HOME/agent-mesh/data/`，日志在 `$DSH_HOME/agent-mesh/logs/gateway.log`
- 如果配置端口上已经有一个外部 gateway 在运行，插件不会重复启动，并在日志中提示：要使用 DSH IPC 注入，请停掉外部 gateway 后重载插件
- 卸载/禁用插件时，插件会自动停掉由它启动的 gateway

> 如果 DSH 里已有 `dsh-mesh-inject` 插件，请不要再同时安装它；`dsh-mesh-inject` 已合并进 `@tanson515/agent-mesh`。

### 方式 B：独立使用（CLI / MCP）

```powershell
npm install -g @tanson515/agent-mesh
# 或直接 npx
```

安装后提供命令：

| 命令 | 作用 |
|---|---|
| `agent-mesh` | CLI 客户端（查看 agent、发送任务、查任务、列会话） |
| `agent-mesh-gateway` | 单独启动 HTTP gateway |
| `agent-mesh-mcp` | MCP stdio server（供支持 MCP 的 agent 使用） |
| `agent-mesh-antigravity-sidecar` | 安装 / 卸载 Antigravity 桌面 sidecar 桥 |

也可以在仓库里直接运行：

```powershell
node gateway.mjs
node mesh.mjs agents
node mesh.mjs send opencode "看一下项目状态"
node mesh.mjs sessions opencode
node mesh.mjs tasks --limit 10
```

## 配置 `agents.json`

DSH 插件默认读取 `$DSH_HOME/agent-mesh/agents.json`（可通过 `AGENT_MESH_CONFIG` 覆盖）；独立运行 `node gateway.mjs` 时默认读取当前目录的 `agents.json`。可以从 [`agents.example.json`](agents.example.json) 复制修改：

```jsonc
{
  "machine": "my-laptop",            // 本机名字，跨机调用写 "名字/agent"
  "host": "127.0.0.1",               // 跨机时改 0.0.0.0（或局域网地址）
  "port": 4317,
  "token": "",                       // 跨机必须设置；空 token 只允许本机回环
  "defaultTimeoutMs": 1800000,
  "agents": {
    "opencode": { "type": "opencode", "host": "127.0.0.1", "port": 4096, "cwd": "D:\\work" },
    "hermes":   { "type": "hermes", "command": "hermes", "cwd": "D:\\work", "source": "cli" },
    "codex":    { "type": "codex", "command": "codex", "cwd": "D:\\work" },
    "dsh":      { "type": "dsh" },
    "antigravity":         { "type": "antigravity" },
    "antigravity-desktop": { "type": "antigravity-desktop" }
  },
  "remotes": {
    "d70": { "url": "http://100.x.x.x:4317", "token": "同一串 token" }
  }
}
```

- DSH 插件自动启动网关时，DSH 会话（含桌面会话）通过 IPC 注入，`dsh` 只需 `{ "type": "dsh" }`；没有 `session` 的任务才会走 headless。
- 独立的 `agent-mesh-gateway` 进程没有 DSH IPC 通道，不能靠 HTTP 绕过 DSH 的 owner 鉴权；要续接 DSH 桌面会话，请用 DSH 插件加载的网关。
- `opencode` 需要先运行 `opencode serve --port 4096 --hostname 127.0.0.1`；Hermes / Codex 使用各自 CLI 登录态。
- 可用环境变量：`AGENT_MESH_CONFIG`、`AGENT_MESH_DATA_DIR`、`AGENT_MESH_PORT`、`AGENT_MESH_HOST`、`AGENT_MESH_TOKEN`；插件还识别 `DSH_HOME`、`AGENT_MESH_HOME`。
- 跨机时两台机器设置相同 `token` 并在各自 `remotes` 里添加对方；不要把含真实 token 的 `agents.json` 提交到仓库。

### Antigravity 接入（0.2.2 新增）

**CLI（`type: "antigravity"`）**

- 先安装官方 Antigravity CLI（`agy`）并完成登录（`agy login --status` 应显示已登录）。
- 最小配置 `{ "type": "antigravity" }`：Windows 上会自动找 `%LOCALAPPDATA%\agy\bin\agy.exe`，也可以 `command` 写绝对路径；`commandArgs` 可加前置参数（wrapper/测试用）。
- 可选：`model`（必须是 `agy models` 输出的 slug，例如 `gemini-4-hydrogen-low`；桌面那套 `flash_lite/flash/pro` tier 别名 CLI 不认）、`effort`、`agent`、`mode`（accept-edits/auto/plan）、`cwd`、`sandbox`、`skipPermissions`、`disableSlashCommands`（默认 true）、`timeoutMs`。
- 请求走 `--input-format stream-json --output-format stream-json`，stdin 送一条 user 事件（不占 Windows 命令行长度）；续聊传 `session`（→ `--conversation`）。适配器只认 `result.status === "SUCCESS"`：`agy` 在模型错误/超时时也可能 exit 0，必须看信封；找不到 result 事件同样报错。stderr 里是诊断信息，会保留在 `meta.stderr`。
- 长任务的等待超时 `timeoutMs` 会同时设给 `--print-timeout`（略小于 gateway 计时器，让 CLI 自己输出结构化错误）。

**桌面 App（`type: "antigravity-desktop"`）**

- 先安装 sidecar 桥：运行全局命令 `agent-mesh-antigravity-sidecar`（或 `node <包路径>/antigravity-sidecar/install.mjs`）。它把 `bridge.mjs` / `sidecar.json` 装到 `~/.gemini/config/sidecars/agent-mesh-bridge/`，并在 `~/.gemini/config/config.json` 中打开 `sidecars.agent-mesh-bridge.enabled`。Antigravity App 正在运行时会自动拉起它（App → **Automations** 页可见 `agent-mesh bridge`）；卸载用 `agent-mesh-antigravity-sidecar --uninstall`。
- 最小配置 `{ "type": "antigravity-desktop" }`。可选：`defaultModel`（默认 `flash`）、`model`、`projectId`、`environmentId`、`tags`、`titlePrefix`、`bridgeFile`、`appDataDir`、`maxMessageChars`（默认 24000）。
- 新会话走 `CreateConversation`，会出现在桌面 App 的会话列表；续聊传 `session` = 桌面会话 id。消息由桥调用 `agentapi send-message --as-user` 投递，所以桌面会话里收到的是**你本人身份的用户消息**（`USER_INPUT`），不是系统通知。
- 目标会话必须 `RUN_STATE_IDLE` 才会发送；正忙或不存在直接报错（本次不发送消息，不误取别人那一轮）。回复从本地 `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript_full.jsonl` 读回（取本轮最后一个 `PLANNER_RESPONSE`），**这是 Antigravity 自己的文件、非公开契约，升级可能变**。
- 限制：`agentapi` 走命令行，单条消息默认最多 24000 字符（`maxMessageChars` 可调，太大会撞 Windows 32K 限制）；消息不能以 `-` 开头；需要审批的工具会停在 `RUN_STATE_RUNNING` 等人点（超时报错，没有取消接口）；不能指定 `cwd`（新桌面会话默认 `outside-of-project`、`workspaceUris: []`）。
- sidecar 桥只监听 `127.0.0.1`，每个请求要带 `bridge.json` 里的随机 token；`bridge.json` 位于 `~/.gemini/antigravity/sidecar_data/agent-mesh-bridge/data/bridge.json`，gateway 每次调用重读（端口/token 随 App 重启变化会自动跟上）。

## HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 存活、机器名、版本、agent/remote 列表；插件托管的网关还返回 `ipc: true` |
| GET | `/agents` | 本机 agent + 远端在线状态（含 RTT） |
| GET | `/agents/:id/sessions?limit=20` | 会话列表（opencode、antigravity-desktop 支持） |
| POST | `/send` | `{agent, message, session?, waitTurn?, cwd?, model?, timeoutMs?}` → `{taskId}` |
| GET | `/tasks/:id` | 单任务状态/结果 |
| GET | `/tasks?limit=20&agent=` | 最近任务 |
| GET | `/dashboard` | 实时看板（需要 token 时支持 `?token=`） |
| GET | `/dashboard/data?limit=200` | 看板数据 JSON |

鉴权：`Authorization: Bearer <token>`；本机回环访问放行，非回环必须配置 token。

示例：

```powershell
curl.exe -s http://127.0.0.1:4317/send -H "Content-Type: application/json" -d '{"agent":"dsh","session":"session-...","message":"继续把测试跑完"}'
curl.exe -s http://127.0.0.1:4317/tasks/t_xxx
```

DSH 插件另外在 DSH 自己的 WebServer 上注册 `POST /dsh-mesh/inject` 与 `GET /dsh-mesh/session-tail`（`auth: required`，仅 owner Peer）；网关自身通过 IPC 完成桌面会话注入，不依赖这两个路由的 HTTP 鉴权。

## DSH 原生工具（MCP）

包内自带 `mesh-mcp.mjs`（也可用全局命令 `agent-mesh-mcp`），给支持 MCP 的 agent 提供 `list_agents`、`send_task`、`get_task`、`list_sessions`、`list_tasks` 工具。DSH 中可按已有方式通过 `@deepseek-ai/dsh-mcp-client` 接入（示例见下；需重启或重载 DSH 生效）：

```yaml
- insert:
    - id: mesh-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: mesh
        transport: stdio
        command: 'C:\nvm4w\nodejs\node.exe'
        args: ['<安装目录>/node_modules/@tanson515/agent-mesh/mesh-mcp.mjs']
        toolCallTimeoutMs: 2400000
        failOnStartupError: false
        reconnect:
          enabled: true
```

MCP 客户端默认连接 `http://127.0.0.1:4317`；可用 `AGENT_MESH_URL`、`AGENT_MESH_TOKEN` 覆盖。

## 会话可见性

| agent | 处理 |
|---|---|
| Hermes | 新建会话带 `--source cli`（`agents.json` 的 `source`） |
| DSH | headless 会话写全局 store；桌面会话通过插件 IPC 注入 |
| opencode | 普通 session |
| Codex | `codex exec` 后把 `~/.codex/state_5.sqlite` 中该 thread 的 source 改标为 `cli` 并刷新时间戳；Codex 桌面重开后可见 |
| Antigravity CLI | `agy` headless 的 stream-json 会话；只存在 CLI 自己的会话存储里，不出现在桌面 App 列表 |
| Antigravity 桌面 | sidecar 桥以用户身份 (`--as-user`) 发进桌面 App 的会话；回复读 `transcript_full.jsonl` |

## 安全

- gateway 默认监听 `127.0.0.1`；空 token 时只接受本机回环请求。
- 跨机必须配置同一个随机 token；不要直接把 4317 暴露到公网。
- DSH 插件注册的 `/dsh-mesh/*` 路由要求 `auth: required` 且仅 owner Peer 可调用。
- 插件托管网关的 DSH 会话注入走父进程 IPC，不开放新的免鉴权 HTTP 入口。
- Antigravity sidecar 桥只绑 `127.0.0.1` 并要求 `bridge.json` 随机 token；不要让 bridge.json 或整份 sidecar 目录外泄。
- `agents.json` 可能含 token / 机器地址，已被 `.gitignore` 排除。

## 开发 / 校验

```powershell
node --check index.js gateway.mjs mesh.mjs mesh-mcp.mjs && node --check antigravity-sidecar/bridge.mjs && node --check antigravity-sidecar/install.mjs
node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'));JSON.parse(require('fs').readFileSync('locale/en.json','utf8'));JSON.parse(require('fs').readFileSync('locale/zh.json','utf8'))"
```

## License

MIT

## 变更记录

- 2026-12-26：新增中英文双语说明：中文版 `README.md`（本文件）与英文版 `README.en.md`，顶部互相提供语言切换；命令表补上 0.2.2 新增的 `agent-mesh-antigravity-sidecar`。依据：老板 2026-12-26「github上需要写中英文双版面的说明」。
