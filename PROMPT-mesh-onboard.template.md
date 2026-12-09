# agent-mesh 接入提示词（通用，跨机适用）

> 把下面整段发给要接入的 agent（Hermes / opencode / codex / 其他）。
> 把 `<...>` 换成你机器上的实际值；**本机 `dafayu2` 的值已经填好**，笔记本上按占位符填。

---

你叫 **<你的名字>**，运行在 **<dafayu2 / 老板笔记本>**。你的任务：接入/打通 agent-mesh，让本机与其他机器上的 agent 能互相派活、取结果，并完成自测。

## 一、事实（已确认，不用再调研）

- agent-mesh 是跨 agent 任务总线：一条 HTTP 协议，异步任务，零依赖（Node 18+），代码目录 `D:\agent-mesh`。
- **本机 dafayu2** 的 gateway：`http://127.0.0.1:4317`（监听 `0.0.0.0`），token：
  `<gateway-token>`
- 看板：`http://127.0.0.1:4317/dashboard?token=<gateway-token>`
- 本机已接入并**实测互通**：`dsh`、`hermes`、`opencode`（dsh 走 DSH 桌面版 inject，hermes 走 CLI，opencode 走桌面版 v2 后台服务）。
- 本机跨机地址：局域网 `http://<lan-ip>:4317`，Tailscale `http://<tailscale-ip>:4317`。
- gateway **启动时读取** `agents.json`，改完必须重启 gateway 才生效。
- 鉴权：所有请求带 `Authorization: Bearer <token>`；中文/特殊字符请求体用 UTF-8。

## 二、任务 A：在笔记本上接入（如果本次会话就在 dafayu2，可跳过 A 直接做 C）

### A1 安装
三条路任选（能跑起来就行）：
1. 从 dafayu2 拷贝整个 `D:\agent-mesh` 目录到笔记本（推荐：网关零依赖，`node gateway.mjs` 即可；**拷贝的是已改好的 v2 适配器**）。
2. `git clone https://github.com/tanson515/agent-mesh`（若网络可达）。
3. `npm i -g @tanson515/agent-mesh`（若 registry 可用）。

### A2 配置 `agents.json`
```json
{
  "machine": "<笔记本机器名>",
  "host": "0.0.0.0",
  "port": 4317,
  "token": "<gateway-token>",
  "agents": {
    "<本机 agent 名>": { "type": "hermes", "command": "<hermes 可执行文件绝对路径>", "cwd": "<工作区>", "source": "cli" }
  },
  "remotes": {}
}
```
- **Hermes**：`type: "hermes"`，`command` 用绝对路径（如 `C:\Users\<用户>\AppData\Local\Hermes\bin\hermes.exe`），`source: "cli"`。
- **opencode 桌面版 2.4.x**：`{"type":"opencode","host":"127.0.0.1","port":<opencode service status 显示的端口>,"passwordFile":"<~/.config/opencode/service.json 的路径>","cwd":"<工作区>"}`。
  - opencode v2 后台服务需要 Basic 认证：用户名固定 `opencode`，密码是 service.json 的 `password` 字段。
  - v2 端点：创建 `POST /api/session`；发消息 `POST /api/session/{id}/prompt {text}`；取消息 `GET /api/session/{id}/message`（assistant 文本在 `content[].text`）。
  - `D:\agent-mesh\gateway.mjs` 已实现「v2 优先 + v1 回退 + Basic 认证」，直接拷这个文件最省事；不要手写 v1 的 `prompt_async`（v2 上会 404）。

### A3 防火墙放行（管理员）
```powershell
netsh advfirewall firewall add rule name="agent-mesh 4317" dir=in action=allow protocol=TCP localport=4317
```

### A4 启动并自检
```powershell
node gateway.mjs   # 后台跑
curl.exe http://127.0.0.1:4317/health
```
`/health` 返回 `ok:true` 且 `agents` 列出你的条目才算成。

### A5 两边 `remotes` 互登记（token 一致），然后重启两边 gateway
dafayu2 的 `agents.json`：
```json
"remotes": { "bijiben": { "url": "http://<笔记本局域网IP>:4317", "token": "<gateway-token>" } }
```
笔记本的 `agents.json`：
```json
"remotes": { "dafayu2": { "url": "http://<lan-ip>:4317", "token": "<gateway-token>" } }
```
> 同网段用 `192.168.1.x`；不在同一网用 Tailscale IP（dafayu2 = `<tailscale-ip>`）。
> 两边 token 必须相同；`remotes` 里的名称就是你调用时的前缀（`bijiben/opencode`、`dafayu2/dsh`）。

### A6 跨机自测（必须）
在 dafayu2：
```powershell
$h = @{ Authorization = 'Bearer <gateway-token>' }
$body = @{ agent = 'bijiben/<笔记本agent名>'; from = 'dafayu2'; message = 'Reply with exactly: CROSS_OK' } | ConvertTo-Json
$t = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4317/send -Headers $h -ContentType 'application/json' -Body $body
Invoke-RestMethod "http://127.0.0.1:4317/tasks/$($t.taskId)" -Headers $h
```
反向在笔记本：`agent = "dafayu2/dsh"`，同样轮询 `/tasks/<id>`，`status=done` 且 `result.text` 含 `CROSS_OK`。

## 三、任务 B：在 dafayu2 上（本机已接入，核对用）

```powershell
$h = @{ Authorization = 'Bearer <gateway-token>' }
Invoke-RestMethod http://127.0.0.1:4317/agents -Headers $h
# 派活（示例：让 hermes 干活）
$body = @{ agent = 'hermes'; from = '<你的名字>'; message = '只回复：OK' } | ConvertTo-Json
$t = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4317/send -Headers $h -ContentType 'application/json' -Body $body
Invoke-RestMethod "http://127.0.0.1:4317/tasks/$($t.taskId)" -Headers $h
```

## 四、约束

- 改 `agents.json` 前先备份（`agents.json.bak-<时间戳>`）；只改这个文件和必要的启动脚本，不要动别人 agent 的目录/配置。
- 不要在日志、聊天、提交里打印 token。
- 重启 gateway 前先 `GET /tasks?limit=5` 确认没有 `queued`/`running` 任务；同一时刻只允许一个 agent 重启 gateway。
- 如果环境既不能发 HTTP、也没有 shell、也不支持 MCP，直接说「无法接入」，不要编造命令或假报成功。

## 五、回报格式（给老板）

1. 接入方式（HTTP/CLI/MCP）、所在机器与 agent 名；
2. `GET /health` 与 `GET /agents` 的实际输出；
3. 跨机自测的 `taskId` 与 `result.text`（含 `CROSS_OK` 证据）；
4. 遇到的问题与处理。
