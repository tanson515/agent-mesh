# Changelog

## 2027-01-02

### fix: 0.5.0 修订 — 复用外部桥后切换自起内置桥时重置状态（healthOk/reusing）+ 接管回归测试

- 现象：网关启动时若复用已有外部桥（`reusing existing WorkBuddy desktop bridge`），之后该外部桥退出、网关自动启动包内桥时，监督器里残留的 `healthOk=true` 使就绪探测被跳过——桥实际上已启动并可用（真实 4317 实测列会话/新建/续聊全过），但日志不打印 `bundled WorkBuddy desktop bridge ready at ...`、`token` 未记录、90 秒未就绪重启检测也失效。
- 修复（`gateway.mjs` `spawnWorkbuddyBridge`）：spawn 内置桥时重置 `st.healthOk = false; st.reusing = false;`（同时保留 token 清空），切换后正常探测就绪、记录 endpoint token、打印 ready 日志并恢复 90s 超时重启检测。
- 测试（`test/workbuddy-bridge-auto.test.mjs` 新增场景 2b）：外部假桥健康被复用 → 杀掉外部桥 → 断言网关日志出现 `starting bundled WorkBuddy desktop bridge` 与 `bundled WorkBuddy desktop bridge ready`、endpoint 切到新桥端口、经 `workbuddy-desktop` 适配器列会话/发消息成功、网关退出后内置桥退出且 endpoint 删除。`npm run check`、`npm test` 六套全过。
- 说明：npm 已发布的 0.5.0 包内 `gateway.mjs` 是修复前版本（主功能正常，仅切换后的日志/状态记录缺陷）；本修复提交在 GitHub main，是否发 0.5.1 由老板定。
### docs: README 写清 WorkBuddy 封闭现状、升级风险与失效后的排查/修改指南（0.5.0）

- README.md / README.en.md 的「WorkBuddy 接入」新增「WorkBuddy 太封闭了：现在用的是什么、升级会怎样、坏了怎么改」：说明桌面桥借用的 WorkBuddy 内部链路（常驻 `edge-sync` + 官方 `channel-sdk` 只读内存加载、WBIPC `wb.request` → `/edge-cloud/credentials` 凭证、`executor:{deviceId}` 远程指令、`uid`/`device-id`、回环 HTTP v1），列出 WorkBuddy 升级可能导致的失效点（扩展路径/导出、SDK/凭证流程、远程指令名/参数/返回结构、WBIPC 握手、身份字段与登录/远程控制策略）与表现（网关日志 `not available` 退避重试，不影响网关与其它 agent），并给出 8 步排查/修改指南（含 `workbuddy-bridge.mjs` 对应函数、只读查看新版安装文件、`npm test` 与临时端口网关验收、发版同步要求，以及官方移除通道时的外部桥替代方案）。
- docs/WORKBUDDY.md 新增第五节「WorkBuddy 升级后的适用性（维护者速查）」；README 中英变更记录、CHANGELOG、release-notes-v0.5.0.md 同步；WorkBuddy 5.13.2 是唯一实测版本。
- 依据：老板 2027-01-02 指示「readme文件要写清楚，因为workbuddy太封闭了，现在用的什么，如果版本更新可能会如何？如果版本更新后不能使用应该怎么改」。
### feat: 0.5.0 — 内置 WorkBuddy 桌面桥并随网关自动启停

