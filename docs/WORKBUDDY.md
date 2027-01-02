# WorkBuddy 接入（agent-mesh 0.5.0；桌面桥已内置并随网关自动启动）

适用：agent-mesh **0.5.0+**（桌面桥自动启动）/ 0.4.0+（仅适配器），WorkBuddy **5.13.2**（Windows）。`workbuddy`（CLI）与 `workbuddy-desktop`（桌面桥）均已在本机实机验证。**从 agent-mesh 0.5.0 起，WorkBuddy 桌面桥已内置在 agent-mesh 包中**（`workbuddy-bridge.mjs`，命令 `agent-mesh-workbuddy-bridge`），网关在配置了 `workbuddy-desktop` 时会自动把它作为子进程拉起，不需要 WorkBuddy 侧或用户另外启动桥。桥利用 WorkBuddy 内置的**端云远程控制通道**（常驻扩展 `edge-sync` + 官方 `channel-sdk`，经 WBIPC `wb.request` 管道取凭证；非公开 OpenAPI）驱动真实桌面 daemon 会话，写 `~/.workbuddy/bridge/endpoint.json`（契约 v1）。

WorkBuddy 随附 CLI 是 `@genie/agent-cli@2.185.0`（`<WorkBuddy 安装目录>\versions\<版本>\resources\app.asar.unpacked\cli\bin\codebuddy`，productName=WorkBuddy，认证域 workbuddy.cn）。它只带 lite-wb headless 产物，没有 TUI/Web UI，所以登录方式与普通 CLI 不同，见下文。

| 适配器 type | 控制谁 | 现在能不能用 | 在 WorkBuddy 桌面窗口可见 |
|---|---|---|---|
| `workbuddy` | WorkBuddy 随附 CLI（`--print`，headless 会话） | ✅ 已实机验证（登录后） | ❌ 不会出现在桌面会话列表 |
| `workbuddy-desktop` | WorkBuddy 桌面端现有会话（经 agent-mesh 内置桥 `workbuddy-bridge.mjs`，网关自动起停） | ✅ 已实机验证（0.5.0 自动起桥通过；真实桌面会话，桌面窗口可见） | ✅（走同一套 daemon 会话管理） |

> 现状（2027-01-02 20:00 更新，适用于 WorkBuddy 5.13.2）：WorkBuddy 没有公开的本地控制接口；agent-mesh 0.5.0 内置的桌面桥通过 WorkBuddy 内置的端云远程指令通道（`edge-sync` + `channel-sdk`，经 WBIPC `wb.request` 取凭证）驱动桌面 daemon 的真实会话（不是 CLI、不是 UI 自动化、不写 `workbuddy.db`/JSONL、不改 `app.asar`）。该链路属于 WorkBuddy 内置的“手机/小程序远程控制桌面”能力，非公开开发者 API，大版本升级若改协议需跟进。网关在配置了 `workbuddy-desktop` 时自动启动桥、退出/重载时停止桥并清理自己写的 endpoint；如果已有健康的外部桥（例如手动启动的 `workbuddy-desktop-bridge`），网关会复用而不重复启动。`workbuddy` CLI 适配器仍可用（独立 CLI 会话，不在桌面窗口显示）。

## 一、给用户：安装、登录、注册

### 1. 安装或升级 agent-mesh

- DSH 用户：在插件市场升级 `@tanson515/agent-mesh` 到 **0.5.0+**，或在 DSH 里让插件管理器安装 0.5.0（0.5.0 起自带桌面桥并随网关自动启动）。
- 独立使用：`npx @tanson515/agent-mesh@0.5.0 ...`。DSH 插件升级到新版本后需重启 DSH 才会加载 0.5.0；`GET http://127.0.0.1:4317/health` 的 `version` 应为 `0.5.0`。

### 2. 登录 WorkBuddy CLI（同一用户只需一次）

WorkBuddy 随附 CLI 的精简包**没有交互式 TUI，也没有构建 Web UI**，不能执行 `/login`。agent-mesh 自带一个辅助命令：它临时启动 CLI 自带的 `--serve` 本地服务，调用它的账号登录接口，打印浏览器授权链接并等待授权完成。

```powershell
# 任选其一（能访问 agent-mesh 包的位置即可）
npx -p @tanson515/agent-mesh@0.5.0 agent-mesh-workbuddy-login
# 或在 agent-mesh 仓库/包目录里：
node workbuddy-login.mjs
```

