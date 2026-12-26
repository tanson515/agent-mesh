# agent-mesh

[简体中文](README.md) | English

**A cross-agent, cross-machine task bus**: any agent or script can use one simple HTTP API to hand a task to DSH, opencode, Hermes, Codex, Antigravity or other agents on this machine or another one, retrieve the result, and watch every call on a live dashboard.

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
   DSH / opencode / Hermes / Codex / Antigravity (CLI + desktop)
```

- **Cross-machine**: run one gateway per machine; `machine/agent` is forwarded to that machine and the result is brought back.
- **Cross-agent**: built-in adapters for DSH, opencode, Hermes, Codex and Antigravity (`antigravity` for the CLI; `antigravity-desktop` for the desktop app); adding an agent only takes a new entry in `agents.json`.
- **Asynchronous tasks with persisted results**: `POST /send` returns a `taskId`; results are stored in `data/tasks/` and recent tasks remain available after a gateway restart.
- **Live dashboard**: `http://127.0.0.1:4317/dashboard`
- **Zero dependencies**: only Node 18+ is required; no third-party npm packages.
- **All-in-one DSH plugin**: installing `@tanson515/agent-mesh` ships the gateway, DSH session-injection routes, dashboard, CLI and MCP bridge; DSH starts the gateway automatically when the plugin loads.

## Installation

### Option A: install as a DSH plugin (recommended)

Search for **agent-mesh** in the DSH plugin market (entry `tanson515/agent-mesh`), or run:

```powershell
dsh plugin add @tanson515/agent-mesh
```

Requires DSH `>= 0.2.3`. After installing and loading it (restart DSH if needed):

- The plugin starts the bundled agent-mesh gateway automatically (default `127.0.0.1:4317`)
- It installs the DSH session-injection and read-only session-tail routes (`POST /dsh-mesh/inject`, `GET /dsh-mesh/session-tail`)
- The gateway calls `sessionController.prompt` over in-process DSH IPC, so it can continue desktop sessions (a headless CLI cannot resume them)
- Default config is `$DSH_HOME/agent-mesh/agents.json` (usually `~/.dsh/agent-mesh/agents.json`), generated on first run; task records live in `$DSH_HOME/agent-mesh/data/`, logs in `$DSH_HOME/agent-mesh/logs/gateway.log`
- If an external gateway is already listening on the configured port, the plugin does not start another one and logs a hint: stop the external gateway and reload the plugin to use DSH IPC injection
- Disabling or uninstalling the plugin stops the gateway it started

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

## HTTP API

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Liveness, machine name, version, agent/remote list; a plugin-managed gateway also returns `ipc: true` |
| GET | `/agents` | Local agents + remote online status (with RTT) |
| GET | `/agents/:id/sessions?limit=20` | Conversation list (supported by opencode and antigravity-desktop) |
| POST | `/send` | `{agent, message, session?, waitTurn?, cwd?, model?, timeoutMs?}` → `{taskId}` |
| GET | `/tasks/:id` | Single task status/result |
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

## Security

- The gateway listens on `127.0.0.1` by default; with an empty token only loopback requests from this machine are accepted.
- Cross-machine use requires the same random token on both sides; do not expose port 4317 directly to the public internet.
- The `/dsh-mesh/*` routes registered by the DSH plugin require `auth: required` and are callable by the owner Peer only.
- DSH session injection in a plugin-managed gateway goes through parent-process IPC; no new unauthenticated HTTP entry point is opened.
- The Antigravity sidecar bridge binds to `127.0.0.1` only and requires the random token from `bridge.json`; do not leak `bridge.json` or the whole sidecar directory.
- `agents.json` may contain tokens / machine addresses; it is excluded by `.gitignore`.

## Development / checks

```powershell
node --check index.js gateway.mjs mesh.mjs mesh-mcp.mjs && node --check antigravity-sidecar/bridge.mjs && node --check antigravity-sidecar/install.mjs
node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'));JSON.parse(require('fs').readFileSync('locale/en.json','utf8'));JSON.parse(require('fs').readFileSync('locale/zh.json','utf8'))"
```

## License

MIT

## Documentation change log

- 2026-12-26: Added the English README (`README.en.md`, this file) alongside the Chinese `README.md`, with a language switch at the top of both; added the `agent-mesh-antigravity-sidecar` row to the CLI table in the Chinese README (the sidecar bridge installer introduced in 0.2.2). Basis: the owner asked for bilingual (Chinese and English) documentation on GitHub.