- **桥纳入包内**：WorkBuddy 真桌面会话桥从 WorkBuddy 侧目录迁入 agent-mesh（`workbuddy-bridge.mjs`，bin `agent-mesh-workbuddy-bridge`，`package.json` files/exports/check 已包含）。仍是契约 v1：经 WorkBuddy 内置 `edge-sync` 常驻扩展 + 官方 `channel-sdk`（经 WBIPC `wb.request` 取凭证）驱动桌面 daemon 真实会话；只监听 `127.0.0.1` 随机端口 + 随机 Bearer token，写 `~/.workbuddy/bridge/endpoint.json`（0600）。新增 `--versions-dir`、`--parent-pid`（父进程消失时桥自清理），默认 `--cwd` 改为用户主目录（由网关显式传节点 `cwd`）。
- **网关自动启停（gateway.mjs）**：只要 `agents` 配置了 `workbuddy-desktop`（未显式写 `url`/`baseUrl`/`token`、且未关闭自动启动），网关启动后把内置桥作为子进程拉起（参数 `--port 0 --endpoint-file <endpointFile> --parent-pid <网关 pid> --cwd <cwd>`，必要时 `--versions-dir`）；网关退出/重载（IPC shutdown、disconnect、SIGINT/SIGTERM、exit）时停止自己启动的桥并删除桥写出的 endpoint 文件。已有健康外部桥（`GET /health` → `ok:true`）则复用、不重复启动；外部桥退出后自动启动内置桥接管；网关只复用外部桥时不会杀掉它或删它的 endpoint。
- **可靠性**：桥启动失败（WorkBuddy 桌面未安装/未登录/未运行、脚本缺失等）只记日志并退避重试（5s→10s→…→60s），不影响网关启动和其它 agent；桥 90 秒未就绪会被重启；桥日志前缀 `[workbuddy-bridge]` 写入网关日志（DSH 托管时为 `$DSH_HOME/agent-mesh/logs/gateway.log`）。轮询间隔 1.5s（就绪、外部桥退出接管都很快）。
- **配置开关**：节点 `bridgeAutoStart:false` 只连外部桥；顶层 `workbuddyBridge.autoStart:false` 全局关闭自动起桥；顶层 `nodePath`/`versionsDir`/`script` 与节点 `bridgeNodePath`/`bridgeCwd`/`versionsDir` 可覆盖桥的 Node 与 WorkBuddy 安装目录。`agents.example.json` 示例增加 `bridgeAutoStart`。
- **测试**：新增 `test/workbuddy-bridge-auto.test.mjs`（假桥脚本，经真实 `workbuddy-desktop` 适配器调用）：自动起桥并校验子进程参数（`--endpoint-file`/`--cwd`/`--parent-pid`）、列会话/新建/续聊/错误、不重复起桥、网关 shutdown 后桥退出且 endpoint 被删、复用健康外部桥且网关退出不杀它、`bridgeAutoStart:false` 与 `workbuddyBridge.autoStart:false` 不起桥、桥启动失败不影响网关（version 0.5.0）。`test/workbuddy.test.mjs` 的假桥增加 `/health`、适配器节点标 `bridgeAutoStart:false`。`npm run check`、`npm test` 六套全过。
- **本机真机实测（0.5.0，临时 4399 网关 + 隔离数据目录；未动 4317）**：`live-050-reuse`——网关探测到已有外部桥（57694）并复用（日志 `reusing existing WorkBuddy desktop bridge`），列会话 8 条，新建 `VERIFY_WB050_REUSE_OK`、续聊 `VERIFY_WB050_REUSE_RESUME_OK`（session `43404b3c-29ad-4219-bb72-1b77b34b9e03`），网关退出后外部桥仍存活、endpoint 保留。`live-050-autostart`——停掉外部桥后启动 0.5.0 网关，自动拉起内置桥（子进程为 `repo/workbuddy-bridge.mjs`，父进程即网关，带 `--parent-pid` 等参数；endpoint 换新端口），列 9 条真实桌面会话，新建 `VERIFY_WB050_AUTO_OK`、续聊 `VERIFY_WB050_AUTO_RESUME_OK`（session `f52c5f36-40ae-4199-8138-95caadf33e7f`，`meta.transport=workbuddy-desktop-bridge`、state completed、model hy4.1-flash-free）；网关 IPC shutdown 后内置桥退出（code 0）、endpoint 文件被删。证据：`D:\DSH Workspace\agent-mesh-antigravity\spike-workbuddy-20270102\live-050-reuse.json`、`live-050-autostart.json`。
- **文档**：README.md/README.en.md（WorkBuddy 章节改为“自带桌面桥并随网关自动启动”，新增配置/开关/要求/风险/实测；概览、安装、会话可见性、安全、变更记录同步）、docs/WORKBUDDY.md（自动启动与生命周期、配置表、运行要求与排错、内置桥实现方式、协议 v1 保留为外部桥参考、验证记录）、docs/DETAIL.md、locale/zh.json、locale/en.json、package.json 描述/关键词/版本 0.5.0。风险：桥依赖 WorkBuddy 内置端云远程控制通道（非公开 OpenAPI），WorkBuddy 大版本升级可能需同步适配。
### verified: WorkBuddy 桌面真桥已可用并实测通过（workbuddy-desktop-bridge，官方端云远程控制通道）

