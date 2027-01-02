# agent-mesh

[简体中文](README.md) | English

**A cross-agent, cross-machine task bus**: any agent or script can use one simple HTTP API to hand a task to DSH, opencode, Hermes, Codex, Antigravity, WorkBuddy or other agents on this machine or another one, retrieve the result, and watch every call on a live dashboard.

It is not only for DSH. The DSH plugin just bundles the **gateway + DSH session injection** so that DSH users get everything from a single plugin; the same gateway, CLI and MCP server also work for other agents and scripts.

```
Caller (any agent / script / CLI)
        │  POST /send {agent:"d70/opencode", message:"..."}
        ▼
┌─────────────────────────┐
│ gateway (one per host)  │  registry: agent name → local adapter or remote gateway
│  :4317                  │
└───────────┬─────────────┘
            │  local: call the adapter directly      remote: forward to peer /send, then poll /tasks/:id
            ▼
   DSH / opencode / Hermes / Codex / Antigravity (CLI + desktop) / WorkBuddy (CLI + desktop bridge)
```

- **Cross-machine**: run one gateway per machine; `machine/agent` is forwarded to that machine and the result is brought back.
- **Cross-agent**: built-in adapters for DSH, opencode, Hermes, Codex, Antigravity (`antigravity` for the CLI; `antigravity-desktop` for the desktop app) and WorkBuddy (`workbuddy` for the CLI; `workbuddy-desktop` for the desktop bridge); adding an agent only takes a new entry in `agents.json`.
- **Asynchronous tasks with persisted results**: `POST /send` returns a `taskId`; results are stored in `data/tasks/` and recent tasks remain available after a gateway restart.
- **Live dashboard**: `http://127.0.0.1:4317/dashboard`
- **Native DSH session listing (0.3.0)**: under the DSH plugin-managed gateway, `GET /agents/dsh/sessions?limit=20` returns recent DSH sessions (excluding archived and blank sessions); a standalone gateway has no DSH context and returns `supported:false`.
- **Cancel a running headless task (0.3.0)**: `POST /tasks/:id/cancel` only cancels local headless child-process tasks started by agent-mesh itself (`hermes` / `codex` / `antigravity` CLI / `dsh` headless), and terminates only the child process tree registered to that task.
- **WorkBuddy integration (0.4.0; since 0.5.0 the desktop bridge is bundled and auto-started with the gateway)**: `workbuddy` drives WorkBuddy's bundled CLI headlessly (`--print`, new sessions/resume/cancel); `workbuddy-desktop` speaks the local desktop bridge contract v1 in [docs/WORKBUDDY.md](docs/WORKBUDDY.md). Since agent-mesh 0.5.0 the **desktop bridge is bundled (`workbuddy-bridge.mjs`, command `agent-mesh-workbuddy-bridge`)**: when `workbuddy-desktop` is configured the gateway spawns it as a child process, stops it on exit/reload and cleans up the endpoint file; a healthy external bridge is reused. It is built over WorkBuddy's internal edge-sync remote-control channel (not a public OpenAPI); WorkBuddy Desktop must be installed, logged in and running; Node 20+ is required for the bridge. New `agent-mesh-workbuddy-login` helper.
- **Zero dependencies**: only Node 18+ is required; no third-party npm packages (the bundled WorkBuddy desktop bridge needs Node 20+).
- **All-in-one DSH plugin**: installing `@tanson515/agent-mesh` ships the gateway, DSH session-injection routes, dashboard, CLI and MCP bridge; DSH starts the gateway automatically when the plugin loads.

## Installation

### Option A: install as a DSH plugin (recommended)

Search for **agent-mesh** in the DSH plugin market (entry `tanson515/agent-mesh`), or run:

```powershell
dsh plugin add @tanson515/agent-mesh
```

Requires DSH `>= 0.2.3 < 0.5.0` (DSH 0.3.x and 0.4.x supported; see "DSH compatibility" below for the verification scope). After installing and loading it (restart DSH if needed):

- The plugin starts the bundled agent-mesh gateway automatically (default `127.0.0.1:4317`)
- It installs the DSH session-injection and read-only session-tail routes (`POST /dsh-mesh/inject`, `GET /dsh-mesh/session-tail`)
- The gateway calls `sessionController.prompt` over in-process DSH IPC, so it can continue desktop sessions (a headless CLI cannot resume them)
- Default config is `$DSH_HOME/agent-mesh/agents.json` (usually `~/.dsh/agent-mesh/agents.json`), generated on first run; task records live in `$DSH_HOME/agent-mesh/data/`, logs in `$DSH_HOME/agent-mesh/logs/gateway.log`
- If an external gateway is already listening on the configured port, the plugin does not start another one and logs a hint: stop the external gateway and reload the plugin to use DSH IPC injection
- Disabling or uninstalling the plugin stops the gateway it started
- If `workbuddy-desktop` is configured, the gateway also auto-starts the bundled WorkBuddy desktop bridge (see "WorkBuddy integration"); it stops when the gateway exits or reloads

> If you already have the `dsh-mesh-inject` plugin in DSH, do not install it alongside this one; `dsh-mesh-inject` has been merged into `@tanson515/agent-mesh`.

### Option B: standalone use (CLI / MCP)

```powershell
npm install -g @tanson515/agent-mesh
# or run directly with npx
```

Installed commands:

| Command | Purpose |
|---|---|
| `agent-mesh` | CLI client (list agents, send tasks, inspect tasks, list sessions) |
| `agent-mesh-gateway` | Start a standalone HTTP gateway |
| `agent-mesh-mcp` | MCP stdio server (for MCP-capable agents) |
| `agent-mesh-antigravity-sidecar` | Install / uninstall the Antigravity desktop sidecar bridge |

