# agent-mesh

简体中文 | [English](README.en.md)

**跨 agent、跨机器的任务中转站（任务总线）**：任意 agent 或脚本可以通过同一套简单 HTTP 接口，把任务交给本机或另一台机器上的 DSH、opencode、Hermes、Codex、Antigravity、WorkBuddy 等 agent，取回结果，并用实时看板观察全部调用。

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
   DSH / opencode / Hermes / Codex / Antigravity（CLI + 桌面） / WorkBuddy（CLI + 桌面桥）
```

- **跨机**：每台机器跑一个 gateway；`机器名/agent` 会转发到那台机器并把结果取回。
- **跨 agent**：内置 DSH、opencode、Hermes、Codex、Antigravity（CLI：`antigravity`；桌面 App：`antigravity-desktop`）、WorkBuddy（CLI：`workbuddy`；桌面桥：`workbuddy-desktop`）适配器；新增 agent 只需在 `agents.json` 增加配置。
- **任务异步、结果落盘**：`POST /send` 返回 `taskId`，结果保存在 `data/tasks/`，重开 gateway 后仍可查最近任务。
- **实时看板**：`http://127.0.0.1:4317/dashboard`
- **DSH 原生会话列表（0.3.0）**：插件托管网关下 `GET /agents/dsh/sessions?limit=20` 返回近期 DSH 会话（排除已归档与空白会话）；独立网关没有 DSH 上下文时返回 `supported:false`。
- **运行中 headless 任务取消（0.3.0）**：`POST /tasks/:id/cancel` 只取消 agent-mesh 自己启动的本地 headless 子进程任务（`hermes` / `codex` / `antigravity` CLI / `dsh` headless），只终止该任务登记的 child 进程树。
- **WorkBuddy 接入（0.4.0；0.5.0 起自带桌面桥并随网关自动启动）**：`workbuddy` 走 WorkBuddy 随附 CLI 的 headless `--print`（新建/续聊/取消）；`workbuddy-desktop` 按 [docs/WORKBUDDY.md](docs/WORKBUDDY.md) 的本地桥契约 v1 对接 WorkBuddy 桌面端，**agent-mesh 0.5.0 起包内自带桌面桥 `workbuddy-bridge.mjs`（命令 `agent-mesh-workbuddy-bridge`）**：网关在配置了 `workbuddy-desktop` 时自动把桥作为子进程拉起、退出/重载时停止并清理 endpoint 文件；已有健康的外部桥则复用。桥利用 WorkBuddy 内置端云远程控制通道（`edge-sync` + `channel-sdk`，非公开 OpenAPI），需要 WorkBuddy 桌面端已安装、已登录且运行，桥运行需要 Node 20+。新增 `agent-mesh-workbuddy-login` 登录助手。
- **零依赖**：只需要 Node 18+，没有第三方 npm 依赖（内置 WorkBuddy 桌面桥需要 Node 20+）。
- **DSH 一体插件**：安装 `@tanson515/agent-mesh` 即包含网关、DSH 会话注入路由、看板、CLI 和 MCP bridge；DSH 加载插件时会自动把网关跑起来。

## 安装

### 方式 A：在 DSH 里作为插件安装（推荐）

在 DSH 插件市场搜索 **agent-mesh**（条目 `tanson515/agent-mesh`），或直接：

```powershell
dsh plugin add @tanson515/agent-mesh
```

要求 DSH `>= 0.2.3 < 0.5.0`（已适配 DSH 0.3.x 与 0.4.x，验证范围见下方「DSH 兼容性」）。安装并加载（必要时重启 DSH）后：

- 插件自动启动内置的 agent-mesh gateway（默认 `127.0.0.1:4317`）
- 自动安装 DSH 会话注入和只读会话 tail 路由（`POST /dsh-mesh/inject`、`GET /dsh-mesh/session-tail`）
- 网关通过 DSH 进程内的 IPC 调用 `sessionController.prompt`，因此可以继续桌面会话，不怕 headless CLI 无法续接桌面会话的问题
- 默认配置在 `$DSH_HOME/agent-mesh/agents.json`（通常 `~/.dsh/agent-mesh/agents.json`），首次会自动生成；任务记录在 `$DSH_HOME/agent-mesh/data/`，日志在 `$DSH_HOME/agent-mesh/logs/gateway.log`
- 如果配置端口上已经有一个外部 gateway 在运行，插件不会重复启动，并在日志中提示：要使用 DSH IPC 注入，请停掉外部 gateway 后重载插件
- 卸载/禁用插件时，插件会自动停掉由它启动的 gateway
- 如果配置了 `workbuddy-desktop`，网关还会自动启动包内自带的 WorkBuddy 桌面桥（见「WorkBuddy 接入」），随网关退出/重载而停止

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

### WorkBuddy 接入（0.4.0 新增；0.5.0 起自带桌面桥并随网关自动启动）