- WorkBuddy 侧提供 `workbuddy-desktop-bridge`：利用 WorkBuddy 内置 `edge-sync` 常驻扩展 + 官方 `channel-sdk` 端云远程指令通道（经 WBIPC `wb.request` 取凭证）驱动桌面 daemon 的真实会话管理（非 CLI、非 UI 自动化、不写 `workbuddy.db`/JSONL、不改 `app.asar`），对外实现 `docs/WORKBUDDY.md` 的本地桥契约 v1（`~/.workbuddy/bridge/endpoint.json`）。
- 本机 4317 实测（2027-01-02 19:40）：`workbuddy-desktop` 列出 7 条真实桌面会话；新建任务返回 `VERIFY_WB_DESKTOP_REAL_OK`（session `3c2e8e37-b564-4919-81ab-75b9da21527c`）；同 session 续聊返回 `VERIFY_WB_DESKTOP_REAL_RESUME_OK`（`meta.transport=workbuddy-desktop-bridge`）。`workbuddy` CLI 适配器仍可用（`VERIFY_WB_FINAL_OK`）。
- 此前「WorkBuddy 不支持」的临时结论/文档（提交 78d2800）已撤回；README/README.en/docs 恢复为支持 WorkBuddy 并写明桌面桥需由 WorkBuddy 侧运行（桥依赖 WorkBuddy 内置远程控制通道，非公开 OpenAPI，大版本升级可能需跟进）。
- 证据：`spike-workbuddy-20270102/live-official-desktop-new.json`、`live-official-desktop-resume.json`；`npm run check`、`npm test` 五套全过。

### feat: 0.4.0 — WorkBuddy 接入（CLI headless + 桌面桥契约 + 登录助手）

