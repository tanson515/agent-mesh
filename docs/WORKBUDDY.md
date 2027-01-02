# WorkBuddy 接入（agent-mesh 0.4.0）

适用：agent-mesh **0.4.0+**，WorkBuddy **5.13.2**（Windows）。`workbuddy`（CLI）与 `workbuddy-desktop`（桌面桥）均已在本机实机验证。WorkBuddy 侧已提供可用桥 **`workbuddy-desktop-bridge`**（`D:\workbuddy workspace\workbuddy-desktop-bridge\bridge.mjs`，参考实现）：它利用 WorkBuddy 内置的**端云远程控制通道**（常驻扩展 `edge-sync` + 官方 `channel-sdk`，经 WBIPC `wb.request` 管道取凭证；非公开 OpenAPI）驱动真实桌面 daemon 会话，写 `~/.workbuddy/bridge/endpoint.json`（契约 v1）。

WorkBuddy 随附 CLI 是 `@genie/agent-cli@2.185.0`（`<WorkBuddy 安装目录>\versions\<版本>\resources\app.asar.unpacked\cli\bin\codebuddy`，productName=WorkBuddy，认证域 workbuddy.cn）。它只带 lite-wb headless 产物，没有 TUI/Web UI，所以登录方式与普通 CLI 不同，见下文。

| 适配器 type | 控制谁 | 现在能不能用 | 在 WorkBuddy 桌面窗口可见 |
|---|---|---|---|
| `workbuddy` | WorkBuddy 随附 CLI（`--print`，headless 会话） | ✅ 已实机验证（登录后） | ❌ 不会出现在桌面会话列表 |
| `workbuddy-desktop` | WorkBuddy 桌面端现有会话（经 `workbuddy-desktop-bridge`） | ✅ 已实机验证（真实桌面会话，桌面窗口可见） | ✅（走同一套 daemon 会话管理） |

> 现状（2027-01-02 19:40 更新，适用于 WorkBuddy 5.13.2）：WorkBuddy 没有公开的本地控制接口；WorkBuddy 侧提供的 `workbuddy-desktop-bridge` 通过 WorkBuddy 内置的端云远程指令通道（`edge-sync` + `channel-sdk`，经 WBIPC `wb.request` 取凭证）驱动桌面 daemon 的真实会话（不是 CLI、不是 UI 自动化、不写 `workbuddy.db`/JSONL、不改 `app.asar`）。该链路属于 WorkBuddy 内置的“手机/小程序远程控制桌面”能力，非公开开发者 API，大版本升级若改协议需跟进；桥进程需在本机运行。`workbuddy` CLI 适配器仍可用（独立 CLI 会话，不在桌面窗口显示）。

## 一、给用户：安装、登录、注册

### 1. 安装或升级 agent-mesh

- DSH 用户：在插件市场升级 `@tanson515/agent-mesh` 到 **0.4.0+**，或在 DSH 里让插件管理器安装 0.4.0。
- 独立使用：`npx @tanson515/agent-mesh@0.4.0 ...`。重启 DSH 后插件托管网关才会加载 0.4.0；`GET http://127.0.0.1:4317/health` 的 `version` 应为 `0.4.0`。

### 2. 登录 WorkBuddy CLI（同一用户只需一次）

WorkBuddy 随附 CLI 的精简包**没有交互式 TUI，也没有构建 Web UI**，不能执行 `/login`。agent-mesh 0.4.0 自带一个辅助命令：它临时启动 CLI 自带的 `--serve` 本地服务，调用它的账号登录接口，打印浏览器授权链接并等待授权完成。

```powershell
# 任选其一（能访问 agent-mesh 包的位置即可）
npx -p @tanson515/agent-mesh@0.4.0 agent-mesh-workbuddy-login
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
  }
}
```

- `cwd`、`configDir`、`nodePath`、`permissionMode`、`maxTurns` 都可不写；最简 `{ "type": "workbuddy" }` 会用默认值（`cwd` 为空、`configDir` = `~/.workbuddy-cli`、`permissionMode` = `dontAsk`、`maxTurns` = 20）。
- 保存后重启托管网关（DSH 下即重启 DSH）生效；`GET /health` 的 `agents` 会出现 `workbuddy`，`GET /agents` 出现 `{id:"workbuddy", type:"workbuddy", ...}`。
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

## 二、workbuddy-desktop：本地桥适配器