> 吐槽一句：WorkBuddy 实在是太封闭了——它桌面端连个像样的本地控制接口都不公开，我们只能利用它内置的端云远程控制通道（edge-sync + channel-sdk）做桥才把真实桌面会话接上。真不容易。

**CLI 模式（`type: "workbuddy"`）**

- 走 WorkBuddy 5.13.2 随附的 headless CLI（`...\resources\app.asar.unpacked\cli\bin\codebuddy`，只带 lite-wb 产物，没有 TUI/Web UI）。先给它单独登录一次：`npx -p @tanson515/agent-mesh@0.5.0 agent-mesh-workbuddy-login`（或在包目录 `node workbuddy-login.mjs`）。助手临时启动 CLI 自己的 `--serve`、打印浏览器授权链接；登录态由 CLI 保存到 `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info`，**与 WorkBuddy 桌面端登录态分开**，不影响桌面使用。
- 最小配置 `{ "type": "workbuddy" }`。可选：`cwd`、`configDir`（默认 `~/.workbuddy-cli`）、`nodePath`（默认 `node`；DSH 插件下建议写 `D:/tools/node/node.exe` 这类绝对路径）、`model`、`permissionMode`（默认 `dontAsk`）、`maxTurns`（默认 20）、`allowedTools`/`disallowedTools`、`mcpConfig`（默认空：`--strict-mcp-config` + `{"mcpServers":{}}`，防止递归）；`cliEntry`/`versionsDir` 不写时自动扫描 WorkBuddy 安装目录里最新版本的 CLI。
- 结果：`result.text` 是最终回复，`result.sessionId` 写入任务的 `session`，续聊传 `session`（CLI 用 `--resume`）；`result.meta.transport` 为 `workbuddy-cli`。CLI 的 `--output-format json` 实际输出是一个 JSON 数组（含 `message`/`reasoning`/`result` 等元素），适配器取 `type:"result"` 元素，并兼容 NDJSON/单对象。
- 失败判定不只看 exit code：未登录时 CLI 可能 exit 0、stdout 为空、stderr 写 `Authentication required...`；空输出/认证错误、`is_error:true`、非零退出都会记为任务 `error`。
- `POST /tasks/:id/cancel` 可用（本地 headless 子进程，复用 0.3.0 的取消机制）。CLI 会话存在 `configDir` 的 `projects/` 下，**不会出现在 WorkBuddy 桌面窗口**；`GET /agents/workbuddy/sessions` 返回 `supported:false`。

**桌面模式（`type: "workbuddy-desktop"`；0.5.0 起自带桌面桥并随网关自动启动）**

- WorkBuddy 5.13.2 没有公开的本地控制接口，但 agent-mesh 0.5.0 **已内置桌面桥 `workbuddy-bridge.mjs`（命令 `agent-mesh-workbuddy-bridge`）**：它利用 WorkBuddy 内置的端云远程控制通道（常驻扩展 `edge-sync` + 官方 `channel-sdk`，经 WBIPC `wb.request` 取凭证）驱动桌面 daemon 的真实会话管理（非 CLI、非 UI 自动化、不改数据库/安装文件），只听本机回环随机端口、随机 Bearer token，并写 `~/.workbuddy/bridge/endpoint.json`。协议见 [docs/WORKBUDDY.md](docs/WORKBUDDY.md)。
- **自动启停**：网关启动时只要 `agents` 里有 `workbuddy-desktop` 节点（未显式配置 `url`/`token`、未关闭自动启动），就会自动把桥作为子进程拉起，网关退出/重载时停止并清理它写的 endpoint 文件；如果端点已有健康的外部桥则直接复用、不重复启动。桥启动失败（WorkBuddy 桌面未安装/未登录/未运行）只记日志并退避重试，不影响网关和其它 agent。WorkBuddy 侧无需再写/启动桥。
- 配置：最小 `{ "type": "workbuddy-desktop", "cwd": "D:/workbuddy workspace" }`；可选 `endpointFile`（默认 `~/.workbuddy/bridge/endpoint.json`）、`bridgeAutoStart`（默认 true；`false` 只连外部桥）、`versionsDir`、`bridgeNodePath`、`bridgeCwd`、`timeoutMs`；顶层可选 `workbuddyBridge: { "autoStart": true, "nodePath": "...", "versionsDir": "..." }`。显式写 `url`/`baseUrl`/`token` 表示使用外部桥、不自动起桥。也支持单独运行桥：`node workbuddy-bridge.mjs --port 0 --cwd "..."`。
- 要求与风险：WorkBuddy 桌面端需已安装、已登录且正在运行；桥需要 Node 20+（默认用网关自身运行时，可用 `nodePath` 指定绝对路径）。桥依赖 WorkBuddy 内置端云通道（非公开 OpenAPI），WorkBuddy 大版本升级可能需同步适配；日志在 `$DSH_HOME/agent-mesh/logs/gateway.log`（前缀 `[workbuddy-bridge]`）。桌面桥任务不支持取消（`POST /tasks/:id/cancel` 返回 409 `not_cancellable`）。
- 本机实测（0.5.0）：4399 临时网关自动启动内置桥（父进程为网关）后列出 9 条真实桌面会话，新建任务返回 `VERIFY_WB050_AUTO_OK`（会话 `f52c5f36-40ae-4199-8138-95caadf33e7f`）、续聊返回 `VERIFY_WB050_AUTO_RESUME_OK`；网关关闭后桥退出、endpoint 被清理。已有健康外部桥时只复用不重复启动（`VERIFY_WB050_REUSE_OK` / `VERIFY_WB050_REUSE_RESUME_OK`，会话 `43404b3c-29ad-4219-bb72-1b77b34b9e03`）。

