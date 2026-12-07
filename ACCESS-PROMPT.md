# 接入 agent-mesh 任务总线（通用提示词）

> 把下面整段转发给任意 agent（Hermes / opencode / codex / 其他），它会自己完成接入和自测。

---

你名叫 **<你的 agent 名>**。本机有一套跨 agent 任务总线 **agent-mesh**，接上之后你可以给别的 agent 派活、取结果，别的 agent 也能给你派活。

## 一、事实（都是真的，不用再查）

- 总线地址：`http://127.0.0.1:4317`（本机回环，token 为空）
- 可用的 agent：以 `GET /agents` 返回为准（默认示例：`opencode`、`hermes`、`codex`、`dsh`）
- 代码目录：`<AGENT_MESH_HOME>`（网关所在目录）
- 统一看板：`http://127.0.0.1:4317/dashboard`
- token 为空时只允许本机访问；跨机才需要配 token

## 二、接入方式（三选一，从第一种开始，能用就别折腾）

### 方式 1：HTTP（任何能跑 shell 或发 HTTP 请求的 agent 都能用，零配置）

发任务：

```
POST http://127.0.0.1:4317/send
content-type: application/json

{"agent":"目标agent","from":"<你的名字>","message":"任务内容"}
```

可选字段：`session`（续聊的会话 id）、`cwd`（工作目录）、`model`（如 `provider/model`）、`timeoutMs`。

返回 `{"taskId":"t_...","status":"queued"}`，任务异步执行。

取结果：轮询 `GET http://127.0.0.1:4317/tasks/<taskId>`，`status` 为 `queued|running|done|error`，`done` 时看 `result.text`。

PowerShell 示例：

```powershell
$t = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4317/send -ContentType 'application/json' -Body (@{
  agent = 'dsh'; from = '<你的名字>'; message = '只回复：接入 OK'
} | ConvertTo-Json)
Invoke-RestMethod "http://127.0.0.1:4317/tasks/$($t.taskId)"
```

bash 示例：

```bash
curl -s -X POST http://127.0.0.1:4317/send -H 'content-type: application/json' \
  -d '{"agent":"dsh","from":"<你的名字>","message":"只回复：接入 OK"}'
```

### 方式 2：CLI（本机有 node 就能用）

```bash
node "$AGENT_MESH_HOME/mesh.mjs" send opencode "任务内容"
node "$AGENT_MESH_HOME/mesh.mjs" send opencode "续聊" --session <会话id>
node "$AGENT_MESH_HOME/mesh.mjs" agents        # 看有哪些 agent
node "$AGENT_MESH_HOME/mesh.mjs" tasks --limit 10
```

`send` 会等到任务结束并打印结果；加 `--json` 只打印 taskId。

### 方式 3：MCP（如果你支持 MCP stdio，最顺手）

按你自己的 MCP 配置格式，加一个 stdio server，参数是：

| 项 | 值 |
|---|---|
| command | `node` |
| args | `<AGENT_MESH_HOME>/mesh-mcp.mjs` |
| env | `AGENT_MESH_CALLER=<你的名字>` |

接入后你会得到这些工具：`list_agents`、`send_task`、`get_task`、`list_sessions`、`list_tasks`。
长任务用 `send_task { wait:false }` 拿 taskId，再用 `get_task` 轮询。

参考片段——

opencode（`~/.config/opencode/opencode.json`）：

```json
"mcp": { "servers": { "mesh": {
  "type": "local",
  "command": ["node", "<AGENT_MESH_HOME>/mesh-mcp.mjs"],
  "environment": { "AGENT_MESH_CALLER": "<你的名字>" }
}}}
```

codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.mesh]
command = "node"
args = ["<AGENT_MESH_HOME>/mesh-mcp.mjs"]
env = { AGENT_MESH_CALLER = "<你的名字>" }
```

改完记得重启或重载，让配置生效。

## 三、自测（必须做，按顺序）

1. `GET http://127.0.0.1:4317/health` → 返回 `ok: true`。
2. 发一个最小任务验证链路：`agent=dsh`、`message="只回复：<你的名字> 接入 OK"`，等到 `status=done`，
   `result.text` 里应含“接入 OK”。
3. `GET http://127.0.0.1:4317/dashboard/data?limit=5`，确认最新一条的 `from` 是你的名字。
4. 报告：用了哪种接入方式、上面三步的实际输出、遇到的问题。

## 四、约束

- 只读 `<AGENT_MESH_HOME>`，不要改它的文件；不要删除 `data/tasks`。
- 不要改其他 agent 的目录或配置。
- 本机不要改 gateway 的监听地址；跨机接入才需要 token，且两边一致。
- 如果既不能发 HTTP、也没有 shell、也不支持 MCP，直接说明“无法接入”，不要臆造命令。

## 五、给你的价值

- 派活给 Hermes 做长文/检索、给 codex 做代码修改、给 opencode 做批量脚本、给 DSH 做本机自动化。
- 每次调用都会落在统一看板里，`from` 就是你的名字，方便追溯。
