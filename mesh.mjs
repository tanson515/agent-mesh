#!/usr/bin/env node
/**
 * agent-mesh CLI —— 调 gateway 的薄客户端。
 *
 * 用法：
 *   node mesh.mjs agents
 *   node mesh.mjs sessions opencode [--limit 20]
 *   node mesh.mjs send opencode "帮我看下项目状态"
 *   node mesh.mjs send antigravity "让 CLI 查一下项目状态"
 *   node mesh.mjs send antigravity-desktop "接着桌面会话继续做"
 *   node mesh.mjs send workbuddy "用 WorkBuddy CLI 跑个任务"
 *   node mesh.mjs send workbuddy-desktop "发到 WorkBuddy 桌面会话"
 *   node mesh.mjs send d70/opencode "在 D70 上跑一下测试" --session ses_xxx
 *   node mesh.mjs wait t_xxx            # 等任务结束并打印结果
 *   node mesh.mjs tasks [--limit 20] [--agent opencode]
 *
 * 环境变量：AGENT_MESH_URL（默认 http://127.0.0.1:4317）、AGENT_MESH_TOKEN
 */
import process from 'node:process';

const BASE = (process.env.AGENT_MESH_URL || 'http://127.0.0.1:4317').replace(/\/+$/, '');
const TOKEN = process.env.AGENT_MESH_TOKEN || '';

const [cmd, ...rest] = process.argv.slice(2);

function flag(name, fallback) {
  const i = rest.indexOf(name);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : fallback;
}
function hasFlag(name) {
  return rest.includes(name);
}
function positional() {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) {
      i++;
      continue;
    }
    out.push(rest[i]);
  }
  return out;
}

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
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${text}`);
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitTask(id) {
  for (;;) {
    const t = await api('/tasks/' + encodeURIComponent(id));
    if (t.status === 'done') {
      console.log(t.result?.text ?? '(empty)');
      if (t.result?.sessionId) console.log('\n--- session: ' + t.result.sessionId);
      return;
    }
    if (t.status === 'error' || t.status === 'cancelled') {
      console.error(`[${t.status}] ${t.error || ''}`);
      process.exitCode = 1;
      return;
    }
    await sleep(2000);
  }
}

try {
  switch (cmd) {
    case 'health': {
      console.log(JSON.stringify(await api('/health'), null, 2));
      break;
    }
    case 'agents': {
      const d = await api('/agents');
      console.log(`machine: ${d.machine}`);
      for (const a of d.agents) console.log(`  ${a.id.padEnd(20)} ${String(a.type || '').padEnd(20)} ${a.cwd || ''}`);
      for (const r of d.remotes) console.log(`  ${r.id + '/…'.padEnd(11)} remote    ${r.online ? 'online ' + r.rttMs + 'ms' : 'OFFLINE ' + (r.error || '')}`);
      break;
    }
    case 'sessions': {
      const agent = positional()[0];
      const limit = flag('--limit', '20');
      const d = await api(`/agents/${encodeURIComponent(agent)}/sessions?limit=${limit}`);
      if (!d.supported) {
        console.log(`(${agent}: ${d.note || 'session listing not supported'})`);
        break;
      }
      for (const s of d.sessions) {
        const when = s.updated ? new Date(s.updated).toLocaleString('zh-CN') : '';
        console.log(`${s.id}  ${when}  ${s.title || ''}`);
      }
      if (!d.sessions.length) console.log('(no sessions)');
      break;
    }
    case 'send': {
      const [agent, ...words] = positional();
      const message = (words.join(' ') || flag('--message', '')).trim();
      if (!agent || !message) {
        console.error('用法: node mesh.mjs send <agent> "<message>" [--session id] [--cwd path] [--model provider/model]');
        process.exit(2);
      }
      const body = {
        agent,
        from: process.env.AGENT_MESH_CALLER || 'cli',
        message,
        session: flag('--session', undefined),
        waitTurn: rest.includes('--no-wait-turn') ? false : undefined,
        cwd: flag('--cwd', undefined),
        model: flag('--model', undefined),
      };
      const d = await api('/send', { method: 'POST', body });
      console.log(d.taskId);
      if (hasFlag('--json')) process.exit(0);
      await waitTask(d.taskId);
      break;
    }
    case 'wait': {
      const id = positional()[0];
      if (!id) {
        console.error('用法: node mesh.mjs wait <taskId>');
        process.exit(2);
      }
      await waitTask(id);
      break;
    }
    case 'tasks': {
      const limit = flag('--limit', '20');
      const agent = flag('--agent', '');
      const q = `/tasks?limit=${limit}${agent ? '&agent=' + encodeURIComponent(agent) : ''}`;
      const d = await api(q);
      for (const t of d.tasks) {
        const dur = t.durationMs == null ? '-' : t.durationMs + 'ms';
        console.log(`${t.id}  ${t.status.padEnd(8)} ${(t.agent || '').padEnd(16)} ${dur.padEnd(10)} ${String(t.message || '').replace(/\s+/g, ' ').slice(0, 60)}`);
      }
      break;
    }
    default:
      console.log(`agent-mesh CLI

  node mesh.mjs health
  node mesh.mjs agents
  node mesh.mjs sessions <agent> [--limit 20]
  node mesh.mjs send <agent> "<message>" [--session id] [--cwd path] [--model p/m]
  node mesh.mjs wait <taskId>
  node mesh.mjs tasks [--limit 20] [--agent name]

环境变量: AGENT_MESH_URL (默认 ${BASE}), AGENT_MESH_TOKEN
跨机用法: agent 写 "机器名/agent"，例如 d70/opencode`);
  }
} catch (e) {
  console.error(String(e?.message || e));
  process.exit(1);
}