You can also run them straight from the repository:

```powershell
node gateway.mjs
node mesh.mjs agents
node mesh.mjs send opencode "check the project status"
node mesh.mjs sessions opencode
node mesh.mjs tasks --limit 10
```

## Configuring `agents.json`

The DSH plugin reads `$DSH_HOME/agent-mesh/agents.json` by default (override with `AGENT_MESH_CONFIG`); a standalone `node gateway.mjs` reads `agents.json` from the current directory. Copy [`agents.example.json`](agents.example.json) and adapt it:

```jsonc
{
  "machine": "my-laptop",            // name of this machine; remote calls use "name/agent"
  "host": "127.0.0.1",               // use 0.0.0.0 (or a LAN address) for cross-machine use
  "port": 4317,
  "token": "",                       // required across machines; empty token allows loopback only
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
    "d70": { "url": "http://100.x.x.x:4317", "token": "the same token" }
  }
}
```

- When the DSH plugin starts the gateway, DSH sessions (including desktop sessions) are injected over IPC, and `dsh` only needs `{ "type": "dsh" }`; only tasks without `session` go headless.
- A standalone `agent-mesh-gateway` process has no DSH IPC channel and cannot bypass DSH's owner authorization over HTTP; to continue DSH desktop sessions, use the gateway started by the DSH plugin.
- `opencode` needs `opencode serve --port 4096 --hostname 127.0.0.1` running first; Hermes / Codex use the login state of their own CLI.
- Available environment variables: `AGENT_MESH_CONFIG`, `AGENT_MESH_DATA_DIR`, `AGENT_MESH_PORT`, `AGENT_MESH_HOST`, `AGENT_MESH_TOKEN`; the plugin also recognises `DSH_HOME`, `AGENT_MESH_HOME`.
- For cross-machine use, set the same `token` on both machines and add each other under `remotes`; never commit an `agents.json` containing real tokens.

### Antigravity integration (new in 0.2.2)

**CLI (`type: "antigravity"`)**

- Install the official Antigravity CLI (`agy`) first and sign in (`agy login --status` should report signed in).
- Minimal config: `{ "type": "antigravity" }`. On Windows it auto-detects `%LOCALAPPDATA%\agy\bin\agy.exe`; you can also set `command` to an absolute path; `commandArgs` prepends extra arguments (for wrappers / tests).
- Optional: `model` (must be a slug printed by `agy models`, e.g. `gemini-4-hydrogen-low`; the desktop tier aliases `flash_lite/flash/pro` are not accepted by the CLI), `effort`, `agent`, `mode` (accept-edits/auto/plan), `cwd`, `sandbox`, `skipPermissions`, `disableSlashCommands` (default true), `timeoutMs`.
- Requests use `--input-format stream-json --output-format stream-json` with one user event on stdin (so they do not hit the Windows command-line length limit); pass `session` to continue (→ `--conversation`). The adapter accepts only `result.status === "SUCCESS"`: `agy` may exit 0 on model errors or timeouts, so the envelope is authoritative; a missing result event is also an error. stderr carries diagnostics and is preserved in `meta.stderr`.
- The long-running wait timeout `timeoutMs` is also passed as `--print-timeout` (slightly shorter than the gateway timer, so the CLI can emit its own structured error).

**Desktop app (`type: "antigravity-desktop"`)**