- 脚本会打印一个 `https://www.workbuddy.cn/login?...` 链接；用浏览器打开并完成 WorkBuddy 账号登录（浏览器已登录时通常自动完成）。登录成功后提示 `WorkBuddy CLI login OK`。
- 可选参数：`--config-dir DIR`（默认 `~/.workbuddy-cli`）、`--method internal|external|selfhosted|iOA`（默认 `internal` 国内站）、`--cli PATH`、`--timeout 秒`。
- 登录态由 CLI 自己保存到 Windows 的 `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info`（同目录 `keyblob`），**与 WorkBuddy 桌面端的登录态分开**；脚本不会读写桌面端登录，也不会打印密码/token。桌面端可继续照常使用。
- 如果提示 `Authentication required` 并 `session` 为空，就是还没登录：重新运行上面的命令。
- 不要手动把 `CODEBUDDY_AUTH_FILE_PATH` 指向 WorkBuddy 桌面端正在使用的 `~/.workbuddy/auth/workbuddy-desktop.info`（会因拿不到桌面端的加密密钥而失败，而且有覆盖桌面登录态的风险）。

### 3. 在 `agents.json` 注册 WorkBuddy

配置文件：DSH 插件托管的网关是 `$DSH_HOME/agent-mesh/agents.json`（本机是 `C:\Users\tanso\.dsh\agent-mesh\agents.json`）；独立网关默认是仓库/安装目录下的 `agents.json`。在 `agents` 里加入：

```json
{
  "workbuddy": {
    "type": "workbuddy",
    "cwd": "D:/workbuddy workspace",
    "configDir": "C:/Users/<you>/.workbuddy-cli",
    "nodePath": "D:/tools/node/node.exe",
    "permissionMode": "dontAsk",
    "maxTurns": 20
  },
  "workbuddy-desktop": {
    "type": "workbuddy-desktop",
    "cwd": "D:/workbuddy workspace"
  }
}
```

- `cwd`、`configDir`、`nodePath`、`permissionMode`、`maxTurns` 都可不写；最简 `{ "type": "workbuddy" }` 会用默认值（`cwd` 为空、`configDir` = `~/.workbuddy-cli`、`permissionMode` = `dontAsk`、`maxTurns` = 20）。
- `workbuddy-desktop` 节点只要写了，网关启动时就会自动拉起包内的 WorkBuddy 桌面桥（不需要另配 `url`/`token`，也不需要另起桥）；桥的配置与开关见第二节。
- 保存后重载托管网关生效（DSH 插件可停用再启用该插件触发热重载；独立网关则重启 gateway 进程）；`GET /health` 的 `agents` 会出现 `workbuddy` / `workbuddy-desktop`。
- 保存 `agents.json` 前先备份；不要提交含 token 的 `agents.json`。

**校验登录与配置**：

```powershell
curl.exe -s http://127.0.0.1:4317/health
curl.exe -s -X POST http://127.0.0.1:4317/send -H "content-type: application/json" -d "{\"agent\":\"workbuddy\",\"message\":\"只回复 OK，不要调用任何工具\"}"
# 用返回的 taskId 查结果：GET /tasks/<taskId>；再带 {"session":"<上一步 result.sessionId>"} 可续聊
```

### 4. workbuddy（CLI）配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `type` | 必填 | `"workbuddy"` |
| `cliEntry` | 自动探测 | WorkBuddy 随附 CLI 的完整路径（`...\resources\app.asar.unpacked\cli\bin\codebuddy`）。不写时扫描 `WORKBUDDY_VERSIONS_DIR`、`agents.<name>.versionsDir`、`%LOCALAPPDATA%\Programs\WorkBuddy\versions`、`%ProgramFiles%\WorkBuddy\versions`、`D:/Program Files/WorkBuddy/versions`，取版本号最新的可用目录 |
| `versionsDir` | — | 自定义 WorkBuddy 的 `versions` 目录（自动探测时用） |
| `nodePath` | `node` | 用来运行 CLI 的 Node（WorkBuddy CLI 要求 Node >= 18.20.8）。当前进程本身就是 node 时会默认用 `process.execPath`；DSH 插件托管的网关找不到时请显式填写（本机是 `D:/tools/node/node.exe`） |
| `configDir` | `~/.workbuddy-cli` | CLI 自己的配置目录（settings/会话记录）；**不要**设为桌面端的 `~/.workbuddy`（会共用桌面配置/项目数据） |
| `cwd` | — | 默认工作目录；任务可带 `cwd` 覆盖 |
| `model` | — | 传给 `--model`；任务 `model` 优先 |
| `permissionMode` | `dontAsk` | 传给 `--permission-mode`（可选 `acceptEdits`、`bypassPermissions`、`default`、`plan`、`dontAsk`、`auto`）。`dontAsk` 下未授权的工具会被拒，需要写文件时按需改 `acceptEdits` 等，谨慎用 `bypassPermissions` |
| `maxTurns` | `20` | `--max-turns` 上限 |
| `allowedTools` / `disallowedTools` | — | 字符串，传 `--allowedTools` / `--disallowedTools`（逗号或空格分隔） |
| `mcpConfig` | `{ "mcpServers": {} }` | 传给 `--mcp-config` 的 JSON 对象；同时固定 `--strict-mcp-config`。默认不加载任何 MCP（防止 WorkBuddy 被调度时又调回 agent-mesh 形成递归）；如确需 MCP 再显式配置 |

