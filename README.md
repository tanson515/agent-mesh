# agent-mesh

跨机器、跨 agent 的统一任务总线。任意 agent 或脚本用一条 HTTP 协议，指挥本机（或另一台机器）上的
DSH / opencode / Hermes / Codex 干活并取回结果。

- **零依赖**：只要 Node 18+，没有 npm install
- **异步任务**：`POST /send` 立刻返回 `taskId`，`GET /tasks/:id` 查状态与结果
- **统一看板**：浏览器打开 `http://127.0.0.1:4317/dashboard`
- **可跨机**：`机器名/agent` 转发到对端 gateway，结果轮询取回

```
调用方（任意 agent / curl / CLI）
        │  POST /send {agent:"d70/opencode", message:"..."}
        ▼
┌─────────────────────────┐
│ gateway（每台机器一个）  │  注册表：agent 名 → 本机适配器 或 远端 gateway
│  :4317                  │
└───────────┬─────────────┘
            │  本机：直接调用             远端：转发到对方 /send，再轮询 /tasks/:id
            ▼
   DSH / opencode / Hermes / Codex
```

## 安装

```bash
npm i -g @tanson515/agent-mesh   # 提供 agent-mesh / agent-mesh-gateway 两个命令
```

也可以直接克隆运行，不需要 npm。

## 快速开始

```bash
cp agents.example.json agents.json
# 按本机情况改 agents.json 里的 command / cwd / 端口
node gateway.mjs            # 默认 127.0.0.1:4317
```

另开终端：

```bash
node mesh.mjs agents                     # 看本机所有 agent
node mesh.mjs send opencode "看一下项目状态"
node mesh.mjs sessions opencode          # 列会话（目前 opencode 支持）
node mesh.mjs tasks --limit 10
```

## 目录

| 文件 | 作用 |
|---|---|
| `gateway.mjs` | HTTP 网关、任务调度、各 agent 适配器、看板数据接口 |
| `mesh.mjs` | 命令行客户端 |
| `mesh-mcp.mjs` | MCP stdio server（给支持 MCP 的 agent 用原生工具） |
| `dashboard.html` | 单文件看板（无前端框架） |
| `start-mesh.ps1` | Windows 后台启动脚本 |
| `agents.example.json` | 配置模板 |

## 配置 agents.json

```json
{
  "machine": "my-laptop",
  "host": "127.0.0.1",
  "port": 4317,
  "token": "",
  "agents": {
    "opencode": { "type": "opencode", "host": "127.0.0.1", "port": 4096, "cwd": "/path/to/workspace" },
    "hermes":   { "type": "hermes", "command": "hermes", "cwd": "/path/to/workspace", "source": "cli" },
    "codex":    { "type": "codex", "command": "codex", "cwd": "/path/to/workspace" },
    "dsh":      { "type": "dsh", "exe": "DeepSeek Harness", "cliPath": "...", "cwd": "/path/to/workspace",
                  "injectUrl": "http://127.0.0.1:3560/dsh-mesh/inject" }
  },
  "remotes": {}
}
```

`token` 为空时只允许本机回环访问；跨机请设置同一个 token 并监听非回环地址。

> 这是**模板**：`cwd` / `command` / `cliPath` 都是占位符。网关能正常启动、只读接口可用，
> 但真正派活前必须改成你机器上的真实路径；`remotes` 保持为空，加了不存在的远端会让 `/agents` 每次多等几秒。

## HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `ok`、机器名、在册 agent |
| GET | `/agents` | agent 列表与远端在线状态 |
| POST | `/send` | `{agent, message, from?, session?, cwd?, model?, timeoutMs?, waitTurn?}` → `{taskId}` |
| GET | `/tasks/:id` | 任务状态与结果 |
| GET | `/tasks?limit=&agent=` | 最近任务 |
| GET | `/agents/:id/sessions` | 列会话（opencode） |
| GET | `/dashboard` | 网页看板 |
| GET | `/dashboard/data?limit=` | 看板数据 JSON |

任务状态：`queued` → `running` → `done` / `error`。

## 适配器

| 类型 | 调用方式 | 续接已有会话 |
|---|---|---|
| `opencode` | HTTP `/api/session` + `/session/:id/message` | `session` 字段 |
| `hermes` | `hermes chat --query-file … --oneshot -Q [--source cli]` | `--resume` |
| `codex` | `codex exec`，结束后把会话来源标成 `cli` 以便桌面版可见 | `codex exec resume` |
| `dsh` | `dsh headless`；续接桌面会话时走 `injectUrl` 投递口 | `--session-id` / 投递 |

> DSH 的桌面会话跑在 `cordis` agent preset 下，`dsh headless --session-id` 无法续接；
> 配套插件 [dsh-mesh-inject](../dsh-mesh-inject) 提供 `POST /dsh-mesh/inject` 解决。

## 安全

- 默认只监听 `127.0.0.1`，token 为空时拒绝非回环请求
- 看板支持 `?token=` 访问
- 任务记录落在 `data/tasks/`，不上传任何地方

## License

MIT

## Windows 本地部署与运维

本仓库包含本机（Windows）常驻运行用的运维脚本：

- `start-gateway.vbs` + `run-gateway.cmd`：以窗口样式 0 隐藏启动 gateway，输出写入 `data/out.log`（不弹窗、不挂前台）
- `sync-inject-url.ps1`：DSH 桌面版每次重启 Web 端口随机变化，本脚本把新端口同步到 `agents.json` 的 `agents.dsh.injectUrl`；gateway 每次投递前会重读该文件，因此**不需要重启 gateway**
- `check-sync-inject.vbs` / `start-sync-inject.vbs`：Windows 计划任务入口（登录时 / 每 5 分钟检查一次）
- `PROMPT-mesh-onboard.template.md`：给新机器 / 新 agent 的接入提示词模板，复制后填入自己的 token 与地址

> 敏感文件（`agents.json`、`PROMPT-mesh-onboard.md` 等含真实 token / 机器地址的文件）已在 `.gitignore` 中，不会入库。