#### WorkBuddy 太封闭了：现在用的是什么、升级会怎样、坏了怎么改

**现在用的是什么（借用 WorkBuddy 的内部远程控制链路，不是公开 API）**

WorkBuddy 桌面端没有面向外部程序的本地控制接口：桌面会话服务只在它主进程 ↔ daemon 的私有 stdio 里；WBIPC 命名管道不提供会话通道；第三方扩展不能常驻；安装文件 `app.asar` 有完整性校验不能改。agent-mesh 0.5.0 的桥只能“借道” WorkBuddy **给自己手机 App / 小程序 / Web 远程控制桌面**用的那条内置链路：

| 环节 | 用到的 WorkBuddy 内部机制（截至 WorkBuddy 5.13.2） |
|---|---|
| 通道执行端 | 桌面常驻扩展 `edge-sync`（`<WorkBuddy versions>/<ver>/resources/app.asar.unpacked/resources/extensions/edge-sync/server/index.cjs`）；daemon 启动时 fork 它，订阅官方端云通道的 `executor:{deviceId}` 频道并执行远程指令 |
| SDK | 同一文件里的官方 `channel-sdk`（`SDK_VERSION`，本机 5.13.2 为 2.5.2）：桥只读读取该文件、在内存里追加导出后 `_compile` 加载，**不写回安装目录、不改 `app.asar`**；用它的 `handshake()` 连官方 wss 通道（地址由 SDK 内部决定） |
| 凭证 | WBIPC 命名管道（`~/.workbuddy/wbipc/endpoint.json` 的 `endpoint` + `ticket`，以 `session_hello` / `session_challenge` / `session_prove` 握手）调 `wb.request` 的 `http.fetch`，由桌面 daemon 带登录态请求 `POST /edge-cloud/credentials` 换 `connectToken`（`scopes: ["executor:<deviceId>"]`、`clientType:"web"`、`chSdkVersion`、`capabilities` 等） |
| 身份 | `~/.workbuddy/auth/workbuddy-desktop.info` 的 `account.uid`、`~/.workbuddy/device-id`；桥的 consumer deviceId 为 `wbmesh-<sha256(home\|workbuddy-desktop-bridge) 前 24 位>` |
| 远程指令 | 向 `executor:{deviceId}` 发 `session.create`、`prompt.submit`、`wb:conversations:list` / `get` / `requestEntries` / `cancelByUser` 等；消息由桌面 daemon 的真实 `ConversationService` 执行，所以桌面窗口可见、可续聊 |
| 对外接口 | 桥在 `127.0.0.1` 随机端口提供契约 v1（`GET /health`、`GET /sessions`、`POST /sessions`、`POST /sessions/{id}/messages`），随机 Bearer token，写 `~/.workbuddy/bridge/endpoint.json`（0600） |

以上全部是 **WorkBuddy 内部实现**：没有公开文档、没有兼容性承诺，等于“借它的远程控制通道开车”。不是 agent-mesh 不想走正经接口，是 WorkBuddy 没给。

**WorkBuddy 升级后可能发生什么**

- **小版本更新**：多数情况桥不受影响——每次启动都会扫描 WorkBuddy 安装目录里**最新版本**的 `edge-sync`，从内存加载当前版本自带的 `channel-sdk`，不绑定旧版本文件（`versionsDir` 可覆盖探测目录）。
- **但以下任一改动都会让桥失效或行为异常**：
  - `edge-sync` 扩展路径/入口改名（不再叫 `.../extensions/edge-sync/server/index.cjs`），或它不再导出 `init_lib` / `lib_exports`（桥在内存里注入 `module.exports.__chsdk` 后 `_compile`，并读取 `SDK_VERSION`、调用 `handshake`）；
  - 官方通道/凭证流程变化：`/edge-cloud/credentials` 的请求/响应字段（`connectToken` 等）、`handshake` 参数、`scopes` / `clientType`、`request()` 签名或返回结构改变；
  - 远程指令集改名或改结构：`session.create`、`prompt.submit`、`wb:conversations:list|get|requestEntries|cancelByUser|getPendingInfo` 的方法名/参数/返回字段（桥会解析 `items[].id/title/space.cwd/state/lastActivityAt`、`requests[].requestSeq`、`userMessage.content[].text`、`assistantMessage.content[].text`、`state`、`usage.details`、`responseModel.id/name` 等）；
  - WBIPC 管道变化：`~/.workbuddy/wbipc/endpoint.json` 的 `endpoint`/`ticket` 字段、握手消息（`session_hello` / `session_challenge` / `session_prove` / `session_hello_ack`）、`broker/GetPipe` 或 `c:wb.request/http.fetch` 改名/改参数；
  - 身份文件变化：`workbuddy-desktop.info` 的 `account.uid` 或 `device-id` 字段/位置改了；或登录态、设备绑定、远程控制开关策略变化（需要重新登录 / 启用远程控制 / 重新绑定设备）。