- **`workbuddy` 适配器（CLI）**：调用 WorkBuddy 5.13.2 随附 CLI（`@genie/agent-cli@2.185.0`，只带 lite-wb bundle）的 `--print --output-format json`，stdin 传任务文本。真实输出是 **JSON 数组**（`message`/`file-history-snapshot`/`reasoning`/`result` 等元素），取 `type:"result"` 元素的 `result`、`session_id`、`subtype`、`usage` 等；同时兼容 NDJSON 行/单对象与纯文本回退。续聊用 `--resume <session>`。失败判定：非零退出、`is_error:true`、空 stdout（未登录时 CLI 可能 exit 0 且 stderr 写 `Authentication required`）都记为任务 `error`。`POST /tasks/:id/cancel` 复用 0.3.0 取消机制（本地 headless 子进程）。
- 配置：`cwd`、`cliEntry`/`versionsDir`（默认自动扫描 Windows 常见 WorkBuddy 安装目录取最新版本）、`nodePath`（默认 `node`/当前 node）、`configDir`（默认 `~/.workbuddy-cli`）、`model`、`permissionMode`（默认 `dontAsk`）、`maxTurns`（默认 20）、`allowedTools`/`disallowedTools`、`mcpConfig`（默认 `{mcpServers:{}}` + `--strict-mcp-config` 防递归）。子进程环境剔除所有继承的 `CODEBUDDY_*`/`WORKBUDDY_*` 变量（含桌面端凭证交接变量），不复用桌面登录态。CLI 会话在 `configDir` 的 `projects/` 下，不出现在 WorkBuddy 桌面窗口；`GET /agents/workbuddy/sessions` 返回 `supported:false`。
- **`workbuddy-desktop` 适配器（本地桥）**：按 `docs/WORKBUDDY.md` 第三、四节的桥契约 v1 实现：读 `~/.workbuddy/bridge/endpoint.json`（`{url, token}`，仅回环 URL + Bearer token）→ `POST /sessions`（新建，取 `sessionId`）→ `POST /sessions/{id}/messages` `{text, wait:true, timeoutMs}`（等本轮结束取 `text`）；`GET /agents/workbuddy-desktop/sessions` → `GET /sessions?limit=N`（映射 id/title/cwd/createdAt/updatedAt/running，时间毫秒）。任务 `session` 存在时直接投递不新建；桌面桥任务没有子进程，`/tasks/:id/cancel` 返回 409 `not_cancellable`。**WorkBuddy 5.13.2 目前没有该桥**（官方无非 UI 桌面控制接口），此适配器由假桥测试覆盖；把桥做出来后用户只需在 `agents.json` 注册 `workbuddy-desktop`，不用再升级 agent-mesh。
- **`agent-mesh-workbuddy-login`（`workbuddy-login.mjs`）**：一次性登录助手。临时启动随附 CLI 的 `--serve`（127.0.0.1 随机端口、默认 password + `x-codebuddy-request`），用 `/api/v1/auth/login` 换内部 Bearer，再调 `/api/v1/auth/account/login` 取浏览器授权链接并轮询 `/api/v1/auth/account/status`，成功后由 CLI 自己保存登录态（Windows：`%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info`，独立于桌面端）；已登录时直接提示并退出；不打印密码/token。
- **文档**：新增双语说明线索与完整规格 `docs/WORKBUDDY.md`（用户安装/登录/注册、两个适配器配置与边界、给 WorkBuddy 侧的本地桥协议 v1、在 daemon 内实现的映射/权限/并发/安全要求、验收步骤、事实与未验证项）；README.md/README.en.md 新增「WorkBuddy 接入」章节、概览/架构图/会话可见性/安全/变更记录，并在 WorkBuddy 章节加了一句吐槽（WorkBuddy 实在过于封闭：桌面端没有任何本地控制接口，目前只能先支持 CLI，桌面端等官方开放桥）；`docs/DETAIL.md`、`agents.example.json`、`locale/zh.json`、`locale/en.json`、`mesh-mcp.mjs` 描述、`mesh.mjs` 示例、`package.json`（0.4.0、新 bin、files、keywords、check/test 脚本）同步更新。
- **测试与验证**：新增 `test/workbuddy.test.mjs`（假 CLI + 假本地桥）覆盖 JSON 数组/NDJSON/纯文本、续聊+模型参数、环境清理、空 stdout 未登录、`is_error`、非零退出、子进程取消，以及桌面桥 endpoint 读取/Bearer/新建/续聊/错误/会话列表/不可取消/缺 endpoint 等；`npm run check`、`npm test` 五套全过。 **实机**（WorkBuddy 5.13.2，独立配置 `~/.workbuddy-cli`）：`agent-mesh` 网关新适配器 `--print` 7.75s → `VERIFY_WB_ADAPTER_20270102_OK`（session `01a2d5cc-8699-77ae-bf91-b64c5a6c76aa`），续聊 5.4s → `VERIFY_WB_ADAPTER_RESUME_OK`，同一 session。**未实测**：`workbuddy-desktop` 对真实桥（5.13.2 无桥）；取消仅由假 CLI 子进程测试覆盖。

## 2026-12-30

### verified: 0.3.0 在 DSH 0.4.0-rc.2 实机验收通过（文档更新，无代码改动）