`workbuddy-desktop` 不直接接触 WorkBuddy 的文件或内部管道，它只调用 WorkBuddy 侧按 v1 契约提供的**本机回环 HTTP 桥**。WorkBuddy 侧已提供实现 `workbuddy-desktop-bridge`（`D:\workbuddy workspace\workbuddy-desktop-bridge\bridge.mjs`），启动后写 `~/.workbuddy/bridge/endpoint.json`；桥未运行时调用会报 `bridge endpoint file unreadable`。

### 配置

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

- `endpointFile` 默认 `~/.workbuddy/bridge/endpoint.json`（Windows：`C:\Users\<you>\.workbuddy\bridge\endpoint.json`），每次调用重读，所以 WorkBuddy 重启换了端口/token 会自动跟上。文件内容：`{ "url": "http://127.0.0.1:<port>", "token": "<随机串>" }`。
- 也可在配置里直接写 `url`（或 `baseUrl`）与 `token`。URL 必须是回环地址（`127.0.0.1` / `localhost` / `::1`），否则适配器拒绝；token 缺失会报错。不要把 token 写进仓库或日志。
- 可选：`cwd`（新会话默认工作目录）、`model`、`mode`（透传新建会话）、`timeoutMs`（默认等待回复时长；请求 `timeoutMs` 优先于配置）。

### agent-mesh 侧行为（契约 v1）

| agent-mesh 调用 | 桥调用 | 说明 |
|---|---|---|
| `POST /send {agent:"workbuddy-desktop", message, session?, cwd?, model?, timeoutMs?}` | 无 `session` 时先 `POST /sessions`，再 `POST /sessions/<id>/messages`；有 `session` 时只发消息 | 等本轮结束取最终文本 |
| `GET /agents/workbuddy-desktop/sessions?limit=N` | `GET /sessions?limit=N` | 返回 `{agent, supported:true, sessions:[{id,title,cwd,createdAt,updatedAt,running}]}`（时间统一为毫秒） |
| `POST /tasks/:id/cancel` | 不调用桥 | 桌面桥任务不是 agent-mesh 的子进程，返回 409 `not_cancellable`（与 DSH 注入任务一致） |

返回给调用方的 `task.result` = `{ sessionId, text, meta: { transport:"workbuddy-desktop-bridge", bridgeStatus, ...桥返回的 meta } }`；新会话的 `sessionId` 会写入 `task.session` 供后续续聊。

## 三、给 WorkBuddy 侧的实现要求（本地桥协议 v1）

只有在 WorkBuddy 桌面客户端/官方实现这一节的内容后，`workbuddy-desktop` 才能真正控制桌面端会话。这是 WorkBuddy 侧的改动，agent-mesh 不能单方面完成。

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

### 4. 在 WorkBuddy 内怎么实现（给 WorkBuddy 开发/维护者）

1. 在桌面 daemon（启动 `daemon-app-server` / 注册 `session:*` handler 的那一侧）里创建一个 HTTP server，监听 `127.0.0.1:0`；生成随机 token；写 `~/.workbuddy/bridge/endpoint.json`。不要在 renderer 里实现（需要直接访问 daemon 的 sessionManager）。
2. 各接口映射到现有 daemon 会话方法（名称/参数以 5.13.2 内部实现为准，调研确认存在）：
   - `GET /sessions` → `session:list`（带 limit；映射 id/title/cwd/createdAt/updatedAt/running）。
   - `POST /sessions` → `session:create`，传 `{ cwd, config: { model?, mode? } }`，返回 sessionId。
   - `POST /sessions/{id}/messages` → `session:list`/`session:load` 确认会话存在后调 `session:sendMessage(sessionId, [{ type:"text", text }])`，同时订阅 `session:event` / 等待本轮 `stopReason`，汇总本轮 assistant 文本，返回最终文本。
   - 因为调用走 daemon 里同一个 sessionManager，WorkBuddy 主进程/渲染器已经订阅其事件，会话应在桌面列表中实时出现、流式显示消息（这也是选择"在 daemon 加桥"而不是外部写文件的原因）。