- **失效时的表现**：网关日志出现 `WorkBuddy desktop bridge not available (...)` 并退避重试（5s→10s→…→60s），或 `[workbuddy-bridge]` 行报 `未找到 WorkBuddy 内置 edge-sync/server/index.cjs`、`WBIPC endpoint.json 不可读`、`获取 channel-sdk 凭证失败`、`bridge listening` 后任务报错/超时；网关本身和其它 agent 不受影响。`workbuddy`（随附 CLI）适配器是另一条路（CLI 子进程），通常不受桌面桥失效影响。
- agent-mesh 对 `workbuddy-desktop` 只在 **WorkBuddy 5.13.2** 上实测过；更高版本未实测，遇到问题按下面步骤处理。

**升级后不能用了，怎么排查和改**

1. **先升级 agent-mesh**：看是否有新版本（README / Release 的 WorkBuddy 变更说明）。有更新优先升级——桥和网关已内置，升级后即自带修复；顶层 `workbuddyBridge.script` 也可指定自定义桥脚本。
2. **看日志定位在哪一层**：`$DSH_HOME/agent-mesh/logs/gateway.log` 搜 `WorkBuddy desktop bridge` 与 `[workbuddy-bridge]`（`not available (...)` 的上一行就是具体错误）。先确认 WorkBuddy 桌面端本身能正常打开、登录、手动聊天。再用临时端点手动跑一次桥（不影响网关）：`node workbuddy-bridge.mjs --port 0 --endpoint-file C:/Users/<you>/AppData/Local/Temp/wb-test-endpoint.json --cwd "D:/workbuddy workspace"`，看卡在 `loaded official channel-sdk ...`、`channel-sdk connected`、`bridge listening` 哪一步。
3. **`edge-sync` 路径/入口变了**：到 `D:/Program Files/WorkBuddy/versions/<新版本>/resources/app.asar.unpacked/resources/extensions/edge-sync/` 看实际文件名与结构。若目录换了，设置 `workbuddyBridge.versionsDir`（或环境变量 `WORKBUDDY_VERSIONS_DIR`）指向新的 `versions` 目录；若入口文件名/相对路径变了（如 `server/index.mjs`、`index.js`），改 `workbuddy-bridge.mjs` 的 `findEdgeSyncEntry()` 候选路径（它负责“找到并选最新的 `index.cjs`”）。
4. **`channel-sdk` 加载/连接失败**：只读打开新版 `edge-sync/server/index.cjs`，确认 `init_lib` / `lib_exports` 的导出名、`SDK_VERSION`、`handshake(...)` 和 `request(channel, payload, options)` 签名是否变了；按新版改 `loadOfficialChannelSdk()`（内存附加导出的那行）、`ensureSdk()`（`handshake` 参数、回调）、`fetchCreds()`（`POST /edge-cloud/credentials` 的 body 与 `connectToken` 解析）及 `remoteCall()`。若 SDK 从 CJS 改成 ESM 或拆了文件，改内存加载方式（仍然只读加载当前安装目录的版本）。
5. **WBIPC / 凭证链失败**（`WBIPC endpoint.json 不可读`、握手超时、`wb.request` 报错、`获取 channel-sdk 凭证失败`）：确认 `~/.workbuddy/wbipc/endpoint.json` 仍由运行中的桌面端写出且含 `endpoint`/`ticket`；对照新版看握手字段、管道名、`broker/GetPipe`、`c:wb.request/http.fetch` 是否改名或改参数，按需改 `WbipcClient`（握手、`rpcRaw`、`gatewayFetch`）。如果只是桌面没开/没登录，先打开并登录 WorkBuddy 桌面端（桥依赖桌面登录态，不是 CLI 登录态）。也确认 `~/.workbuddy/auth/workbuddy-desktop.info` 有 `account.uid`、`~/.workbuddy/device-id` 存在——字段改了改 `readDesktopIdentity()`。
6. **连上但指令失败**（日志有 `channel-sdk connected` 和 `bridge listening`，但新建/续聊/列会话报错、返回结构不对或一直超时）：只读查看新版 `app.asar` / `edge-sync` 里 `wb:conversations:` 与 `session.create`、`prompt.submit` 的实际方法名、参数和返回字段（用 `npx asar extract` 或 grep 只读提取，**不要写回安装目录、不要改 `app.asar`**）；对照改 `workbuddy-bridge.mjs` 的 `api.listSessions()`、`createSession()`、`sendMessage()`、`getConversation()`、`getHistory()` 与 `remoteCall()` 的 payload/字段解析（`requestSeq`、`userMessage.content`、`assistantMessage.content`、`state`、`usage`、`responseModel` 等）。若超时提示桌面端有 pending 项，转到 WorkBuddy 窗口处理权限/提问即可。
7. **改完怎么验证**：`node --check workbuddy-bridge.mjs`；`npm run check && npm test`（六套，含假桥 `test/workbuddy-bridge-auto.test.mjs`）；再起一个**临时端口**的网关（不要占 4317，例如复制 `agents.json` 把 `port` 改 4399、`host` 改 `127.0.0.1` 并换独立数据目录）调用 `GET /agents/workbuddy-desktop/sessions?limit=5` 与 `POST /send`（消息写“只回复 OK，不要调用任何工具”），确认 `result.text` 正确、`session` 非空、桌面窗口能看到会话；最后更新 CHANGELOG/README、提交、发版，并同步 npm、GitHub Release、插件市场 en/zh 条目。
8. **如果官方把这条通道彻底移除/改成不兼容**：给 WorkBuddy 提需求，让它在桌面 daemon 内提供受认证的本地桥（协议见 [docs/WORKBUDDY.md](docs/WORKBUDDY.md) 第三节）；agent-mesh 支持外部桥——节点写 `url`/`token`，或 `bridgeAutoStart:false` 关掉内置桥自己去连外部桥。**不要**改用 UI 自动化、直接改 `workbuddy.db` 或伪造 `projects/*.jsonl`——那不叫接入桌面会话，也不稳定。