- Install the sidecar bridge first: run the global command `agent-mesh-antigravity-sidecar` (or `node <package>/antigravity-sidecar/install.mjs`). It installs `bridge.mjs` / `sidecar.json` into `~/.gemini/config/sidecars/agent-mesh-bridge/` and enables `sidecars.agent-mesh-bridge.enabled` in `~/.gemini/config/config.json`. While the Antigravity App is running it starts the bridge automatically (visible as `agent-mesh bridge` on the App's **Automations** page); uninstall with `agent-mesh-antigravity-sidecar --uninstall`.
- Minimal config: `{ "type": "antigravity-desktop" }`. Optional: `defaultModel` (default `flash`), `model`, `projectId`, `environmentId`, `tags`, `titlePrefix`, `bridgeFile`, `appDataDir`, `maxMessageChars` (default 24000).
- New conversations go through `CreateConversation` and show up in the desktop app's conversation list; continuing passes `session` = the desktop conversation id. The bridge delivers messages with `agentapi send-message --as-user`, so the desktop conversation receives a **message from you, the user** (`USER_INPUT`), not a system notice.
- A target conversation must be `RUN_STATE_IDLE` before anything is sent; a busy or missing conversation fails immediately (no message is sent, and another turn's reply is never picked up by mistake). Replies are read back from the local `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript_full.jsonl` (the last `PLANNER_RESPONSE` of the turn). **That file is Antigravity's own, not a public contract, and may change in an update.**
- Limits: `agentapi` takes the message on the command line, so a message is capped at 24000 characters by default (`maxMessageChars` is adjustable, but too large runs into the Windows 32K limit); messages cannot start with `-`; a tool that needs approval leaves the conversation in `RUN_STATE_RUNNING` until someone clicks approve (the task times out with an error; there is no cancel API); `cwd` cannot be set (new desktop conversations default to `outside-of-project`, `workspaceUris: []`).
- The sidecar bridge listens on `127.0.0.1` only, and every request must carry the random token from `bridge.json`. `bridge.json` lives at `~/.gemini/antigravity/sidecar_data/agent-mesh-bridge/data/bridge.json`; the gateway re-reads it on every call, so new ports/tokens after an App restart are picked up automatically.

### WorkBuddy integration (new in 0.4.0; since 0.5.0 the desktop bridge is bundled and auto-started with the gateway)

> A small rant: WorkBuddy is really too closed — its desktop app still doesn't expose a proper public local control API; we had to build a bridge over its built-in edge-sync remote-control channel (edge-sync + channel-sdk) just to hook up real desktop sessions. It wasn't easy.

**CLI mode (`type: "workbuddy"`)**

- Uses the headless CLI bundled with WorkBuddy 5.13.2 (`...\resources\app.asar.unpacked\cli\bin\codebuddy`; lite-wb bundle only, no TUI or built Web UI). Log it in once on its own: `npx -p @tanson515/agent-mesh@0.5.0 agent-mesh-workbuddy-login` (or `node workbuddy-login.mjs` in the package directory). It temporarily starts the CLI's own `--serve` service, prints a browser authorization URL and waits for completion; the CLI stores its login at `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info`, **separate from WorkBuddy Desktop's login** (Desktop keeps working untouched).
- Minimal config: `{ "type": "workbuddy" }`. Optional: `cwd`, `configDir` (default `~/.workbuddy-cli`), `nodePath` (default `node`; under the DSH plugin prefer an absolute Node path such as `D:/tools/node/node.exe`), `model`, `permissionMode` (default `dontAsk`), `maxTurns` (default 20), `allowedTools`/`disallowedTools`, `mcpConfig` (defaults to `{ "mcpServers": {} }` with `--strict-mcp-config` to prevent recursion); `cliEntry`/`versionsDir` auto-detect the newest installed WorkBuddy CLI.
- Results: `result.text` is the final reply, `result.sessionId` is copied to `task.session`; pass `session` to continue (`--resume`); `result.meta.transport` is `workbuddy-cli`. The CLI's `--output-format json` actually prints a **JSON array** (`message`/`reasoning`/`result` items); the adapter picks the `type:"result"` item and also accepts NDJSON or a single object.
- Failure detection does not rely on the exit code: when not logged in, the CLI may exit 0 with empty stdout and `Authentication required...` on stderr; empty output/auth errors, `is_error:true` and non-zero exits all become task `error`.
- `POST /tasks/:id/cancel` works (local headless child; same cancel machinery as 0.3.0). CLI sessions live under `projects/` in `configDir` (default `~/.workbuddy-cli`) and **do not appear in WorkBuddy Desktop**; `GET /agents/workbuddy/sessions` returns `supported:false`.

**Desktop mode (`type: "workbuddy-desktop"`; since 0.5.0 the desktop bridge is bundled and auto-started with the gateway)**

- WorkBuddy 5.13.2 has no public local desktop-control API. Since agent-mesh 0.5.0 a **WorkBuddy desktop bridge is bundled — `workbuddy-bridge.mjs` (command `agent-mesh-workbuddy-bridge`)**: it uses WorkBuddy's built-in edge-sync remote-control channel (resident extension `edge-sync` + official `channel-sdk`, obtaining credentials via the WBIPC `wb.request` pipe) to drive the real desktop daemon session manager (not the CLI, not UI automation, no DB/install-file changes). It listens on a random loopback port with a random Bearer token and writes `~/.workbuddy/bridge/endpoint.json`. Protocol: [docs/WORKBUDDY.md](docs/WORKBUDDY.md).
- **Auto start/stop**: when `agents` contains a `workbuddy-desktop` node (without an explicit `url`/`token` and without auto-start disabled), the gateway starts the bridge as a child process at startup and stops it (removing the endpoint file it wrote) when the gateway exits or reloads; if a healthy external bridge already owns the endpoint, it is reused and nothing is spawned. A failed bridge start (WorkBuddy Desktop missing / not logged in / not running) is only logged and retried with backoff; the gateway and other agents keep working. No WorkBuddy-side bridge code is needed anymore.
- Config: minimal `{ "type": "workbuddy-desktop", "cwd": "D:/workbuddy workspace" }`; optional `endpointFile` (default `~/.workbuddy/bridge/endpoint.json`), `bridgeAutoStart` (default true; `false` = external bridge only), `versionsDir`, `bridgeNodePath`, `bridgeCwd`, `timeoutMs`; optional top-level `workbuddyBridge: { "autoStart": true, "nodePath": "...", "versionsDir": "..." }`. Setting `url`/`baseUrl`/`token` means an external bridge is used and the bundled bridge is not started. The bridge can also be run standalone: `node workbuddy-bridge.mjs --port 0 --cwd "..."`.
- Requirements and risk: WorkBuddy Desktop must be installed, logged in and running; the bridge needs Node 20+ (the gateway runtime is used by default; `nodePath` can point to an absolute Node executable). The bridge relies on WorkBuddy's internal remote-control channel (not a public OpenAPI), so major WorkBuddy upgrades may require bridge updates. Logs go to `$DSH_HOME/agent-mesh/logs/gateway.log` (prefix `[workbuddy-bridge]`). Desktop bridge tasks are not cancellable (`POST /tasks/:id/cancel` returns 409 `not_cancellable`).
- Verified live (0.5.0): a temporary gateway on port 4399 auto-started the bundled bridge (parent = gateway) and listed 9 real desktop sessions; a new task returned `VERIFY_WB050_AUTO_OK` (session `f52c5f36-40ae-4199-8138-95caadf33e7f`) and a resume returned `VERIFY_WB050_AUTO_RESUME_OK`; stopping the gateway stopped the bridge and removed the endpoint. With a healthy external bridge, the gateway reused it without spawning another (`VERIFY_WB050_REUSE_OK` / `VERIFY_WB050_REUSE_RESUME_OK`, session `43404b3c-29ad-4219-bb72-1b77b34b9e03`).

#### WorkBuddy is closed: what we actually use, what a WorkBuddy upgrade can break, and how to fix it

**What is used today (WorkBuddy's internal remote-control path, not a public API)**

WorkBuddy Desktop exposes no local control interface for external programs: the desktop session service only lives on the private stdio link between its main process and the daemon; the WBIPC named pipe has no session channel; third-party extensions cannot stay resident; and the installed `app.asar` has an integrity check and cannot be modified. The agent-mesh 0.5.0 bridge therefore borrows the built-in link WorkBuddy **uses to let its own mobile app / mini-program / web remote-control the desktop**:

| Layer | WorkBuddy internal mechanism used (as of WorkBuddy 5.13.2) |
|---|---|
| Execution end | The resident desktop extension `edge-sync` (`<WorkBuddy versions>/<ver>/resources/app.asar.unpacked/resources/extensions/edge-sync/server/index.cjs`); the daemon forks it at startup, it subscribes to the `executor:{deviceId}` channel of the official cloud channel and executes remote commands |
| SDK | The official `channel-sdk` inside the same file (`SDK_VERSION`; 2.5.2 on 5.13.2 here): the bridge reads the file read-only, appends an export in memory and loads it with `_compile` (**nothing is written back; `app.asar` is untouched**), then uses its `handshake()` to join the official wss channel (the URL is decided inside the SDK) |
| Credentials | Over the WBIPC named pipe (`endpoint` + `ticket` from `~/.workbuddy/wbipc/endpoint.json`; `session_hello` / `session_challenge` / `session_prove` handshake) it calls `wb.request` -> `http.fetch`; the desktop daemon, carrying its own login, requests `POST /edge-cloud/credentials` for a `connectToken` (`scopes: ["executor:<deviceId>"]`, `clientType:"web"`, `chSdkVersion`, `capabilities`, ...) |
| Identity | `account.uid` from `~/.workbuddy/auth/workbuddy-desktop.info` and `~/.workbuddy/device-id`; the bridge consumer deviceId is `wbmesh-<first 24 hex chars of sha256(home\|workbuddy-desktop-bridge)>` |
| Remote commands | To `executor:{deviceId}`: `session.create`, `prompt.submit`, `wb:conversations:list` / `get` / `requestEntries` / `cancelByUser`, etc. Messages are executed by the real desktop daemon `ConversationService`, so sessions are visible in the desktop window and can be resumed |
| External surface | The bridge serves contract v1 on a random `127.0.0.1` port (`GET /health`, `GET /sessions`, `POST /sessions`, `POST /sessions/{id}/messages`) with a random Bearer token and writes `~/.workbuddy/bridge/endpoint.json` (0600) |

Every layer above is a **WorkBuddy internal implementation**: no public documentation and no compatibility promise — we are driving on its remote-control channel. It is not that agent-mesh prefers this; WorkBuddy simply offers no proper local API.

**What a WorkBuddy upgrade can do**

- **Minor upgrades**: usually harmless — on every start the bridge scans the WorkBuddy installation directory for the **newest version** of `edge-sync` and loads that version's own `channel-sdk` in memory, so it is not pinned to an old file (`versionsDir` can override the search directory).
- **Any of the following changes will break the bridge or make it misbehave**:
  - the `edge-sync` extension path/entry is renamed (no longer `.../extensions/edge-sync/server/index.cjs`), or it no longer exports `init_lib` / `lib_exports` (the bridge injects `module.exports.__chsdk` in memory and `_compile`s it, then reads `SDK_VERSION` and calls `handshake`);
  - the official channel/credential flow changes: request/response fields of `/edge-cloud/credentials` (e.g. `connectToken`), `handshake` arguments, `scopes` / `clientType`, `request()` signature or response shape;
  - the remote command set is renamed or reshaped: method names/arguments/response fields of `session.create`, `prompt.submit`, `wb:conversations:list|get|requestEntries|cancelByUser|getPendingInfo` (the bridge parses `items[].id/title/space.cwd/state/lastActivityAt`, `requests[].requestSeq`, `userMessage.content[].text`, `assistantMessage.content[].text`, `state`, `usage.details`, `responseModel.id/name`, etc.);
  - WBIPC changes: `endpoint`/`ticket` in `~/.workbuddy/wbipc/endpoint.json`, handshake messages (`session_hello` / `session_challenge` / `session_prove` / `session_hello_ack`), `broker/GetPipe` or `c:wb.request/http.fetch` renamed or with new parameters;
  - identity files change: location/fields of `account.uid` in `workbuddy-desktop.info` or `device-id`; or login/device-binding/remote-control switch policies change (need to log in again / enable remote control / re-bind the device).
- **Symptoms**: the gateway log shows `WorkBuddy desktop bridge not available (...)` and retries with backoff (5s→10s→…→60s), or `[workbuddy-bridge]` lines report `未找到 WorkBuddy 内置 edge-sync/server/index.cjs` (edge-sync not found), `WBIPC endpoint.json 不可读` (unreadable), `获取 channel-sdk 凭证失败` (credential failure), or tasks error/time out after `bridge listening`. The gateway and other agents keep working. The `workbuddy` (bundled CLI) adapter is a separate path (CLI child process) and is normally not affected by a desktop-bridge break.
- agent-mesh `workbuddy-desktop` has only been verified against **WorkBuddy 5.13.2**; newer versions are untested. If it breaks, follow the steps below.

**When it breaks after an upgrade: how to diagnose and fix**

1. **Upgrade agent-mesh first**: check for a newer release (WorkBuddy notes in README/Release). The bridge and gateway supervisor are bundled, so an upgrade brings fixes; top-level `workbuddyBridge.script` can also point to a custom bridge script.
2. **Read the logs to find the failing layer**: in `$DSH_HOME/agent-mesh/logs/gateway.log` search for `WorkBuddy desktop bridge` and `[workbuddy-bridge]` (the line above `not available (...)` has the concrete error). First confirm WorkBuddy Desktop itself opens, is logged in and can chat manually. Then run the bridge manually against a temporary endpoint (does not touch the gateway): `node workbuddy-bridge.mjs --port 0 --endpoint-file C:/Users/<you>/AppData/Local/Temp/wb-test-endpoint.json --cwd "D:/workbuddy workspace"` and see whether it stops at `loaded official channel-sdk ...`, `channel-sdk connected` or `bridge listening`.
3. **`edge-sync` path/entry changed**: inspect `D:/Program Files/WorkBuddy/versions/<new version>/resources/app.asar.unpacked/resources/extensions/edge-sync/`. If the directory moved, point `workbuddyBridge.versionsDir` (or env `WORKBUDDY_VERSIONS_DIR`) at the new `versions` directory; if the entry file/relative path changed (e.g. `server/index.mjs`, `index.js`), update the candidate paths in `findEdgeSyncEntry()` in `workbuddy-bridge.mjs` (it only locates and picks the newest `index.cjs`).
4. **`channel-sdk` fails to load/connect**: read the new `edge-sync/server/index.cjs` (read-only) and check exports `init_lib` / `lib_exports`, `SDK_VERSION`, and the `handshake(...)` / `request(channel, payload, options)` signatures. Update `loadOfficialChannelSdk()` (the in-memory export injection), `ensureSdk()` (`handshake` arguments/callbacks), `fetchCreds()` (`POST /edge-cloud/credentials` body and `connectToken` parsing) and `remoteCall()`. If the SDK switched from CJS to ESM or was split into files, adapt the in-memory loading (still read-only from the installed version).
5. **WBIPC / credential chain fails** (`WBIPC endpoint.json 不可读`, handshake timeout, `wb.request` error, `获取 channel-sdk 凭证失败`): confirm `~/.workbuddy/wbipc/endpoint.json` is still written by the running desktop and still has `endpoint`/`ticket`; compare the handshake fields, pipe name, `broker/GetPipe` and `c:wb.request/http.fetch` with the new version and update `WbipcClient` (`_connect`, `rpcRaw`, `gatewayFetch`) as needed. If the desktop simply is not running or not logged in, open and log in to WorkBuddy Desktop first (the bridge relies on the desktop login, not the CLI login). Also check that `~/.workbuddy/auth/workbuddy-desktop.info` has `account.uid` and `~/.workbuddy/device-id` exists; if fields moved, update `readDesktopIdentity()`.
6. **Connected but commands fail** (logs show `channel-sdk connected` and `bridge listening`, yet create/resume/list errors, wrong response shape, or endless timeouts): inspect the new `app.asar` / `edge-sync` read-only for the actual names/arguments/response fields of `wb:conversations:*`, `session.create` and `prompt.submit` (extract read-only with `npx asar extract` or grep; **never write back into the install directory or modify `app.asar`**), then update `api.listSessions()`, `createSession()`, `sendMessage()`, `getConversation()`, `getHistory()` and `remoteCall()` in `workbuddy-bridge.mjs` (payloads and field parsing: `requestSeq`, `userMessage.content`, `assistantMessage.content`, `state`, `usage`, `responseModel`, etc.). If a timeout hint says the desktop has a pending item, handle the permission/question in the WorkBuddy window.
7. **How to verify a fix**: `node --check workbuddy-bridge.mjs`; `npm run check && npm test` (6 suites, including the fake-bridge `test/workbuddy-bridge-auto.test.mjs`); then start a gateway on a **temporary port** (do not touch 4317 — e.g. copy `agents.json`, set `port` to 4399 and `host` to `127.0.0.1`, use a separate data dir) and call `GET /agents/workbuddy-desktop/sessions?limit=5` and `POST /send` with "Reply with exactly OK and nothing else. Do not call any tools."; check `result.text` is correct, `session` is non-empty, and the session is visible in the desktop window. Finally update CHANGELOG/README, commit, release, and sync npm, GitHub Release and the marketplace en/zh entry.
8. **If WorkBuddy removes or incompatibly changes the channel**: ask WorkBuddy for an authenticated local bridge inside the desktop daemon (protocol: section 3 of [docs/WORKBUDDY.md](docs/WORKBUDDY.md)); agent-mesh supports external bridges — set `url`/`token` on the node, or `bridgeAutoStart:false` to turn off the bundled bridge and connect an external one. **Do not** fall back to UI automation, editing `workbuddy.db` or forging `projects/*.jsonl` — that is not desktop-session integration and is unstable.

> All maintenance entry points live in the bundled `workbuddy-bridge.mjs` (auto start/stop and health probing live in `gateway.mjs`); the old WorkBuddy-side reference bridge is no longer needed.

- User registration (`agents.json`), CLI login, and the WorkBuddy-side bridge contract/implementation requirements are all documented in [docs/WORKBUDDY.md](docs/WORKBUDDY.md).

## DSH compatibility (0.3.0)

`engines.dsh`: `>=0.2.3 <0.5.0-0`. DSH validates plugin versions with `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`, so `0.4.0-rc.x` is accepted.

| DSH version | Verification | Notes |
|---|---|---|
| **0.4.0-rc.2 (current on this machine; upgraded/restarted 2026-12-30 01:18)** | **Verified (live)** | 4317 gateway 0.3.0 (`ipc:true, managedBy:dsh-plugin`); `GET /agents/dsh/sessions?limit=5` returns `supported:true` with real recent sessions; limit=200 check: zero intersection with the 1974 archived ids in workspace v3, sorted by `updatedAt` descending; real `/send agent=dsh` new headless session 10.8s → `VERIFY_DSH04_030_OK` + new `session-0b9f4bd2-…` (`meta.transport=dsh-headless-json`, `headlessJson:true`); IPC injection follow-up on the same test session 6.2s (meta `transport=dsh-plugin-ipc`, `injected:true`); cancel route → 409 `not_cancellable` on a finished task, 404 on an unknown task; works after DSH 0.4 migrated `workspace.json` to v3 |
| 0.3.0-rc.5 (previous on this machine) | 0.2.2 ran live before; 0.3.0 covered by automated tests | 0.3.0 itself was not live-run on a 0.3.0-rc.5 host (the owner upgraded directly from 0.3.0-rc.5 to 0.4.0-rc.2); all four `npm test` suites pass (the plugin test starts a real gateway child process with a mock DSH ctx; the headless-cancel test uses fake CLIs to verify `--json` and process-tree cancellation) |
| Other 0.3.x releases | Backward compatible (not run per release) | Accepted by `engines.dsh`; the host services used are the same as on 0.3/0.4 |
| 0.4.0 GA | Not released yet (as of 2026-12-30) | Smoke-test on 0.4.0 GA once available |
| `<0.2.3` or `>=0.5.0-0` | Rejected by `engines.dsh` | — |

**Verification scope**: 0.4.0-rc.2 is the version verified live on 2026-12-30 (above); 0.4.0 GA is not released yet. Static review found no use of DSH 0.4 removals such as `Workspace.path/status()`, `agentLoop.create`, `ctx.timer` or `sessionSearch`. Cancellation of a running process tree is verified by `headless-cancel.test.mjs` with real fake child processes (parent + grandchild); on the live 4317 gateway only 404/409 probes were done — no running production task was killed.

- **Node**: the gateway/CLI still have zero third-party dependencies and `engines.node: >=18`; the DSH plugin runs inside DSH's own Node runtime (the DSH 0.4 npm CLI itself declares `node: ^24.22.3 || >=26.13.1`; this machine runs Node 26.14.0).
- **0.4 data note**: the first DSH 0.4 start upgrades `workspace.json` / `schedule.json` one-way to v3, which older versions refuse to read; this plugin only reads `archivedSessionIds` (through `workspaceRegistry`) and never writes those storage files; back them up per the official upgrade guide before upgrading or rolling back.

## HTTP API

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Liveness, machine name, version, agent/remote list; a plugin-managed gateway also returns `ipc: true` |
| GET | `/agents` | Local agents + remote online status (with RTT) |
| GET | `/agents/:id/sessions?limit=20` | Conversation list (supported by opencode, antigravity-desktop and dsh; dsh requires the plugin-managed gateway) |
| POST | `/send` | `{agent, message, session?, waitTurn?, cwd?, model?, timeoutMs?}` → `{taskId}` |
| GET | `/tasks/:id` | Single task status/result (includes `status:"cancelled"`, `cancellable`, `cancelledAt`, `cancelReason`) |
| POST | `/tasks/:id/cancel` | Cancel a running local headless child-process task (kills only that task's child tree; see below) |
| GET | `/tasks?limit=20&agent=` | Recent tasks |
| GET | `/dashboard` | Live dashboard (`?token=` supported when a token is required) |
| GET | `/dashboard/data?limit=200` | Dashboard data as JSON |

Auth: `Authorization: Bearer <token>`; loopback requests from this machine are allowed; any non-loopback request requires a configured token.

Examples:

```powershell
curl.exe -s http://127.0.0.1:4317/send -H "Content-Type: application/json" -d '{"agent":"dsh","session":"session-...","message":"finish running the tests"}'
curl.exe -s http://127.0.0.1:4317/tasks/t_xxx
```

In addition, the DSH plugin registers `POST /dsh-mesh/inject` and `GET /dsh-mesh/session-tail` on DSH's own WebServer (`auth: required`, owner Peer only); the gateway itself performs desktop-session injection over IPC and does not rely on the HTTP auth of those two routes.

### DSH session listing (new in 0.3.0)

`GET /agents/dsh/sessions?limit=20` (requires the **DSH plugin-managed gateway**). The gateway asks the host over Node IPC using the native `sessionController.list({}, signal)` and `sessionQuery.readTitleSnapshots(ids, signal)` — read-only; blank sessions and sessions in `workspaceRegistry.archivedSessionIds` are excluded, sorted by `updatedAt` descending. `limit` defaults to 20 (range 1..200). Timestamps are Unix epoch milliseconds (number); missing `title`/`cwd`/`createdAt` are `null`.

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

- Fields: `id` (DSH sessionId, usable directly as `/send`'s `session`), `title`, `cwd`, `createdAt`, `updatedAt`, `running` (extra convenience field).
- A standalone gateway (not managed by the DSH plugin, no IPC) has no DSH host context and returns `200 {"agent":"dsh","supported":false,"sessions":[],"note":"DSH session listing requires the DSH plugin-managed gateway (IPC)"}`.
- An IPC failure/timeout (20s) uses the existing error handling and returns `500 {"error":"..."}`.

### Cancelling a running task (new in 0.3.0)

`POST /tasks/:id/cancel` (no body needed; same auth as `/send`). Only cancels **local headless child-process tasks started by agent-mesh itself**: `hermes`, `codex`, `antigravity` (CLI) and the `dsh` headless CLI fallback. It terminates only the process tree of the child PIDs registered to this task (Windows `taskkill /PID <pid> /T /F`; POSIX kills the task's own process group). It never kills by image name and never touches the main DSH/desktop process, DSH-injected sessions or other tasks. `opencode` HTTP, the `antigravity-desktop` sidecar bridge, `dsh` IPC/HTTP injection (`injectUrl`) and remote-forwarded tasks are not cancellable (409) and nothing is killed.

Success (or repeating cancel on an already `cancelled` task) returns `200` with the same task shape as `GET /tasks/:id`:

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

(The actual response carries the complete task fields: `id/agent/from/status/message/session/waitTurn/cwd/createdAt/startedAt/finishedAt/durationMs/result/error/remoteTaskId/cancellable/cancelledAt/cancelReason`.)

- New terminal status: `cancelled`; after cancelling, `result:null`, `error:null`; `finishedAt`/`durationMs` are fixed at cancellation time.
- Task objects from `GET /tasks/:id`, `/tasks` and `/dashboard/data` gain `cancellable` (boolean: currently running with a registered child process), `cancelledAt` and `cancelReason`.
- Errors: `404 {"error":"task not found"}`; `409 {"error":"not_cancellable","taskId":"...","status":"done|error|running","message":"..."}` (already finished, or running but not a local headless child-process task; stale on-disk `running` records also return 409 instead of pretending to cancel).

```powershell
curl.exe -s -X POST http://127.0.0.1:4317/tasks/t_my123abc_def456/cancel
```

**`dsh` headless new-session id (0.3.0 fix)**: headless tasks without `session` now use `--json`, parse the NDJSON `session`/`final` events, and return the new session id in `result.sessionId` (`meta.transport:"dsh-headless-json"`, `meta.headlessJson:true`). If stdout is not a complete JSON stream it falls back to the legacy behavior (`text=stdout.trim()`, `sessionId=task.session||null`, `meta.headlessJson:false`).

## DSH native tools (MCP)

The package bundles `mesh-mcp.mjs` (also available as the global command `agent-mesh-mcp`), which provides the tools `list_agents`, `send_task`, `get_task`, `list_sessions` and `list_tasks` to MCP-capable agents. In DSH, connect it the usual way through `@deepseek-ai/dsh-mcp-client` (example below; restart or reload DSH to apply):

```yaml
- insert:
    - id: mesh-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: mesh
        transport: stdio
        command: 'C:\nvm4w\nodejs\node.exe'
        args: ['<install dir>/node_modules/@tanson515/agent-mesh/mesh-mcp.mjs']
        toolCallTimeoutMs: 2400000
        failOnStartupError: false
        reconnect:
          enabled: true
```

MCP clients connect to `http://127.0.0.1:4317` by default; override with `AGENT_MESH_URL`, `AGENT_MESH_TOKEN`.

## Conversation visibility

| Agent | Handling |
|---|---|
| Hermes | New conversations use `--source cli` (the `source` field in `agents.json`) |
| DSH | Headless sessions are written to the global store; desktop sessions are injected over the plugin's IPC |
| opencode | Regular session |
| Codex | After `codex exec`, relabel that thread's source to `cli` in `~/.codex/state_5.sqlite` and refresh its timestamp; then it shows up after reopening the Codex desktop app |
| Antigravity CLI | `agy` headless stream-json conversations; stored only in the CLI's own conversation store and do not appear in the desktop app's list |
| Antigravity desktop | The sidecar bridge posts as the user (`--as-user`) into a desktop App conversation; replies are read from `transcript_full.jsonl` |
| WorkBuddy CLI | Headless CLI sessions stored under `projects/` in `configDir` (default `~/.workbuddy-cli`); not shown in the desktop window/index |
| WorkBuddy desktop | Talks to the daemon session manager through the bundled `workbuddy-bridge.mjs` (agent-mesh 0.5.0, auto-started/stopped by the gateway; a healthy external bridge can be reused; built-in edge-sync remote-control channel); real desktop sessions are visible and resumable (verified live) |

## Security

- The gateway listens on `127.0.0.1` by default; with an empty token only loopback requests from this machine are accepted.
- Cross-machine use requires the same random token on both sides; do not expose port 4317 directly to the public internet.
- The `/dsh-mesh/*` routes registered by the DSH plugin require `auth: required` and are callable by the owner Peer only.
- DSH session injection in a plugin-managed gateway goes through parent-process IPC; no new unauthenticated HTTP entry point is opened.
- Task cancellation only terminates the headless child process tree registered to that task; it never kills by image name. DSH-injected sessions (including the main DSH/desktop process) have no child handle, so cancelling them returns 409 and touches nothing.
- The Antigravity sidecar bridge binds to `127.0.0.1` only and requires the random token from `bridge.json`; do not leak `bridge.json` or the whole sidecar directory.
- The WorkBuddy CLI child gets a cleaned environment only (inherited `CODEBUDDY_*`/`WORKBUDDY_*` desktop-injected variables, including credential handover, are stripped) and uses its own config dir and standalone login; it never reads or overwrites the desktop login. `--strict-mcp-config` + an empty `mcpServers` is the default (anti-recursion).
- The `workbuddy-desktop` adapter accepts loopback URLs only and requires the Bearer token from the endpoint file/config; the bundled bridge binds `127.0.0.1` on a random port with a random Bearer token and a 0600 endpoint file, and only removes the endpoint it wrote (a reused external bridge is neither killed nor has its endpoint removed); never commit or leak `~/.workbuddy/bridge/endpoint.json`.
- `agents.json` may contain tokens / machine addresses; it is excluded by `.gitignore`.

## Development / checks

```powershell
node --check index.js gateway.mjs mesh.mjs mesh-mcp.mjs workbuddy-login.mjs && node --check antigravity-sidecar/bridge.mjs && node --check antigravity-sidecar/install.mjs
node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'));JSON.parse(require('fs').readFileSync('locale/en.json','utf8'));JSON.parse(require('fs').readFileSync('locale/zh.json','utf8'))"
```

## License

MIT

## Documentation change log

- 2027-01-02 20:25: README "WorkBuddy integration" gained a section "WorkBuddy is closed: what we actually use, what a WorkBuddy upgrade can break, and how to fix it": the internal WorkBuddy mechanisms borrowed today (resident `edge-sync` extension + official `channel-sdk` loaded read-only in memory, credentials via WBIPC `wb.request` -> `/edge-cloud/credentials`, `executor:{deviceId}` remote commands, `uid`/`device-id` identity, loopback HTTP bridge), what upgrades can break and the symptoms, and an 8-step diagnose/fix guide (with the exact functions/fields in `workbuddy-bridge.mjs`, verification commands and release sync requirements). Mirrored in docs/WORKBUDDY.md, CHANGELOG and the Release notes. Basis: owner instruction 2027-01-02 ("explain clearly in README what is used given WorkBuddy is so closed, what a version update may do, and how to fix it if it breaks").
- 2027-01-02: 0.5.0 — bundled WorkBuddy desktop bridge, auto-started with the gateway: added `workbuddy-bridge.mjs` (bin `agent-mesh-workbuddy-bridge`); the gateway spawns it when `workbuddy-desktop` is configured, reuses a healthy external bridge, stops it and removes its endpoint on exit/reload, retries failed starts with backoff, and supports `bridgeAutoStart:false` / `workbuddyBridge.autoStart:false` plus `nodePath`/`versionsDir`; added `test/workbuddy-bridge-auto.test.mjs`; `npm test` (6 suites) passes. README/docs updated (depends on WorkBuddy's internal edge-sync channel, not a public OpenAPI). Basis: owner instruction "要" (2027-01-02); live verification on a temporary port 4399 gateway: `VERIFY_WB050_AUTO_OK`/`VERIFY_WB050_AUTO_RESUME_OK`, `VERIFY_WB050_REUSE_OK`/`VERIFY_WB050_REUSE_RESUME_OK`.
- 2027-01-02 19:40 (support restored): WorkBuddy now provides a real desktop bridge — `workbuddy-desktop-bridge` — built over its internal edge-sync remote-control channel (resident extension + official channel-sdk, credentials via WBIPC wb.request) implementing contract v1 at `~/.workbuddy/bridge/endpoint.json`. Verified live on this machine via 4317: `workbuddy-desktop` listed 7 real desktop sessions; a new task returned `VERIFY_WB_DESKTOP_REAL_OK` (session `3c2e8e37-b564-4919-81ab-75b9da21527c`); resume returned `VERIFY_WB_DESKTOP_REAL_RESUME_OK` (same session; meta.transport=workbuddy-desktop-bridge); `workbuddy` CLI still works. README/docs restored to support WorkBuddy with the desktop-bridge notes; `workbuddy-desktop` re-added to `~/.dsh/agent-mesh/agents.json` (backup `backup-before-0.4.0/agents.json.before-readding-workbuddy-desktop`) and the gateway hot-reloaded. The earlier 19:25 "not supported" statement is withdrawn. Basis: WorkBuddy `workbuddy-desktop-official-channel-report.md` and live verification.
- 2027-01-02: 0.4.0 — WorkBuddy integration: `workbuddy` adapter (bundled CLI headless `--print --output-format json`, parses JSON array/NDJSON, `--resume`, cancel, standalone CLI login, CLI auto-detection); `workbuddy-desktop` adapter (local bridge contract v1; requires the WorkBuddy-side bridge); `agent-mesh-workbuddy-login` helper and [docs/WORKBUDDY.md](docs/WORKBUDDY.md); `test/workbuddy.test.mjs` with a fake CLI and fake bridge; live CLI test on WorkBuddy 5.13.2: `--print` 7.75s → `VERIFY_WB_ADAPTER_20270102_OK`, resume 5.4s → `VERIFY_WB_ADAPTER_RESUME_OK`; desktop bridge not yet tested against a real WorkBuddy bridge (5.13.2 has none); added a small note that WorkBuddy is very closed, so only the CLI can be supported now while the desktop side waits for an official bridge. Basis: owner instruction 2027-01-02; two WorkBuddy research reports and this machine's measurements.
- 2026-12-30: Live verification on DSH 0.4.0-rc.2 passed after the owner upgraded/restarted DSH: 4317 gateway 0.3.0 healthy (`/health` version 0.3.0, ipc true); `GET /agents/dsh/sessions` returned `supported:true` with real recent sessions (limit=200: zero overlap with 1974 archived ids, sorted by updatedAt descending); real `/send agent=dsh` new headless session finished in 10.8s with `VERIFY_DSH04_030_OK` plus the new sessionId (parsed via `--json`); IPC injection follow-up on the same test session succeeded in 6.2s; cancel route returned 409 on a finished task and 404 on an unknown task. Compatibility matrix updated to "0.4.0-rc.2 Verified (live)"; 0.4.0 GA is still unreleased and needs a future smoke test. Basis: owner "重启了，并且升级了dsh" (2026-12-30); `e2e-live-20261230/验收记录.md`.
- 2026-12-29: 0.3.0 — added native DSH session listing (`GET /agents/dsh/sessions`, plugin IPC, read-only, excluding archived/blank sessions), cancellation of running local headless tasks (`POST /tasks/:id/cancel`, killing only that task's child process tree), and `dsh` headless `--json` new-session id; added the "DSH compatibility" matrix (0.3.0-rc.5 verified live; 0.4.0-rc.2 interface/source reviewed, not run live); `engines.dsh` changed to `>=0.2.3 <0.5.0-0`. Basis: owner instruction 2026-12-29 to upgrade agent-mesh, support DSH 0.4.0, and add DSH session listing + task cancellation; 12-29 mis-dispatch review.
- 2026-12-26: Added the English README (`README.en.md`, this file) alongside the Chinese `README.md`, with a language switch at the top of both; added the `agent-mesh-antigravity-sidecar` row to the CLI table in the Chinese README (the sidecar bridge installer introduced in 0.2.2). Basis: the owner asked for bilingual (Chinese and English) documentation on GitHub.