3. 权限/问答：桌面端可能需要审批权限或提问才继续。桥需要明确的策略：要么把该状态转为可读错误返回（推荐：不要让请求静默挂起），要么由桌面 UI 正常弹出等待用户处理并让 `wait` 继续等待。**不要默认用 `bypassPermissions`**；权限模式应由桥/用户在 WorkBuddy 侧控制。
4. 并发/锁：同一 session 同时只处理一个 `messages` 请求；并发请求返回 `409` 或排队。
5. 生命周期：daemon 停止时关闭 HTTP、删除 endpoint 文件；端口/token 每次启动更新。
6. 安全：token 不进日志；endpoint 文件不对外可读；只绑回环；不复用桌面端对外的登录 token 作为桥 token；不要把桥暴露到公网。

### 5. 验收（WorkBuddy 侧实现后）

```powershell
# 1) WorkBuddy 运行时，确认 endpoint 文件存在（不要打印 token 值）
# 2) agent-mesh 的 agents.json 加入 workbuddy-desktop 配置并重启网关后：
node mesh.mjs agents                       # 应包含 workbuddy-desktop，type=workbuddy-desktop
node mesh.mjs send workbuddy-desktop "只回复 OK，不要调用任何工具"
# 期望：done，result.text 含 OK，result.sessionId 非空，且 WorkBuddy 桌面窗口能看到该会话/消息
node mesh.mjs sessions workbuddy-desktop   # 期望 supported:true，列表包含该会话
```

（若 WorkBuddy 官方后续提供了名称/格式不同的接口，agent-mesh 需要按那个接口另做适配；0.4.0 只认本文件这份契约。）

## 四、验证记录与测试

- 2027-01-02：agent-mesh 0.4.0 的 `workbuddy` 适配器在本机 WorkBuddy 5.13.2 上实机验证：独立 CLI 登录后 `--print --output-format json` 7.75 秒返回 `VERIFY_WB_ADAPTER_20270102_OK`（session `01a2d5cc-8699-77ae-bf91-b64c5a6c76aa`），带同一 session 续聊 5.4 秒返回 `VERIFY_WB_ADAPTER_RESUME_OK`；原始记录在仓库外的验收目录（`spike-workbuddy-20270102/live-adapter-send*.json`）。
- 自动化：`test/workbuddy.test.mjs` 用假 CLI + 假本地桥覆盖 JSON 数组/NDJSON/纯文本回退、续聊、模型/参数、继承环境变量清理、未登录空 stdout、is_error、非零退出、CLI 子进程取消、桌面桥新建/续聊/错误/会话列表/不可取消/缺 endpoint 文件等场景；`npm test` 五套全部通过。
- 2027-01-02 19:40：`workbuddy-desktop` 已对 WorkBuddy 侧提供的 `workbuddy-desktop-bridge` 实机验收通过——4317 `/agents/workbuddy-desktop/sessions?limit=10` → `supported:true`、7 条真实桌面会话（含《接入共享记忆与 agent-mesh 总线》《回复 ADAPTER_NEW_OK》等）；新任务返回 `VERIFY_WB_DESKTOP_REAL_OK`（session `3c2e8e37-b564-4919-81ab-75b9da21527c`），续聊返回 `VERIFY_WB_DESKTOP_REAL_RESUME_OK`（同 session；`meta.transport=workbuddy-desktop-bridge`）；`workbuddy` CLI 适配器仍可用（`VERIFY_WB_FINAL_OK`）。

## 变更记录

- 2027-01-02 19:40：WorkBuddy 侧提供 `workbuddy-desktop-bridge`（使用 WorkBuddy 内置 `edge-sync` 端云远程控制通道 + `channel-sdk`，经 WBIPC `wb.request` 取凭证；非公开 OpenAPI）后，`workbuddy-desktop` 对真实桌面会话（桌面窗口可见）实测通过；更新本文件状态、表格与第四节验证记录。依据：WorkBuddy `workbuddy-desktop-official-channel-report.md` 与本机实测。
- 2027-01-02：新建本文档（agent-mesh 0.4.0）。记录 WorkBuddy 适配器的用户安装/登录/注册步骤、CLI 适配器配置与行为边界、`workbuddy-desktop` 本地桥协议 v1 及给 WorkBuddy 侧的实现要求、已完成的实机/自动化验证。依据：老板 2027-01-02 指示「把 agent-mesh 这边的做了，并且把 workbuddy 那边怎么做写进 agent-mesh 的说明里面」；WorkBuddy 两轮调研报告（`D:\workbuddy workspace\workbuddy-external-control-research.md`、`workbuddy-desktop-non-ui-research.md`）与本机实测。