> 以上维护入口都在包内 `workbuddy-bridge.mjs`（网关负责起停与探活在 `gateway.mjs`）；不再需要 WorkBuddy 侧的参考实现。

> 用户注册（`agents.json` 写法）、CLI 登录、给 WorkBuddy 侧的本地桥协议/实现要求与验收步骤，全部在 [docs/WORKBUDDY.md](docs/WORKBUDDY.md)。

## DSH 兼容性（0.3.0）

`engines.dsh`：`>=0.2.3 <0.5.0-0`（DSH 的插件版本校验使用 `semver.satisfies(..., { includePrerelease: true })`，因此接受 `0.4.0-rc.x`）。

| DSH 版本 | 验证状态 | 说明 |
|---|---|---|
| **0.4.0-rc.2（本机当前；2026-12-30 01:18 升级重启）** | **已验证（实机）** | 4317 网关 0.3.0（`ipc:true, managedBy:dsh-plugin`）；`GET /agents/dsh/sessions?limit=5` 返回 `supported:true` 真实近期会话；limit=200 校验：与 workspace v3 的 1974 条归档零交集、按 `updatedAt` 倒序；真实 `/send agent=dsh` 新 headless 会话 10.8s 返回 `VERIFY_DSH04_030_OK` + 新 `session-0b9f4bd2-…`（`meta.transport=dsh-headless-json`、`headlessJson:true`）；同测试会话 IPC 注入续聊 6.2s 成功（`meta.transport=dsh-plugin-ipc`、`injected:true`）；取消路由对已完成任务 409 `not_cancellable`、对不存在任务 404；`workspace.json` 已由 DSH 0.4 升为 v3 后接口正常 |
| 0.3.0-rc.5（升级前本机） | 升级前实机运行过 0.2.2；0.3.0 由自动化测试覆盖 | 0.3.0 未单独在 0.3.0-rc.5 宿主实机跑（老板从 0.3.0-rc.5 直接升到 0.4.0-rc.2）；`npm test` 四套全过（plugin 测试拉起真实 gateway 子进程 + mock DSH ctx；headless-cancel 测试用 fake CLI 验证 `--json` 与取消子进程树） |
| 0.3.x 其他版本 | 保留兼容（未逐版实跑） | `engines.dsh` 接受；所用宿主接口与 0.3/0.4 同源 |
| 0.4.0 正式版 | 尚未发布（截至 2026-12-30） | 发布后需在 0.4.0 正式版实机再冒烟一次 |
| `<0.2.3` 或 `>=0.5.0-0` | 不支持（engines 拒绝） | — |

**验证范围**：0.4.0-rc.2 是 2026-12-30 实机验证的版本（见上）；0.4.0 正式版尚未发布。静态核对未发现本插件使用 0.4 移除的 `Workspace.path/status()`、`agentLoop.create`、`ctx.timer`、`sessionSearch` 等接口。运行中子进程树的取消由 `headless-cancel.test.mjs` 用真实 fake 子进程（父+孙）验证；真实 4317 上只探测了 404/409，没有在生产上 kill 运行中任务。