调用方式：`nodePath cliEntry --print --output-format json [--resume <session>] [--model M] --permission-mode P [--allowedTools ...] [--disallowedTools ...] --max-turns N [--add-dir <cwd>] --strict-mcp-config --mcp-config <json>`，任务文本走 stdin。

行为与边界：

- 输出解析：CLI 的 `--output-format json` 实际输出是**一个 JSON 数组**（`message` / `file-history-snapshot` / `reasoning` / ... / `result` 元素），适配器在数组里取 `type:"result"` 元素；同时兼容单对象和 NDJSON 行。`result.result` 是回复文本，`session_id` 回填到任务的 `session` 与 `result.sessionId`。`meta` 含 `transport:"workbuddy-cli"`、`json:true`、`subtype`、`durationMs`、`numTurns`、`usage`、`permissionDenials`、`stderr`（尾部 2000 字符）。
- 失败判定：**不能只看 exit code**——未登录时 CLI 可能 exit 0、stdout 为空、stderr 写 `Authentication required...`；适配器会把空 stdout/认证错误、`is_error:true`、非零退出都判为任务 `error`。回复为空字符串不算错误。
- 续聊：任务的 `session` → `--resume <session>`；新会话的 id 来自 JSON 的 `session_id`。
- 取消：`workbuddy` 是本地 headless 子进程任务，直接支持 `POST /tasks/:id/cancel`（只杀本任务登记的子进程树，复用 0.3.0 的取消机制）。
- 会话：CLI 会话存在 `configDir` 的 `projects/<cwd 编码>/<sessionId>.jsonl`。**不会出现在 WorkBuddy 桌面窗口/索引**，`GET /agents/workbuddy/sessions` 返回 `supported:false`。
- 安全：子进程环境会**清掉所有继承的 `CODEBUDDY_*` / `WORKBUDDY_*` 变量**，再注入 `WORKBUDDY_CONFIG_DIR`、`CODEBUDDY_CONFIG_DIR`、`CODEBUDDY_FORCE_LITE_WB_BUNDLE=1`、`CODEBUDDY_SKIP_GIT_BASH_CHECK=1`；不继承桌面端的凭证交接变量，不读写桌面端登录态。默认不加载任何 MCP。任务与结果仍会按 agent-mesh 的规则落盘到 `data/tasks/<id>.json`。

## 二、workbuddy-desktop：桌面会话（自带桥，网关自动起停）

`workbuddy-desktop` 让 agent-mesh 操作 WorkBuddy 桌面端的真实会话（桌面窗口可见、可续聊）。它不直接接触 WorkBuddy 的数据库/内部管道，而是调用本机回环 HTTP 桥（协议 v1，见第三节）。**agent-mesh 0.5.0 起桥已随包内置（`workbuddy-bridge.mjs`，命令 `agent-mesh-workbuddy-bridge`），默认由网关自动启动，无需再手动启动 WorkBuddy 侧的 `workbuddy-desktop-bridge`。**

### 1. 自动启动与生命周期

- 网关启动成功后读取配置：只要 `agents` 里存在 `type: "workbuddy-desktop"` 的节点、该节点没有显式写 `url`/`baseUrl`/`token` 且没有关闭自动启动，就会启动内置桥：
  - 若 `endpointFile` 指向的桥已经健康（`GET /health` 返回 `ok:true`，例如之前手动启动的外部桥），直接**复用**，不重复启动；
  - 否则把包内 `workbuddy-bridge.mjs` 作为子进程拉起（参数 `--port 0 --endpoint-file <endpointFile> --parent-pid <网关 pid> --cwd <cwd>`，必要时 `--versions-dir <dir>`），由桥原子写入 `~/.workbuddy/bridge/endpoint.json`（`{url, token}`，仅回环 + 随机 token；文件权限 0600）。