- 老板 2026-12-30 01:18 重启并升级本机 DSH 到 **0.4.0-rc.2**（`workspace.json` 已由 DSH 0.4 迁到 v3）；profile agent-mesh 0.3.0 加载成功，4317 `/health` → `version:"0.3.0", ipc:true, managedBy:"dsh-plugin"`。
- 实机验收（证据 `D:\DSH Workspace\agent-mesh-antigravity\e2e-live-20261230\验收记录.md`）：`GET /agents/dsh/sessions?limit=5` → `supported:true` 真实近期会话（含《agent-mesh开发和运维》《大总管开发和维护》等）；`limit=200` → 200 条、与 1974 条归档零交集、按 updatedAt 倒序、仅 1 条 `title:null`；真实 `/send agent=dsh` 新 headless 会话 10.8s → `VERIFY_DSH04_030_OK` + 新 `session-0b9f4bd2-94f0-4c57-845b-23c8c39822ef`（`meta.transport=dsh-headless-json`, `headlessJson:true`, events 8, finalReason completed）；同测试会话 IPC 注入续聊 6.2s → `VERIFY_DSH04_030_IPC_OK`（`meta.transport=dsh-plugin-ipc`, injected true, waited true）；取消路由 `POST /tasks/:id/cancel` 对已完成任务 409 `not_cancellable`、对不存在任务 404。生产上未 kill 运行中任务（运行中取消由 `headless-cancel.test.mjs` 的真实 fake 子进程树验证）。
- 更新 `README.md`/`README.en.md`「DSH 兼容性」矩阵为 **0.4.0-rc.2 已验证（实机）**；0.4.0 正式版尚未发布仍需未来冒烟。npm 0.3.0 已发布 tarball 的 README/CHANGELOG 为修正前言辞（代码与仓库一致）；是否发 0.3.1 仅同步 npm 文档由老板决定，本轮不改 npm 版本。

## 2026-12-29

### feat: 0.3.0 — 兼容 DSH 0.4.x + DSH 原生会话列表 + 运行中 headless 任务取消