- **Node**：gateway/CLI 零第三方依赖、`engines.node: >=18` 不变；DSH 插件随 DSH 自带 Node 运行（DSH 0.4 的 npm CLI 自身声明 `node: ^24.22.3 || >=26.13.1`，本机 Node 26.14.0 满足）。
- **0.4 数据提示**：DSH 0.4 首次启动会把 `workspace.json` / `schedule.json` 单向升到 v3，旧版无法回读；本插件只读 `archivedSessionIds`（经 `workspaceRegistry`），不写这两个存储文件；升级/回退前请按 DSH 官方指南备份。

## HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 存活、机器名、版本、agent/remote 列表；插件托管的网关还返回 `ipc: true` |
| GET | `/agents` | 本机 agent + 远端在线状态（含 RTT） |
| GET | `/agents/:id/sessions?limit=20` | 会话列表（opencode、antigravity-desktop、dsh 支持；dsh 需插件托管网关） |
| POST | `/send` | `{agent, message, session?, waitTurn?, cwd?, model?, timeoutMs?}` → `{taskId}` |
| GET | `/tasks/:id` | 单任务状态/结果（含 `status:"cancelled"`、`cancellable`、`cancelledAt`、`cancelReason`） |
| POST | `/tasks/:id/cancel` | 取消运行中的本地 headless 子进程任务（只杀本任务子进程树；见下） |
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

### DSH 会话列表（0.3.0 新增）

`GET /agents/dsh/sessions?limit=20`（需 **DSH 插件托管的网关**）。网关经 Node IPC 调用宿主原生 `sessionController.list({}, signal)` 与 `sessionQuery.readTitleSnapshots(ids, signal)`，只读查询；剔除空白会话与 `workspaceRegistry.archivedSessionIds` 归档会话，按 `updatedAt` 倒序。`limit` 默认 20、范围 1..200。时间字段为 Unix epoch 毫秒（number）；`title`/`cwd`/`createdAt` 缺失时为 `null`。

```powershell
curl.exe -s "http://127.0.0.1:4317/agents/dsh/sessions?limit=3"
```

```json
{
  "agent": "dsh",
  "supported": true,
  "sessions": [
    {
      "id": "session-6e5d4681-ec2b-41db-b6b3-e06fe6c931ad",
      "title": "agent-mesh开发和运维",
      "cwd": "C:\\Users\\tanso\\Documents\\deepseek-harness\\default-workspace",
      "createdAt": 1798205240964,
      "updatedAt": 1798221217424,
      "running": false
    }
  ]
}
```

- 字段：`id`（DSH sessionId，可直接用于 `/send` 的 `session`）、`title`、`cwd`、`createdAt`、`updatedAt`、`running`（额外便利字段）。
- 独立 gateway（非 DSH 插件托管、没有 IPC）没有 DSH 宿主上下文：返回 `200 {"agent":"dsh","supported":false,"sessions":[],"note":"DSH session listing requires the DSH plugin-managed gateway (IPC)"}`。
- IPC 失败/超时（20s）按现有错误处理返回 `500 {"error":"..."}`。

### 运行中任务取消（0.3.0 新增）

`POST /tasks/:id/cancel`（无需请求体；鉴权同 `/send`）。只取消 **agent-mesh 自己启动的本地 headless 子进程任务**：`hermes`、`codex`、`antigravity`（CLI）、`dsh` 的 headless CLI 回退。只按本任务登记的 child PID 终止进程树（Windows `taskkill /PID <pid> /T /F`；POSIX 杀该任务独立的进程组），**绝不按进程名 kill，不碰主 DSH/桌面进程、DSH 注入会话、其他任务**。`opencode` HTTP、`antigravity-desktop` sidecar 桥、`dsh` 的 IPC/HTTP 注入（`injectUrl`）、远端转发任务均不可取消（409），不会误杀。

成功（或任务已是 `cancelled` 时重复取消）返回 `200`，body 与 `GET /tasks/:id` 同构：

```json
{
  "id": "t_my123abc_def456",
  "agent": "dsh",
  "status": "cancelled",
  "result": null,
  "error": null,
  "cancelReason": "user",
  "cancelledAt": "2026-12-29T15:50:03.000Z",
  "finishedAt": "2026-12-29T15:50:03.000Z",
  "durationMs": 2995,
  "cancellable": false
}
```

（实际响应包含完整 task 字段：`id/agent/from/status/message/session/waitTurn/cwd/createdAt/startedAt/finishedAt/durationMs/result/error/remoteTaskId/cancellable/cancelledAt/cancelReason`。）

- 任务终态新增 `cancelled`；取消后 `result:null`、`error:null`；`finishedAt`/`durationMs` 在取消时定格。
- `GET /tasks/:id`、`/tasks`、`/dashboard/data` 的 task 新增：`cancellable`（boolean：当前 running 且本任务有登记的子进程）、`cancelledAt`、`cancelReason`。
- 错误：`404 {"error":"task not found"}`；`409 {"error":"not_cancellable","taskId":"...","status":"done|error|running","message":"..."}`（已结束，或正在运行但非本地 headless 子进程任务；磁盘上遗留的 running 记录也返回 409，不会假装取消）。