- 网关退出/重载（DSH 插件停止、IPC shutdown、SIGINT/SIGTERM、disconnect）时停止自己启动的桥并删除该桥写出的 endpoint 文件；只复用外部桥时不杀外部桥、不删它的 endpoint。桥自身还通过 `--parent-pid` 自检：网关被强杀时桥会在约 3 秒内自行退出并清理 endpoint。
- 启动失败（WorkBuddy 桌面未安装、未登录、未运行、找不到 `edge-sync`）只记日志并退避重试（5s → 10s → … → 60s 封顶），**不影响网关启动和其它 agent**；桥 90 秒内未就绪会被重启。WorkBuddy 桌面稍后才启动也能自动连上。
- 桥用网关进程自身运行时启动（`process.execPath`；Electron 运行时自动带 `ELECTRON_RUN_AS_NODE=1`）。需要 Node 20+；可用顶层 `workbuddyBridge.nodePath` 或节点 `bridgeNodePath` 指定绝对路径（例如 WorkBuddy 自带 node 或 `D:/tools/node/node.exe`）。
- 桥日志走网关日志（DSH 托管时为 `$DSH_HOME/agent-mesh/logs/gateway.log`，行前缀 `[workbuddy-bridge]`）。
- 也可以单独运行桥（网关探测到它会复用；不建议与网关托管的内置桥同时多开）：`node workbuddy-bridge.mjs --port 0 --cwd "D:/workbuddy workspace"`，或 `npx -p @tanson515/agent-mesh@0.5.0 agent-mesh-workbuddy-bridge`。

### 2. 配置