- **DSH 0.4 兼容**：`engines.dsh` 从 `>=0.2.3` 改为 `>=0.2.3 <0.5.0-0`（DSH 的插件校验用 `semver.satisfies(..., { includePrerelease: true })`，接受 `0.4.0-rc.x`）。对照 `@deepseek-ai/dsh@0.4.0-rc.2`（2026-12-29 当前 npm `latest`、0.4.0 线最新；正式 0.4.0 尚未发布）的官方升级指南（v0.4.0-alpha.1/2/3、v0.4.0-rc.2）与 rc.2 类型/实现：`webServer.register`、`sessionController.prompt/state/list`、`sessionQuery.readSurface/readSession/readTitleSnapshots`、`workspaceRegistry.archivedSessionIds` 均存在且形状一致；本插件不使用 0.4 移除的 `Workspace.path/status()`、`agentLoop.create`、`ctx.timer`、`sessionSearch` 等。插件 `inject` 新增 `workspaceRegistry`（0.3/0.4 均提供）。**验证范围：本机 DSH 0.3.0-rc.5 上四套自动化测试全过（plugin 测试拉起真实 gateway 子进程 + mock DSH ctx；取消用 fake headless 进程树）；0.3.0 在本机真实 4317 的实机验证待 npm 批准 + profile 升级后补；0.4.0-rc.2 仅源码/接口核对，未实机运行**（本机未装 DSH 0.4，未重启生产 DSH）。Node：`engines.node` 保持 `>=18`（DSH 0.4 的 npm CLI 自身要求 `^24.22.3 || >=26.13.1`；本机 Node 26.14.0 满足）。
- **新 API `GET /agents/dsh/sessions?limit=N`**：插件托管 gateway 经 Node IPC 向宿主请求 `sessionController.list({}, signal)` + `sessionQuery.readTitleSnapshots(ids, signal)`，并剔除 `blank` 与会话归档表 `workspaceRegistry.archivedSessionIds`；返回 `{agent:"dsh", supported:true, sessions:[{id,title,cwd,createdAt,updatedAt,running}]}`（Unix epoch 毫秒、按 updatedAt 倒序、limit 默认 20 范围 1..200）。只读，不写/不改会话日志。独立 gateway 无 DSH 上下文：`200 {agent:"dsh", supported:false, sessions:[], note:"DSH session listing requires the DSH plugin-managed gateway (IPC)"}`。
- **新 API `POST /tasks/:id/cancel`**：只取消 agent-mesh 自己启动的本地 headless 子进程任务（`hermes` / `codex` / `antigravity` CLI / `dsh` headless 回退）。只终止本任务登记的 child 进程树（Windows `taskkill /PID <pid> /T /F`；POSIX detached 进程组 `process.kill(-pid, ...)`），不按镜像名查杀，绝不碰主 DSH/桌面进程、DSH 注入会话或其他任务。task 新终态 `cancelled`，写 `cancelledAt`/`cancelReason:"user"`、`result:null`、`error:null`；`/tasks/:id`、`/tasks`、`/dashboard/data` 的 task 新增 `cancellable`、`cancelledAt`、`cancelReason`。已 `cancelled` 重复取消返回 200；已 `done`/`error` 或非子进程任务（opencode HTTP / antigravity-desktop 桥 / dsh IPC 或 injectUrl / 远端转发 / 遗留 running 记录）返回 409 `{error:"not_cancellable", taskId, status, message}`；不存在 404 `{error:"task not found"}`。
- **`dsh` headless `--json` 修复新会话 id**：`dshSend` 的 headless 调用追加 `--json`，解析 NDJSON 的 `session`/`final` 事件，新会话返回 `result.sessionId`（如 `session-...`）、`result.text=final.text`、`meta.transport:"dsh-headless-json"`、`meta.headlessJson:true`；非 JSON/无 final 输出回退旧行为（`text=stdout.trim()`、`sessionId=task.session||null`、`meta.headlessJson:false`）。DSH 0.3.0-rc.5 与 0.4.0-rc.2 的 headless `--json` 事件结构一致（源码核对）。
- **测试**：`test/plugin.test.mjs` 扩展 DSH 会话列表（mock ctx：`sessionController.list`、`sessionQuery.readTitleSnapshots`、`workspaceRegistry.archivedSessionIds`；断言字段、倒序、limit 截止、剔除 blank/archived、只读调用、inject 列表更新）；新增 `test/headless-cancel.test.mjs`（fake DSH CLI `--json` 成功/普通回退、injectUrl 运行中取消 409、取消 dsh 与 antigravity 任务后父子进程死亡、并发任务/旁观进程/gateway 存活、重复取消 200、done 409、未知 404、磁盘状态 `cancelled`）。`npm run check` 通过；`npm test` 四套全过（plugin / opencode / antigravity / headless-cancel）。
- **文档**：`README.md` / `README.en.md` 增加「DSH 兼容性」矩阵（含 0.4.0-rc.2 待实机验证项与 Node 说明）和两个新 API 的精确请求/响应示例、取消边界与 `dsh` headless `--json` 说明；`CHANGELOG.md`、`docs/DETAIL.md`、`locale/*.json` 同步更新；README/DETAIL 变更记录留痕。
- **发布/升级**：GitHub main/tag `v0.3.0`、npm 发布与本机 profile 升级状态见 `D:\DSH Workspace\agent-mesh-antigravity\upgrade-report-20261229.md`。依据：老板 2026-12-29 指示（经大总管会话转达）；12-29 误派活复盘（DSH 原生 sessions 列表、运行中 headless 取消）。

## 2026-12-26

### feat: 0.2.2 — 接入 Antigravity：CLI（`agy` headless）+ 桌面 App 会话（官方 sidecar 桥，`--as-user`）