```powershell
curl.exe -s -X POST http://127.0.0.1:4317/tasks/t_my123abc_def456/cancel
```

**`dsh` headless 新会话 id（0.3.0 修复）**：`dsh` 无 `session` 的 headless 任务改为 `--json` 模式，解析 NDJSON 的 `session`/`final` 事件，`result.sessionId` 现在会返回新会话 id（`meta.transport:"dsh-headless-json"`、`meta.headlessJson:true`）；若输出不是可解析 JSON 则回退旧行为（`text=stdout.trim()`、`sessionId=task.session||null`、`meta.headlessJson:false`）。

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
| WorkBuddy CLI | 随附 CLI 的 headless 会话，存在 `configDir`（默认 `~/.workbuddy-cli`）的 `projects/` 下；不出现在桌面窗口/索引 |
| WorkBuddy 桌面 | 经 agent-mesh 0.5.0 内置的 `workbuddy-bridge.mjs`（网关自动起停；也可复用健康的外部桥；内置端云远程控制通道 edge-sync）调用 daemon 会话管理；真实桌面会话可见、可续聊（实测通过） |

## 安全

- gateway 默认监听 `127.0.0.1`；空 token 时只接受本机回环请求。
- 跨机必须配置同一个随机 token；不要直接把 4317 暴露到公网。
- DSH 插件注册的 `/dsh-mesh/*` 路由要求 `auth: required` 且仅 owner Peer 可调用。
- 插件托管网关的 DSH 会话注入走父进程 IPC，不开放新的免鉴权 HTTP 入口。
- 任务取消只终止本任务登记的 headless child 进程树，不按镜像名查杀；DSH 注入会话（含主 DSH/桌面进程）没有 child 句柄，取消会返回 409 而不会 kill 任何东西。
- Antigravity sidecar 桥只绑 `127.0.0.1` 并要求 `bridge.json` 随机 token；不要让 bridge.json 或整份 sidecar 目录外泄。
- WorkBuddy CLI 子进程只继承清理后的环境（不继承 `CODEBUDDY_*`/`WORKBUDDY_*` 桌面注入变量，包括凭证交接），使用独立配置目录与独立登录，不读写桌面端登录态；默认 `--strict-mcp-config` + 空 `mcpServers` 防递归。
- `workbuddy-desktop` 适配器只接受回环 URL 且要求 endpoint 文件/配置里的 Bearer token；内置桥只监听 `127.0.0.1` 随机端口、随机 Bearer token、endpoint 文件权限 0600，退出时只清理自己写的 endpoint（复用的外部桥不杀、不删）；不要把 `~/.workbuddy/bridge/endpoint.json` 提交或外泄。
- `agents.json` 可能含 token / 机器地址，已被 `.gitignore` 排除。

## 开发 / 校验

```powershell
node --check index.js gateway.mjs mesh.mjs mesh-mcp.mjs workbuddy-login.mjs && node --check antigravity-sidecar/bridge.mjs && node --check antigravity-sidecar/install.mjs
node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'));JSON.parse(require('fs').readFileSync('locale/en.json','utf8'));JSON.parse(require('fs').readFileSync('locale/zh.json','utf8'))"
```

## License

MIT

## 变更记录