```json
{
  "workbuddy-desktop": {
    "type": "workbuddy-desktop",
    "cwd": "D:/workbuddy workspace",
    "endpointFile": "C:/Users/<you>/.workbuddy/bridge/endpoint.json",
    "timeoutMs": 1800000
  }
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `type` | 必填 | `"workbuddy-desktop"` |
| `cwd` | — | 新会话默认工作目录（也作为启动桥的 `--cwd`）；任务 `cwd` 可覆盖 |
| `endpointFile` | `~/.workbuddy/bridge/endpoint.json` | 桥的端点文件；每次调用重读，端口/token 变化自动跟上 |
| `bridgeAutoStart` | `true` | `false`：不自动起桥，只连外部桥 |
| `timeoutMs` | 网关默认 | 等本轮桌面回复的时长 |
| `versionsDir` | 自动探测 | WorkBuddy 的 `versions` 目录（用于定位内置 `edge-sync/server/index.cjs`），透传 `--versions-dir` |
| `bridgeCwd` | 节点 `cwd` | 覆盖启动桥时的默认 `--cwd` |
| `bridgeNodePath` | 网关自身 | 运行桥的 Node 可执行文件（需 Node 20+） |
| `url` / `baseUrl` / `token` | — | 显式外部桥（写任意一个即不自动起桥）；URL 必须是回环地址；token 不要写进仓库或日志 |
| `model` / `mode` | — | 透传新建会话 |

顶层可选配置（对所有 `workbuddy-desktop` 节点生效）：

```json
{
  "workbuddyBridge": {
    "autoStart": true,
    "nodePath": "C:/Users/<you>/.workbuddy/binaries/node/versions/22.23.4-6/node.exe",
    "versionsDir": "D:/Program Files/WorkBuddy/versions"
  }
}
```

- `workbuddyBridge.autoStart:false` 全局关闭自动起桥（等价于每个节点 `bridgeAutoStart:false`）；`nodePath`、`versionsDir` 可统一指定。自动起桥只在 `agents` 里配置了 `workbuddy-desktop` 时发生，不影响其它 agent。
- 字段都不写也能用：`versionsDir` 不写时自动探测 `%LOCALAPPDATA%\Programs\WorkBuddy\versions`、`%ProgramFiles%\WorkBuddy\versions`、`D:/Program Files/WorkBuddy/versions` 等目录（也可用环境变量 `WORKBUDDY_VERSIONS_DIR`）。`workbuddyBridge.script`（自定义桥脚本，高级）默认是包内 `workbuddy-bridge.mjs`。

### 3. agent-mesh 侧行为（契约 v1）

| agent-mesh 调用 | 桥调用 | 说明 |
|---|---|---|
| `POST /send {agent:"workbuddy-desktop", message, session?, cwd?, model?, timeoutMs?}` | 无 `session` 时先 `POST /sessions`，再 `POST /sessions/<id>/messages`；有 `session` 时只发消息 | 等本轮结束取最终文本 |
| `GET /agents/workbuddy-desktop/sessions?limit=N` | `GET /sessions?limit=N` | 返回 `{agent, supported:true, sessions:[{id,title,cwd,createdAt,updatedAt,running}]}`（时间统一为毫秒） |
| `POST /tasks/:id/cancel` | 不调用桥 | 桌面桥任务不是 agent-mesh 的子进程，返回 409 `not_cancellable`（与 DSH 注入任务一致） |

返回给调用方的 `task.result` = `{ sessionId, text, meta: { transport:"workbuddy-desktop-bridge", bridgeStatus, ...桥返回的 meta } }`；新会话的 `sessionId` 会写入 `task.session` 供后续续聊。

### 4. 运行要求、依赖与排错

- WorkBuddy 桌面端必须**已安装、已登录且正在运行**（桥的凭证由桌面端 WBIPC 管道向官方网关取得，依赖桌面登录态；只登录 CLI 不够）。
- 桥依赖 WorkBuddy 内置的 `edge-sync` 扩展（`<versions>/<ver>/resources/app.asar.unpacked/resources/extensions/edge-sync/server/index.cjs`，从内存只读加载官方 `channel-sdk`，不修改安装目录）和 WBIPC 通道 `~/.workbuddy/wbipc/endpoint.json`；不写 `workbuddy.db`/`projects/*.jsonl`、不做 UI 自动化、不改 `app.asar`。
- 这条通道是 WorkBuddy 内置的“手机/小程序远程控制桌面”链路，**不是公开的开发者 OpenAPI**；WorkBuddy 大版本升级若调整 `channel-sdk` 或远程指令集，桥需要同步适配。维护责任在 agent-mesh 侧；其它 agent 不受影响。
- 排错：先看网关日志里的 `WorkBuddy desktop bridge ...` 与 `[workbuddy-bridge]` 行；手动调用 `GET /agents/workbuddy-desktop/sessions?limit=5` 若报 `bridge endpoint file unreadable` 说明桥未起来（检查 WorkBuddy 桌面是否在跑/已登录）；确认网关 `/health` 的 `agents` 包含 `workbuddy-desktop`。想临时不自动起桥（只连外部桥/自实现的桥），设节点 `bridgeAutoStart:false` 或顶层 `workbuddyBridge.autoStart:false`。
- 安全：内置桥只绑 `127.0.0.1` 随机端口、随机 Bearer token、endpoint 文件权限 0600；不要把 `~/.workbuddy/bridge/endpoint.json` 提交或外泄，不要把桥暴露到公网。桌面桥任务不支持取消（`POST /tasks/:id/cancel` 返回 409）。
## 三、桥协议 v1（内置桥已实现；外部桥/自实现参考）

agent-mesh 0.5.0 的内置桥（基于 WorkBuddy 内置 `edge-sync` 端云远程控制通道）已经实现本协议；下面保留协议定义，供单独运行桥、自行实现外部桥（节点写 `url`/`token` 或 `bridgeAutoStart:false` 接外部桥）或排查问题时参考。若 WorkBuddy 官方以后提供名称/格式不同的本地接口，需要另做适配。

### 1. 为什么需要桥

WorkBuddy 5.13.2 的桌面 daemon 内部已经有完整会话能力（`session:list`、`session:create`、`session:load`、`session:sendMessage`、`session:cancel`、`session:event` 等），但：

- 这些方法只在 WorkBuddy 主进程 ↔ daemon 子进程的私有 stdio（换行分隔 JSON 帧）上可用，外部进程连不进去；
- 没有对外监听的会话端口；WBIPC 命名管道的白名单里没有会话通道（只有 `wb.entitlement`、`wb.request`、`wb.slidep-telemetry`、`wb.wecom-a2a`）；
- 桌面端不是 Gateway/ACP 服务端，`--serve` 只是随附 CLI 的运行时；第三方插件也不能注册会话处理器。

因此需要 WorkBuddy 在桌面端 daemon 内加一个**受认证的本机回环 HTTP 桥**，复用现有 `session:*` 处理器。

### 2. 传输与发现

- 只监听本机回环：`127.0.0.1` 随机端口（不要监听 `0.0.0.0`/局域网）。
- 启动时生成随机 token（建议 32 字节随机数，十六进制/base64url）；每次 WorkBuddy 启动换新 token。
- 把 `{ "url": "http://127.0.0.1:<port>", "token": "<token>" }` 原子写入 `%USERPROFILE%\.workbuddy\bridge\endpoint.json`（非 Windows：`~/.workbuddy/bridge/endpoint.json`），文件权限只允许当前用户；退出/崩溃时清理（残留文件由客户端忽略连接失败）。
- 所有请求要求 `Authorization: Bearer <token>`；不匹配返回 `401 {"error":"unauthorized"}`；只接受同用户的本机连接。
- 请求/响应均为 JSON（`content-type: application/json`）。`limit` 等参数按下面说明处理。

### 3. 接口

#### `GET /sessions?limit=N`

列出桌面端会话（按最近更新倒序优先）。`N` 默认 20，最大 200。

```json
{
  "sessions": [
    {
      "id": "<桌面会话 id>",
      "title": "可选标题",
      "cwd": "D:/workbuddy workspace",
      "createdAt": 1767225600000,
      "updatedAt": 1767225600000,
      "running": false
    }
  ]
}
```

`id` 必须存在；`title`/`cwd` 可为 `null`；`createdAt`/`updatedAt` 为 Unix 毫秒（ISO 字符串也可，agent-mesh 会转换）；`running` 表示该会话当前是否正在生成/执行。

#### `POST /sessions`

新建一个桌面会话（应在桌面会话列表中可见）。请求体（都可选）：

```json
{ "cwd": "D:/workbuddy workspace", "model": "可选模型 id", "mode": "可选模式" }
```

响应 `200`/`201`：

```json
{ "sessionId": "<新会话 id>" }
```

#### `POST /sessions/{id}/messages`

向指定会话投递一条用户文本消息并等本轮结束。`{id}` 需 URL 编码。请求体：

```json
{ "text": "任务内容", "wait": true, "timeoutMs": 1800000 }
```

- `wait` 固定为 `true`（agent-mesh 只用这一种）；桥应等本轮 assistant 输出及工具调用结束、拿到最终文本后返回。
- 成功响应 `200`：

```json
{ "status": "done", "sessionId": "<id>", "text": "最终回复文本", "meta": { } }
```

  `text` 必填（最终回复，字符串）；`meta` 可选（对象，会合并到任务的 `meta`，建议放 usage/numTurns 等）。`sessionId` 可省略（agent-mesh 会用请求的 id）。
- 错误：用非 2xx 状态码 + `{ "error": "原因" }`；或 `200 { "status": "error", "error": "原因" }`（agent-mesh 两种都按任务错误处理）。`status` 为 `error`/`failed`/`cancelled` 也按错误处理。
- 没有 `runId` 异步模式：agent-mesh v1 只用同步等待；超时由 agent-mesh 侧请求 `timeoutMs` 控制（桥可以略早返回自己的超时错误）。

#### 预留（v1 不调用）

`POST /sessions/{id}/cancel` → `{ "status": "cancelled" }`：可用于后续版本；agent-mesh 0.4.0 不会调用它，桌面桥任务的 `/tasks/:id/cancel` 仍是 409。

### 4. 内置桥的实现方式（agent-mesh 0.5.0）

1. 通过桌面自带的 WBIPC 本地命名管道（`~/.workbuddy/wbipc/endpoint.json`）调用官方 `wb.request/http.fetch`，由桌面 daemon 自动附带登录鉴权头请求 `/edge-cloud/credentials`，取得官方 `channel-sdk` 凭证（不碰桌面加密 token 文件）。
2. 在内存中只读加载 WorkBuddy 内置 `edge-sync` 扩展里的官方 `channel-sdk`（`SDK_VERSION` 2.5.2），以 consumer 身份连接官方 wss 通道；向桌面 `edge-sync` 监听的 `executor:{deviceId}` 频道发送官方远程指令（`session.create`、`prompt.submit`、`wb:conversations:list/get/requestEntries/cancelByUser` 等）。所有消息由桌面 daemon 的真实 `ConversationService` 执行，窗口实时可见、可续聊。
3. 对外在 `127.0.0.1` 随机端口提供契约 v1 HTTP 服务（另有免鉴权的 `GET /health` 供网关探活），原子写 `endpoint.json`（`{url, token}`，0600）；`--parent-pid` 监视父进程，父进程消失即自行清理退出。
4. 不修改 WorkBuddy 安装目录（不改 `app.asar`）、不写数据库/JSONL、不用 UI 自动化；但依赖 WorkBuddy 内部远程控制通道，不是公开 API，WorkBuddy 升级可能导致桥失效、需要跟进。
### 5. 验收（WorkBuddy 运行时）

```powershell
# 1) WorkBuddy 运行时，确认 endpoint 文件存在（不要打印 token 值）
# 2) agent-mesh 的 agents.json 加入 workbuddy-desktop 配置并重启网关后：
node mesh.mjs agents                       # 应包含 workbuddy-desktop，type=workbuddy-desktop
node mesh.mjs send workbuddy-desktop "只回复 OK，不要调用任何工具"
# 期望：done，result.text 含 OK，result.sessionId 非空，且 WorkBuddy 桌面窗口能看到该会话/消息
node mesh.mjs sessions workbuddy-desktop   # 期望 supported:true，列表包含该会话
```

（若 WorkBuddy 官方后续提供了名称/格式不同的接口，agent-mesh 需要按那个接口另做适配；0.5.0 只认本文件这份契约。）

## 四、验证记录与测试

- 2027-01-02 20:00（agent-mesh 0.5.0 内置桥）：临时 4399 端口、隔离数据目录运行 0.5.0 网关。自动起桥：网关自动启动内置桥（子进程 `repo/workbuddy-bridge.mjs`，父进程为网关，参数 `--parent-pid`/`--cwd`/`--endpoint-file` 齐全，endpoint 更新为新端口）；列 9 条真实桌面会话；新任务返回 `VERIFY_WB050_AUTO_OK`（session `f52c5f36-40ae-4199-8138-95caadf33e7f`）、续聊返回 `VERIFY_WB050_AUTO_RESUME_OK`（同 session，`meta.transport=workbuddy-desktop-bridge`）；IPC shutdown 停网关后桥子进程退出、endpoint 文件被清理。复用外部桥：已有健康外部桥时网关只复用不重复启动（日志 `reusing existing WorkBuddy desktop bridge`），新任务 `VERIFY_WB050_REUSE_OK`、续聊 `VERIFY_WB050_REUSE_RESUME_OK`（session `43404b3c-29ad-4219-bb72-1b77b34b9e03`），外部桥在网关退出后仍存活。证据：`spike-workbuddy-20270102/live-050-autostart.json`、`live-050-reuse.json`（仓库外）。
- 自动化：`test/workbuddy-bridge-auto.test.mjs`（假桥脚本）覆盖自动起桥并经 `workbuddy-desktop` 适配器真实调用（列会话、新建、续聊、错误）、不重复起桥、网关退出后桥退出且 endpoint 清理、复用健康外部桥且不杀它、`bridgeAutoStart:false` 与 `workbuddyBridge.autoStart:false` 不自动起桥、桥启动失败不影响网关（version 0.5.0）；`workbuddy.test.mjs` 继续覆盖适配器与 CLI。`npm test` 六套全过。
- 2027-01-02：agent-mesh 0.4.0 的 `workbuddy` 适配器在本机 WorkBuddy 5.13.2 上实机验证：独立 CLI 登录后 `--print --output-format json` 7.75 秒返回 `VERIFY_WB_ADAPTER_20270102_OK`（session `01a2d5cc-8699-77ae-bf91-b64c5a6c76aa`），带同一 session 续聊 5.4 秒返回 `VERIFY_WB_ADAPTER_RESUME_OK`；原始记录在仓库外的验收目录（`spike-workbuddy-20270102/live-adapter-send*.json`）。
- 自动化：`test/workbuddy.test.mjs` 用假 CLI + 假本地桥覆盖 JSON 数组/NDJSON/纯文本回退、续聊、模型/参数、继承环境变量清理、未登录空 stdout、is_error、非零退出、CLI 子进程取消、桌面桥新建/续聊/错误/会话列表/不可取消/缺 endpoint 文件等场景；`npm test` 五套全部通过。
- 2027-01-02 19:40：`workbuddy-desktop` 已对 WorkBuddy 侧提供的 `workbuddy-desktop-bridge` 实机验收通过——4317 `/agents/workbuddy-desktop/sessions?limit=10` → `supported:true`、7 条真实桌面会话（含《接入共享记忆与 agent-mesh 总线》《回复 ADAPTER_NEW_OK》等）；新任务返回 `VERIFY_WB_DESKTOP_REAL_OK`（session `3c2e8e37-b564-4919-81ab-75b9da21527c`），续聊返回 `VERIFY_WB_DESKTOP_REAL_RESUME_OK`（同 session；`meta.transport=workbuddy-desktop-bridge`）；`workbuddy` CLI 适配器仍可用（`VERIFY_WB_FINAL_OK`）。

## 五、WorkBuddy 升级后的适用性（维护者速查）

README 的「WorkBuddy 太封闭了：现在用的是什么、升级会怎样、坏了怎么改」有面向用户的完整说明，这里给维护者一份对照表：

| 层 | 用到的 WorkBuddy 内部机制 | 变了会怎样 / 改哪里 |
|---|---|---|
| 扩展定位 | `<versions>/<ver>/resources/app.asar.unpacked/resources/extensions/edge-sync/server/index.cjs` | 找不到 → `findEdgeSyncEntry()` 候选路径，或 `workbuddyBridge.versionsDir` / `WORKBUDDY_VERSIONS_DIR` |
| SDK 加载 | 内存读源码追加 `module.exports.__chsdk = { init_lib, lib_exports }` 后 `_compile`；`SDK_VERSION`；`handshake(...)`；`request()` | 导出/签名变了 → `loadOfficialChannelSdk()`、`ensureSdk()`、`fetchCreds()`、`remoteCall()` |
| 凭证 | WBIPC `~/.workbuddy/wbipc/endpoint.json`（endpoint+ticket，HMAC 握手）→ `wb.request`/`http.fetch` → `POST /edge-cloud/credentials`（`connectToken`） | 握手/管道/字段变化 → `WbipcClient`、`gatewayFetch()`、`fetchCreds()` |
| 身份 | `~/.workbuddy/auth/workbuddy-desktop.info` 的 `account.uid`、`~/.workbuddy/device-id` | 字段/位置变化 → `readDesktopIdentity()`；登录/设备/远程控制策略变化 → 在 WorkBuddy 重新登录或启用远程控制 |
| 远程指令 | `executor:{deviceId}` 频道：`session.create`、`prompt.submit`、`wb:conversations:list/get/requestEntries/cancelByUser/getPendingInfo` | 方法/参数/返回结构变化 → `api.listSessions()`、`createSession()`、`sendMessage()`、`getConversation()`、`getHistory()` 的调用与字段解析 |
| 对外契约 | 回环 HTTP v1（本文件第三节） | 对 agent-mesh 适配器不变；若官方提供自己的本地接口，需要另做适配或改外部桥 |

升级后失效时的排查顺序：看网关日志（`WorkBuddy desktop bridge not available (...)` 上一行 / `[workbuddy-bridge]`）→ 手动 `node workbuddy-bridge.mjs --port 0 --endpoint-file <临时文件> --cwd ...` 看停在哪步 → 逐层对照上表修改 → `npm run check && npm test` → 临时端口网关（不要占 4317）真实发一条「只回复 OK」→ 提交、发版并同步 npm / GitHub Release / 商城 en、zh 条目。不要用 UI 自动化或改数据库/JSONL 冒充桌面会话。

> 只在 WorkBuddy 5.13.2 上实测过；小版本通常无感（每次启动扫描最新版本、动态加载当前版本的 SDK），但内部路径/协议/DTO 任一变化都可能让桥失效。
## 变更记录

- 2027-01-02 20:25：新增「五、WorkBuddy 升级后的适用性（维护者速查）」：内部机制层对照表（扩展定位/SDK 加载/凭证/身份/远程指令/对外契约）与升级后排查顺序；同步 README 中英新增「现在用的是什么、升级会怎样、坏了怎么改」详细小节、CHANGELOG 与 Release 说明。依据：老板 2027-01-02 指示「readme文件要写清楚…」。
- 2027-01-02 20:00（0.5.0）：把 WorkBuddy 桌面桥纳入 agent-mesh（`workbuddy-bridge.mjs`，bin `agent-mesh-workbuddy-bridge`），网关配置了 `workbuddy-desktop` 时自动起桥、复用健康外部桥、退出/重载清理（含父进程 watchdog）、失败退避重试；新增 `bridgeAutoStart`/`workbuddyBridge.autoStart` 开关与 `nodePath`/`versionsDir` 配置；更新安装/配置/协议/排错与验证记录。依据：老板 2027-01-02 指示「要」（把桥集成到 agent-mesh，随服务一起启动）；本机 4399 临时网关实测与六套测试。
- 2027-01-02 19:40：WorkBuddy 侧提供 `workbuddy-desktop-bridge`（使用 WorkBuddy 内置 `edge-sync` 端云远程控制通道 + `channel-sdk`，经 WBIPC `wb.request` 取凭证；非公开 OpenAPI）后，`workbuddy-desktop` 对真实桌面会话（桌面窗口可见）实测通过；更新本文件状态、表格与第四节验证记录。依据：WorkBuddy `workbuddy-desktop-official-channel-report.md` 与本机实测。
- 2027-01-02：新建本文档（agent-mesh 0.4.0）。记录 WorkBuddy 适配器的用户安装/登录/注册步骤、CLI 适配器配置与行为边界、`workbuddy-desktop` 本地桥协议 v1 及给 WorkBuddy 侧的实现要求、已完成的实机/自动化验证。依据：老板 2027-01-02 指示「把 agent-mesh 这边的做了，并且把 workbuddy 那边怎么做写进 agent-mesh 的说明里面」；WorkBuddy 两轮调研报告（`D:\workbuddy workspace\workbuddy-external-control-research.md`、`workbuddy-desktop-non-ui-research.md`）与本机实测。