- **新适配器 `antigravity`（type: antigravity）**：`agy --input-format stream-json --output-format stream-json`，stdin 一条 `{"event":"user","message":{"content":"..."}}`；`--conversation` 续聊；可配 model/effort/agent/mode/sandbox/skipPermissions/disableSlashCommands/cwd；`command` 缺省自动找 Windows `%LOCALAPPDATA%\agy\bin\agy.exe`，`commandArgs` 可加前置参数。stdout 逐行解析只保留最后一条 `event=result`（不整段攒内存）；`result.status !== "SUCCESS"`（agy 在模型错误/超时时也可能 exit 0）或找不到 result 事件一律报错；`--print-timeout` 比 gateway 超时略短，便于 CLI 自己输出结构化错误；超时 taskkill 杀进程树。
- **新适配器 `antigravity-desktop`（type: antigravity-desktop）**：经本地 **Antigravity sidecar 桥**（只绑 127.0.0.1 + 随机 token）调 `agentapi send-message --as-user`，桌面会话收到的就是**用户身份**（`USER_INPUT`，非 `SYSTEM_MESSAGE`）；新会话用 `CreateConversation` 出现在桌面 App 列表；续聊前查 `GetConversation` 必须 `RUN_STATE_IDLE`（忙/不存在直接报错且不发送）；等回复以“发送前 step_index 基线 → 新的 `USER_EXPLICIT/USER_INPUT` → `runState=IDLE` → 之后最后一条 `PLANNER_RESPONSE`”为准，并 300ms 复查；文本从 `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript_full.jsonl` 读取。`/agents/:id/sessions` 支持桌面会话列表。
- **sidecar 桥**：新增 `antigravity-sidecar/bridge.mjs`、`install.mjs`（也注册为全局 bin `agent-mesh-antigravity-sidecar`）。安装会放好 `~/.gemini/config/sidecars/agent-mesh-bridge/{bridge.mjs,sidecar.json}` 并在 `~/.gemini/config/config.json` 打开 `sidecars.agent-mesh-bridge.enabled`（先备份 config.json）；App 自动拉起，桥把 `{port,token,pid}` 写到 `~/.gemini/antigravity/sidecar_data/agent-mesh-bridge/data/bridge.json` 供 gateway 每次调用重读；`--uninstall` 只清自己装的目录/配置/项目。
- **配套**：`README.md` 新增 Antigravity 接入说明、`agents.example.json` 两个示例、`docs/DETAIL.md`、`locale/zh.json`、`mesh-mcp.mjs` 工具描述补上两个 agent 名并把 `serverInfo.version` 改为读取 package.json；`mesh.mjs` 输出列宽适配长名字；`package.json` 版本 0.2.2、files 加 `antigravity-sidecar`、check/test 加新文件。
- **回归**：新增 `test/antigravity.test.mjs`（假 agy + 假 sidecar 桥，覆盖 CLI 新建/续聊/错模型(exit 1 ERROR)/缺 result 事件/超时；桌面新建/续聊忽略中间 tool-calls 进度、忙会话拒绝、会话列表、消息长度上限；CLI sessions 不支持）。`npm test` 三套全过。
- **真实环境实测（本机 2026-12-26）**：`agy 1.6.4` 已登录；经独立 gateway（端口 4399）走 /send：CLI 新会话 12s 返回 `GATEWAY_CLI_NEW_OK`，续聊同 conversation_id、numTurns=2；错模型正确报 ERROR。桌面新建会话 6s 返回 `GATEWAY_DESKTOP_NEW_OK`（meta role=USER_INPUT、step 0→1）；续聊指定 `--model flash_lite` 3s 返回，transcript 显示 USER_INPUT（step 4→5）。测试会话已删（桌面 1 条 + CLI 4 条）。
- **已知边界**：桌面 `agentapi` 消息走命令行（默认上限 24000 字符）；不能指定 cwd（默认 outside-of-project）；审批要人点会停在 RUNNING（无取消接口）；`transcript_full.jsonl` / `agentapi` / hub 文件都是 Antigravity 非公开契约，升级可能变。

### docs: 中英文双语 README

- 新增英文完整版 `README.en.md`；中文 `README.md` 顶部加 `简体中文 | [English](README.en.md)`，英文版顶部 `[简体中文](README.md) | English`；中文命令表补上 0.2.2 新增的 `agent-mesh-antigravity-sidecar`；两个 README 末尾加文档变更记录。依据：老板 2026-12-26「github上需要写中英文双版面的说明」。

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