- 2027-01-02 20:25：README「WorkBuddy 接入」新增「WorkBuddy 太封闭了：现在用的是什么、升级会怎样、坏了怎么改」小节：列出现在借用的 WorkBuddy 内部机制（edge-sync 常驻扩展 + 官方 channel-sdk 内存只读加载、WBIPC wb.request 换 `/edge-cloud/credentials` 凭证、`executor:{deviceId}` 远程指令、uid/device-id 身份、回环 HTTP 桥），说明小版本更新通常无感但哪些改动会让桥失效及失效表现，并给出升级后失效的 8 步排查与修改指南（含 `workbuddy-bridge.mjs` 内对应函数/字段、验证命令与发版同步要求）。同步 README.en.md、docs/WORKBUDDY.md、CHANGELOG、Release 说明。依据：老板 2027-01-02 指示「readme文件要写清楚，因为workbuddy太封闭了，现在用的什么，如果版本更新可能会如何？如果版本更新后不能使用应该怎么改」。
- 2027-01-02：0.5.0 — 内置 WorkBuddy 桌面桥并随网关自动启停：新增 `workbuddy-bridge.mjs`（bin `agent-mesh-workbuddy-bridge`）；网关配置了 `workbuddy-desktop` 时自动起桥、复用健康外部桥、退出/重载清理、失败退避重试，支持 `bridgeAutoStart:false` / `workbuddyBridge.autoStart:false` 开关与 `nodePath`/`versionsDir` 配置；新增 `test/workbuddy-bridge-auto.test.mjs`，`npm test` 六套全过；README/docs 更新内置桥说明、配置与运行要求（依赖 WorkBuddy 内置 edge-sync 通道，非公开 OpenAPI）。依据：老板 2027-01-02 指示「要」；本机 4399 临时网关实测 `VERIFY_WB050_AUTO_OK`/`VERIFY_WB050_AUTO_RESUME_OK`、`VERIFY_WB050_REUSE_OK`/`VERIFY_WB050_REUSE_RESUME_OK`。
- 2027-01-02 19:40（恢复支持）：WorkBuddy 侧用内置端云远程控制通道（常驻扩展 `edge-sync` + 官方 `channel-sdk`，经 WBIPC `wb.request` 取凭证）实现真桌面桥 `workbuddy-desktop-bridge`（写 `~/.workbuddy/bridge/endpoint.json`，契约 v1）。本机 4317 实测 `workbuddy-desktop`：`/agents/workbuddy-desktop/sessions?limit=10` → supported:true、7 条真实桌面会话；新建任务返回 `VERIFY_WB_DESKTOP_REAL_OK`（session `3c2e8e37-b564-4919-81ab-75b9da21527c`），续聊返回 `VERIFY_WB_DESKTOP_REAL_RESUME_OK`（同 session，meta.transport=workbuddy-desktop-bridge）；`workbuddy` CLI 仍可用。README/文档改回支持 WorkBuddy 并写明桌面桥；`~/.dsh/agent-mesh/agents.json` 重新注册 `workbuddy-desktop`（备份 `backup-before-0.4.0/agents.json.before-readding-workbuddy-desktop`）并热重载网关。此前 19:25 的「明确不支持」声明作废（历史）。依据：WorkBuddy `workbuddy-desktop-official-channel-report.md` 与本机实测。
- 2027-01-02：0.4.0 — 新增 WorkBuddy 接入：`workbuddy` 适配器（随附 CLI headless `--print --output-format json`，解析 JSON 数组/NDJSON，`--resume` 续聊、取消、独立 CLI 登录、自动探测安装目录）；`workbuddy-desktop` 适配器（按本地桥契约 v1，等 WorkBuddy 侧实现桥）；新增 `agent-mesh-workbuddy-login` 登录助手与 [docs/WORKBUDDY.md](docs/WORKBUDDY.md)；`test/workbuddy.test.mjs` 覆盖假 CLI/假桥；本机 WorkBuddy 5.13.2 真实 CLI 实测 `--print` 7.75s → `VERIFY_WB_ADAPTER_20270102_OK`、续聊 5.4s → `VERIFY_WB_ADAPTER_RESUME_OK`；桌面桥尚未在真实 WorkBuddy 上实测（5.13.2 无桥）；WorkBuddy 章节加了一句吐槽（其桌面端过于封闭，只能先支持 CLI，桌面端等官方桥）。依据：老板 2027-01-02 指示；WorkBuddy 两轮调研与本机实测。
- 2026-12-30：0.4.0-rc.2 实机验收通过：本机升级 DSH 到 0.4.0-rc.2 后，4317 网关 0.3.0 正常（`/health` version 0.3.0、ipc true）；`GET /agents/dsh/sessions` supported:true 真实近期会话（limit=200 与 1974 条归档零交集、按 updatedAt 倒序）；真实 `/send agent=dsh` 新 headless 会话 10.8s 返回 `VERIFY_DSH04_030_OK` + 新 sessionId（`--json` 解析）；同测试会话 IPC 注入续聊 6.2s 成功；取消路由对已完成/不存在任务分别 409/404。兼容矩阵更新为「0.4.0-rc.2 已验证（实机）」，0.4.0 正式版未发布仍待未来冒烟。依据：老板 2026-12-30「重启了，并且升级了 dsh」；`e2e-live-20261230/验收记录.md`。
- 2026-12-29：0.3.0 — 新增 DSH 原生会话列表（`GET /agents/dsh/sessions`，插件 IPC，只读并排除归档/空白会话）、运行中本地 headless 任务取消（`POST /tasks/:id/cancel`，只杀本任务子进程树）、`dsh` headless `--json` 返回新会话 id；新增「DSH 兼容性」矩阵（0.3.0-rc.5 实机验证；0.4.0-rc.2 接口/源码核对，未实机运行）；`engines.dsh` 改为 `>=0.2.3 <0.5.0-0`。依据：老板 2026-12-29 升级 agent-mesh、兼容 DSH 0.4.0、补齐 DSH 会话列表与任务取消的指示；12-29 派错活复盘。
- 2026-12-26：新增中英文双语说明：中文版 `README.md`（本文件）与英文版 `README.en.md`，顶部互相提供语言切换；命令表补上 0.2.2 新增的 `agent-mesh-antigravity-sidecar`。依据：老板 2026-12-26「github上需要写中英文双版面的说明」。
