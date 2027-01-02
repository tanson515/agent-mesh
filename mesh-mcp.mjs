#!/usr/bin/env node
/**
 * agent-mesh MCP server（stdio，JSON-RPC 2.0，零依赖）
 *
 * 给 DSH 提供原生工具：list_agents / send_task / get_task / list_sessions / list_tasks
 * 底层调用本地 agent-mesh gateway（默认 http://127.0.0.1:4317）。
 *
 * 环境变量：AGENT_MESH_URL、AGENT_MESH_TOKEN
 * 注意：stdout 只能输出 JSON-RPC；日志一律走 stderr。
 */
import process from 'node:process';
import { readFileSync } from 'node:fs';

const BASE = (process.env.AGENT_MESH_URL || 'http://127.0.0.1:4317').replace(/\/+$/, '');
const TOKEN = process.env.AGENT_MESH_TOKEN || '';
const log = (...a) => process.stderr.write(new Date().toISOString() + ' [mesh-mcp] ' + a.join(' ') + '\n');
let MESH_VERSION = '0.0.0';
try {
  MESH_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || MESH_VERSION;
} catch {
  /* keep fallback */
}

const TOOLS = [
  {
    name: 'list_agents',
    description:
      '列出 agent-mesh 里可用的 agent：本机 DSH/opencode/Hermes/Codex/Antigravity（CLI：antigravity，桌面版：antigravity-desktop）/WorkBuddy（CLI：workbuddy，桌面桥：workbuddy-desktop），以及已配置的远端机器（online/offline）。返回 machine、agents、remotes。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'send_task',
    description:
      '向某个 agent 发送任务并取回结果。agent 写法：本机直接写名字（opencode/dsh/hermes/codex/antigravity/antigravity-desktop/workbuddy/workbuddy-desktop），跨机写 "机器名/agent"（如 d70/opencode）。默认等到任务结束再返回最终文本；长任务可先 wait=false 拿 taskId，再用 get_task 查询。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: '目标 agent，如 opencode、dsh、hermes、codex、antigravity（CLI）、antigravity-desktop（桌面 App）、workbuddy（WorkBuddy CLI）、workbuddy-desktop（WorkBuddy 桌面桥，需 WorkBuddy 侧提供本地桥）、d70/opencode' },
        message: { type: 'string', description: '任务内容' },
        session: { type: 'string', description: '可选：续聊的会话 id' },
        waitTurn: {
          type: 'boolean',
          description:
            '可选：目标 agent 的 DSH 会话投递后是否等这一轮跑完并返回回复（默认 true）。仅对 DSH 会话续接生效。',
        },
        cwd: { type: 'string', description: '可选：工作目录（目标机器上的绝对路径）' },
        model: { type: 'string', description: '可选：模型，如 opencode-go/deepseek-v4.1-flash' },
        wait: { type: 'boolean', description: '是否等待任务完成，默认 true' },
        timeoutMs: { type: 'number', description: '可选：超时毫秒数，默认 30 分钟' },
      },
      required: ['agent', 'message'],
    },
  },
  {
    name: 'get_task',
    description: '按 taskId 查询任务状态与结果（供 send_task wait=false 后轮询）。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
  },
  {
    name: 'list_sessions',
    description: '列出某个 agent 的最近会话（opencode、antigravity-desktop、workbuddy-desktop 支持），用于拿 session id 续聊。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string' },
        limit: { type: 'number', description: '默认 20' },
      },
      required: ['agent'],
    },
  },
  {
    name: 'list_tasks',
    description: '列出最近任务（可按 agent 过滤）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '默认 10' },
        agent: { type: 'string' },
      },
    },
  },
];

async function api(path, { method = 'GET', body } = {}) {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!r.ok) throw new Error(`gateway HTTP ${r.status}: ${text.slice(0, 500)}`);
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitTask(taskId, timeoutMs = 30 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    const t = await api('/tasks/' + encodeURIComponent(taskId));
    last = t;
    if (t.status === 'done') return t;
    if (t.status === 'error' || t.status === 'cancelled') return t;
    if (Date.now() > deadline) return { ...t, status: 'timeout', error: 'client wait timeout' };
    await sleep(2000);
  }
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'list_agents':
      return await api('/agents');
    case 'send_task': {
      if (!args.agent || !args.message) throw new Error('agent 和 message 必填');
      const d = await api('/send', {
        method: 'POST',
        body: {
          agent: args.agent,
          from: process.env.AGENT_MESH_CALLER || 'dsh',
          message: args.message,
          session: args.session || undefined,
          waitTurn: typeof args.waitTurn === 'boolean' ? args.waitTurn : undefined,
          cwd: args.cwd || undefined,
          model: args.model || undefined,
          timeoutMs: args.timeoutMs || undefined,
        },
      });
      if (args.wait === false) return { taskId: d.taskId, status: 'queued', note: '用 get_task 查询结果' };
      return await waitTask(d.taskId, args.timeoutMs || 30 * 60 * 1000);
    }
    case 'get_task':
      return await api('/tasks/' + encodeURIComponent(args.taskId));
    case 'list_sessions':
      return await api(`/agents/${encodeURIComponent(args.agent)}/sessions?limit=${args.limit || 20}`);
    case 'list_tasks': {
      const q = `/tasks?limit=${args.limit || 10}${args.agent ? '&agent=' + encodeURIComponent(args.agent) : ''}`;
      return await api(q);
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(msg) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-mesh', version: MESH_VERSION },
    });
  }
  if (method === 'notifications/initialized') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    try {
      const result = await callTool(params?.name, params?.arguments || {});
      return reply(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: false,
      });
    } catch (e) {
      log('tool error', params?.name, String(e?.message || e));
      return reply(id, {
        content: [{ type: 'text', text: String(e?.message || e) }],
        isError: true,
      });
    }
  }
  if (id !== undefined) return replyError(id, -32601, `method not found: ${method}`);
}

let buf = '';
let pending = 0;
let ended = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log('bad json line', line.slice(0, 200));
      continue;
    }
    pending++;
    handle(msg)
      .catch((e) => {
        log('handle error', String(e?.message || e));
        if (msg?.id !== undefined) replyError(msg.id, -32603, String(e?.message || e));
      })
      .finally(() => {
        pending--;
        if (ended && pending === 0) process.exit(0);
      });
  }
});
process.stdin.on('end', () => {
  ended = true;
  if (pending === 0) process.exit(0);
});
log(`started, gateway=${BASE}`);
