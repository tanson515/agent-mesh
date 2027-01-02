#!/usr/bin/env node
/**
 * agent-mesh gateway
 * 统一门面：任何 agent / 脚本用一条 HTTP 协议，指挥本机或远端机器上的任意 agent。
 *
 * 设计要点
 * - 单文件、零依赖（Node 18+，仅用内置模块）。
 * - 每个 agent 一个适配器：opencode(HTTP) / hermes(CLI) / codex(CLI) / dsh(CLI/IPC) /
 *   antigravity(CLI/desktop) / workbuddy(CLI/desktop bridge)。
 * - 本机 agent 直接执行；`remote/agent` 形式转发到另一台机器的 gateway，再轮询取回结果。
 * - 任务结果落盘 data/tasks/<id>.json，重启后仍可查最近任务。
 * - 鉴权：Bearer token；未配置 token 时只允许本机回环地址。
 *
 * 启动：node gateway.mjs [--port 4317] [--host 127.0.0.1]
 */
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.AGENT_MESH_CONFIG || path.join(ROOT, 'agents.json');
const DATA_DIR = process.env.AGENT_MESH_DATA_DIR
  ? path.resolve(process.env.AGENT_MESH_DATA_DIR)
  : path.join(ROOT, 'data');
const TASKS_DIR = path.join(DATA_DIR, 'tasks');
const DASHBOARD_FILE = path.join(ROOT, 'dashboard.html');
fs.mkdirSync(TASKS_DIR, { recursive: true });

let VERSION = '0.5.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || VERSION;
} catch {
  /* keep fallback */
}
const START_AT = Date.now();
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

const MACHINE = cfg.machine || os.hostname();
function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const PORT = Number(argValue('--port', process.env.AGENT_MESH_PORT || cfg.port || 4317));
const HOST = argValue('--host', process.env.AGENT_MESH_HOST || cfg.host || '127.0.0.1');
const TOKEN = process.env.AGENT_MESH_TOKEN ?? cfg.token ?? '';
const DEFAULT_TIMEOUT = Number(cfg.defaultTimeoutMs || 30 * 60 * 1000);
const MAX_BODY = 2 * 1024 * 1024;

// DSH 桌面进程里设置的 key 可能没有导出到当前 shell；从用户级环境变量补一份。
function loadUserEnv(names) {
  if (process.platform !== 'win32') return;
  for (const name of names) {
    if (process.env[name]) continue;
    try {
      const out = execSync(`reg query "HKCU\\Environment" /v ${name}`, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      });
      const m = out.match(new RegExp(name + '\\s+REG_(?:SZ|EXPAND_SZ)\\s+(.+)', 'i'));
      if (m) process.env[name] = m[1].trim();
    } catch {
      /* not set */
    }
  }
}
loadUserEnv(['OPENCODE_GO_API_KEY', 'APIYI_API_KEY', 'H3_API_TOKEN', 'DEEPSEEK_API_KEY']);

const tasks = new Map();
// Per-task runtime state for locally spawned headless child processes.
// Only child PIDs registered here may be terminated by POST /tasks/:id/cancel.
const taskRuntime = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const log = (...args) => console.log(nowIso(), '[gateway]', ...args);

// When launched by the DSH plugin, session injection goes back over the Node IPC
// channel instead of an unauthenticated HTTP round trip. The plugin owns the
// host sessionController and performs the injection on our behalf.
const IPC_DSH = typeof process.send === 'function' && process.env.AGENT_MESH_DSH_IPC === '1';
const ipcPending = new Map();
let ipcSeq = 0;
if (typeof process.send === 'function') {
  process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'agent-mesh:shutdown') {
      try {
        stopWorkbuddyBridges();
        process.exit(0);
      } catch {
        /* ignore */
      }
      return;
    }
    if (msg.type !== 'agent-mesh:ipc-result') return;
    const pending = ipcPending.get(msg.id);
    if (!pending) return;
    ipcPending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Error(msg.error || 'dsh plugin IPC call failed'));
  });
  if (IPC_DSH) {
    process.on('disconnect', () => {
      log('parent IPC channel closed, exiting');
      try {
        stopWorkbuddyBridges();
      } catch {
        /* ignore */
      }
      process.exit(0);
    });
  }
}

function ipcRequest(type, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!IPC_DSH) {
      reject(new Error('DSH plugin IPC channel is not available'));
      return;
    }
    const id = ++ipcSeq;
    const timer = setTimeout(() => {
      ipcPending.delete(id);
      reject(new Error('DSH plugin IPC call timed out'));
    }, Math.min(Math.max(Number(timeoutMs) || 30000, 1000), 3_900_000));
    ipcPending.set(id, { resolve, reject, timer });
    try {
      process.send({ type, id, payload });
    } catch (e) {
      clearTimeout(timer);
      ipcPending.delete(id);
      reject(e);
    }
  });
}

function ipcInject(payload, timeoutMs) {
  return ipcRequest('agent-mesh:inject', payload, timeoutMs);
}

function ipcDshSessions(limit, timeoutMs = 20000) {
  return ipcRequest('agent-mesh:dsh-sessions', { limit }, timeoutMs);
}

// ---------------------------------------------------------------- utilities

function newTaskId() {
  return 't_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
}

function saveTask(t) {
  try {
    fs.writeFileSync(path.join(TASKS_DIR, t.id + '.json'), JSON.stringify(t, null, 2), 'utf8');
  } catch (e) {
    log('saveTask failed', t.id, e.message);
  }
}

// True only while the task is running with at least one live child process that
// this gateway spawned for it. HTTP-only / DSH-IPC / remote tasks stay false.
function isTaskCancellable(t) {
  if (!t || t.status !== 'running') return false;
  const rt = taskRuntime.get(t.id);
  return Boolean(rt && rt.children && rt.children.size > 0);
}

function publicTask(t) {
  return {
    id: t.id,
    agent: t.agent,
    from: t.from || null,
    status: t.status,
    message: t.message,
    session: t.session || null,
    waitTurn: t.waitTurn ?? null,
    cwd: t.cwd || null,
    createdAt: t.createdAt,
    startedAt: t.startedAt || null,
    finishedAt: t.finishedAt || null,
    durationMs: t.durationMs || null,
    result: t.result || null,
    error: t.error || null,
    remoteTaskId: t.remoteTaskId || null,
    cancellable: isTaskCancellable(t),
    cancelledAt: t.cancelledAt || null,
    cancelReason: t.cancelReason || null,
  };
}

function loadRecentTasks(limit = 80) {
  let files = [];
  try {
    files = fs
      .readdirSync(TASKS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, m: fs.statSync(path.join(TASKS_DIR, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
      .slice(0, limit);
  } catch {
    return;
  }
  for (const { f } of files.reverse()) {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, f), 'utf8'));
      if (t && t.id) tasks.set(t.id, t);
    } catch {
      /* ignore corrupt */
    }
  }
}

function isLoopback(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

// 看板与数据接口允许用 ?token= 鉴权，方便浏览器直接打开（浏览器不会带 Authorization 头）。
function webAuthorized(req, url) {
  if (authorized(req)) return true;
  const t = url.searchParams.get('token');
  return Boolean(TOKEN) && t === TOKEN;
}

// 看板数据：以磁盘上的任务文件为准，再用内存里的实时状态覆盖（内存里的 running 更新）。
function readAllTasks(limit = 500) {
  const out = new Map();
  try {
    const files = fs
      .readdirSync(TASKS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          return { f, m: fs.statSync(path.join(TASKS_DIR, f)).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.m - a.m)
      .slice(0, limit);
    for (const { f } of files.reverse()) {
      try {
        const t = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, f), 'utf8'));
        if (t && t.id) out.set(t.id, t);
      } catch {
        /* ignore corrupt */
      }
    }
  } catch {
    /* no data dir yet */
  }
  for (const t of tasks.values()) out.set(t.id, t);
  return [...out.values()]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, limit);
}

function authorized(req) {
  // 本机回环永远放行（本机工具/MCP 不需要带 token）；跨机必须带 token。
  if (isLoopback(req)) return true;
  if (!TOKEN) return false;
  return (req.headers.authorization || '') === `Bearer ${TOKEN}`;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('invalid JSON body: ' + e.message));
      }
    });
    req.on('error', reject);
  });
}

async function jfetch(url, { method = 'GET', body, headers = {}, timeoutMs = DEFAULT_TIMEOUT } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal,
    });
    const text = await r.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status} ${url}: ${text.slice(0, 400)}`);
    return json ?? text;
  } finally {
    clearTimeout(timer);
  }
}

function trackTaskChild(task, child) {
  if (!task || !child) return;
  let rt = taskRuntime.get(task.id);
  if (!rt) {
    rt = { children: new Set() };
    taskRuntime.set(task.id, rt);
  }
  rt.children.add(child);
  const untrack = () => {
    rt.children.delete(child);
  };
  child.once('close', untrack);
  child.once('error', untrack);
}

// Kill only the given child and its descendants. Never look up processes by
// image name: the main DSH / desktop process must never be touched.
function killProcessTree(child) {
  const pid = child && child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      tk.on('error', () => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    // Safety net in case taskkill is unavailable or raced with process creation.
    const t = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }
    }, 1500);
    t.unref?.();
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
  const t = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }, 2000);
  t.unref?.();
}

function runProc(cmd, args, { cwd, timeoutMs = DEFAULT_TIMEOUT, env, isolateEnv = false, stdin, task } = {}) {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(cmd, args, {
        cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
        env: isolateEnv ? { ...(env || {}) } : { ...process.env, ...(env || {}) },
        windowsHide: true,
        // POSIX: own process group so cancel can kill this task's whole tree.
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: String(e.message || e) });
    }
    trackTaskChild(task, p);
    let out = '';
    let err = '';
    let settled = false;
    const finish = (code, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err + extra });
    };
    const timer = setTimeout(() => {
      killProcessTree(p);
      finish(-1, '\n[gateway] timeout after ' + timeoutMs + 'ms');
    }, timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => finish(-1, '\n[gateway] spawn error: ' + e.message));
    p.on('close', (code) => finish(code ?? -1));
    if (stdin !== undefined) {
      try {
        p.stdin.write(String(stdin));
        p.stdin.end();
      } catch {}
    } else {
      try {
        p.stdin.end();
      } catch {}
    }
  });
}

// ---------------------------------------------------------------- adapters

const OPENCODE_DEFAULT_PORT = 4096;

function opencodeBase(a) {
  return `http://${a.host || '127.0.0.1'}:${a.port || OPENCODE_DEFAULT_PORT}`;
}

// opencode v2（桌面版 2.4.x 自带的后台服务）要求 Basic 认证：用户名固定 opencode，
// 密码在 ~/.config/opencode/service.json 的 password 字段（桌面版启动时生成并持有）。
function opencodeAuthHeader(a) {
  let pw = a.password || '';
  if (!pw && a.passwordFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(a.passwordFile, 'utf8'));
      pw = parsed.password || '';
    } catch (e) {
      log('opencode passwordFile unreadable:', String(e?.message || e));
    }
  }
  return pw ? 'Basic ' + Buffer.from('opencode:' + pw).toString('base64') : null;
}

function opencodeHeaders(a) {
  const auth = opencodeAuthHeader(a);
  return auth ? { authorization: auth } : {};
}

// opencode v2: GET /api/session/{id}/message -> { data: [...] }；v1: GET /session/{id}/message。
// 返回命中的 API 版本，供「续接已有会话」判断应走 /api/session/:id/prompt 还是 v1 prompt_async。
async function opencodeReadMessages(a, base, sessionId) {
  const v2 = await jfetch(`${base}/api/session/${sessionId}/message`, {
    headers: opencodeHeaders(a),
    timeoutMs: 20000,
  }).catch(() => null);
  if (v2 && Array.isArray(v2.data)) return { api: 'v2', messages: v2.data };
  const v1 = await jfetch(`${base}/session/${sessionId}/message`, {
    headers: opencodeHeaders(a),
    timeoutMs: 20000,
  }).catch(() => null);
  if (Array.isArray(v1)) return { api: 'v1', messages: v1 };
  return { api: null, messages: [] };
}

async function opencodeMessages(a, base, sessionId) {
  return (await opencodeReadMessages(a, base, sessionId)).messages;
}

function opencodeAssistantText(message) {
  const parts = Array.isArray(message?.content) ? message.content : message?.parts || [];
  return parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text || '')
    .join('\n')
    .trim();
}

function opencodeIsAssistant(message) {
  return message?.type === 'assistant' || message?.info?.role === 'assistant';
}

function opencodeAssistantId(message) {
  return String(message?.id || message?.info?.id || '');
}

// opencode v2 的消息接口默认只返回最近 50 条。不能用“assistant 数量变多”判断
// 新回复：长会话里新增回复和旧消息被挤出窗口会同时发生，数量可能保持不变。
// 记录发送前的 assistant id 集合 + 最新时间，用“没见过的 id”识别本次新回复。
function opencodeBaselineOf(messages) {
  const assistants = messages.filter(opencodeIsAssistant);
  const ids = new Set();
  let at = 0;
  for (const m of assistants) {
    const id = opencodeAssistantId(m);
    if (id) ids.add(id);
    const t = opencodeMessageTime(m);
    if (t > at) at = t;
  }
  return { count: assistants.length, ids, at };
}

function opencodeNewAssistants(ordered, baseline) {
  const all = ordered.filter(opencodeIsAssistant);
  if (baseline.ids.size) {
    return all.filter((m) => {
      const id = opencodeAssistantId(m);
      return id ? !baseline.ids.has(id) : opencodeMessageTime(m) > baseline.at;
    });
  }
  if (baseline.at > 0) return all.filter((m) => opencodeMessageTime(m) > baseline.at);
  return all.slice(baseline.count);
}

function opencodeHasRunningTool(message) {
  const parts = Array.isArray(message?.content) ? message.content : message?.parts || [];
  return parts.some((p) => p.type === 'tool' && p.state?.status === 'running');
}

// opencode 消息按时间升序：v2 `/api/session/:id/message` 返回 newest-first（data[0] 最新，
// 末尾是较早消息），v1 为 oldest-first；统一按 time.created（缺失用 completed）升序，
// 保证“最新 assistant”和“本轮 idle”判断不依赖数组方向。
function opencodeMessageTime(m) {
  const t = m?.time || m?.info?.time || {};
  return Number(t.created || t.completed || 0) || 0;
}

function opencodeMessagesAscending(messages) {
  const rows = messages.map((m, i) => ({ m, i, t: opencodeMessageTime(m) }));
  if (!rows.some((r) => r.t > 0)) return messages.slice();
  rows.sort((a, b) => {
    if (a.t !== b.t) {
      if (!a.t) return -1;
      if (!b.t) return 1;
      return a.t - b.t;
    }
    return a.i - b.i;
  });
  return rows.map((r) => r.m);
}

// opencode 的阻塞式 /message 在服务端有约 5 分钟上限（实测两次都在 304s 断开），
// 长任务必须用 prompt_async 投递（204 立即返回），再轮询会话消息取结果。
async function opencodePollReply(a, base, sessionId, baseline, timeoutMs, v2 = false) {
  const deadline = Date.now() + timeoutMs;
  let lastText = '';
  while (Date.now() < deadline) {
    let messages = [];
    try {
      messages = await opencodeMessages(a, base, sessionId);
    } catch {
      await sleep(2000);
      continue;
    }
    const ordered = opencodeMessagesAscending(messages);
    const fresh = opencodeNewAssistants(ordered, baseline);
    if (fresh.length) {
      // 只取发送前没见过的 assistant（按 id；没有 id 的旧接口退回时间/数量），再取其中最新一条。
      const latest = fresh[fresh.length - 1];
      const text = opencodeAssistantText(latest);
      if (text) lastText = text;
      // v2：assistant 带 finish，且回合结束时服务端追加 type=idle 消息；
      // 只认最新 assistant 之后（按时间）的 idle，避免旧回合 idle 误判结束。
      const latestIdx = ordered.indexOf(latest);
      const idle = ordered
        .slice(latestIdx + 1)
        .filter((m) => m?.type === 'idle')
        .slice(-1)[0];
      const finish = String(latest?.finish || latest?.info?.finish || '').toLowerCase();
      // v2 的中间进度消息也可能带 finish："tool-calls" 表示还要继续调工具，不是最终回复。
      // 只有非 tool-calls 的结束原因（如 stop）或其后出现本轮 idle 才算完成。
      const finalFinish = Boolean(finish) && !/^tool[-_]?calls?$/.test(finish);
      // v2：finish=stop 也会先短暂出现（正文还在流式写入、time.completed 未落），
      // 必须等本轮末尾追加 type=idle，才代表正文已定稿；v1 没有 idle 才用 finish。
      const finished = v2 ? Boolean(idle) : (finalFinish || Boolean(idle));
      if (text && finished) return text;
      if (!v2 && text && !finish && !opencodeHasRunningTool(latest)) return text;
    }
    await sleep(2000);
  }
  return lastText;
}

async function opencodeSend(a, task) {
  const base = opencodeBase(a);
  const headers = opencodeHeaders(a);
  let sessionId = task.session || null;
  let apiVersion = null;
  if (!sessionId) {
    try {
      const created = await jfetch(`${base}/api/session`, {
        method: 'POST',
        headers,
        timeoutMs: 30000,
        body: {
          title: 'mesh: ' + String(task.message).replace(/\s+/g, ' ').slice(0, 60),
          ...(task.cwd ? { location: { directory: task.cwd } } : {}),
        },
      });
      sessionId = created?.data?.id || created?.id;
      if (sessionId) apiVersion = 'v2';
    } catch (e) {
      if (!/HTTP 404/.test(String(e?.message || e))) throw e;
      // opencode v1 兼容
      const created = await jfetch(`${base}/session`, {
        method: 'POST',
        headers,
        timeoutMs: 30000,
        body: {},
      });
      sessionId = created?.id || created?.data?.id;
      if (sessionId) apiVersion = 'v1';
    }
    if (!sessionId) throw new Error('opencode: create session returned no id');
  }

  let baselineMessages = [];
  const baselineRead = await opencodeReadMessages(a, base, sessionId).catch(() => ({ api: null, messages: [] }));
  // 指定已有会话时，新建路径不会经过 /api/session 探测；这里以实际读取到的
  // 消息接口为准，避免拿 v1 route 去调最新 opencode 桌面端（405）。
  if (baselineRead.api) apiVersion = baselineRead.api;
  baselineMessages = baselineRead.messages;
  if (!apiVersion) {
    // 历史消息接口不可用时的只读探测（旧版有 GET /session；新版有 GET /api/session）。
    const v2 = await jfetch(`${base}/api/session?limit=1`, { headers, timeoutMs: 10000 }).catch(() => null);
    if (v2 && Array.isArray(v2.data)) apiVersion = 'v2';
    else {
      const v1 = await jfetch(`${base}/session`, { headers, timeoutMs: 10000 }).catch(() => null);
      if (Array.isArray(v1)) apiVersion = 'v1';
    }
  }
  if (!apiVersion) throw new Error('opencode: cannot detect message API for session ' + sessionId);
  const isV2 = apiVersion === 'v2';
  const baseline = opencodeBaselineOf(baselineMessages);

  if (isV2) {
    // opencode v2：POST /api/session/{id}/prompt { text }，异步执行后轮询消息
    await jfetch(`${base}/api/session/${sessionId}/prompt`, {
      method: 'POST',
      headers,
      timeoutMs: 30000,
      body: { text: String(task.message) },
    });
    const text = await opencodePollReply(
      a,
      base,
      sessionId,
      baseline,
      Number(task.timeoutMs) || 30 * 60 * 1000,
      true,
    );
    return { sessionId, text, meta: { mode: 'v2-poll', baselineAssistants: baseline.count } };
  }

  // opencode v1：/session/{id}/prompt_async 投递后轮询
  const body = { parts: [{ type: 'text', text: String(task.message) }] };
  if (task.model) body.model = task.model;
  else if (a.model) body.model = a.model;
  if (a.agent) body.agent = a.agent;
  await jfetch(`${base}/session/${sessionId}/prompt_async`, {
    method: 'POST',
    headers,
    body,
    timeoutMs: 20000,
  });
  const text = await opencodePollReply(
    a,
    base,
    sessionId,
    baseline,
    Number(task.timeoutMs) || 30 * 60 * 1000,
  );
  return { sessionId, text, meta: { mode: 'v1-poll', baselineAssistants: baseline.count } };
}

async function opencodeSessions(a, limit = 20) {
  const base = opencodeBase(a);
  const res = await jfetch(`${base}/api/session?limit=${limit}&order=desc`, {
    headers: opencodeHeaders(a),
    timeoutMs: 15000,
  });
  const rows = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
  return rows.map((s) => ({
    id: s.id,
    title: s.title,
    agent: s.agent,
    model: s.model,
    directory: s.location?.directory || null,
    created: s.time?.created || null,
    updated: s.time?.updated || null,
  }));
}

async function hermesSend(a, task) {
  const cmd = a.command || 'hermes';
  const qfile = path.join(TASKS_DIR, task.id + '.query.txt');
  fs.writeFileSync(qfile, String(task.message), 'utf8');
  const args = ['chat', '--query-file', qfile, '--oneshot', '-Q'];
  if (task.session) {
    args.push('--resume', String(task.session));
  } else {
    // 新建会话时显式指定 source：Hermes 默认把 headless 一次性运行标成 source=oneshot，
    // 而 oneshot 在 INTERNAL_LISTING_SOURCES 里，桌面版默认列表（Chats/项目树）会隐藏它。
    // 显式 --source cli 让它在桌面版作为普通会话出现（Hermes 还会自动生成标题）。
    args.push('--source', a.source || 'cli');
  }
  const cwd = task.cwd || a.cwd;
  if (cwd) args.push('--in', cwd);
  const model = task.model || a.model;
  if (model) args.push('-m', model);
  try {
    const r = await runProc(cmd, args, { cwd, timeoutMs: task.timeoutMs, task });
    if (r.code !== 0) {
      throw new Error(`hermes exit ${r.code}: ${String(r.stderr || r.stdout).slice(-800)}`);
    }
    const sm = String(r.stderr || '').match(/session_id:\s*([A-Za-z0-9_-]+)/);
    return {
      sessionId: task.session || (sm ? sm[1] : null),
      text: String(r.stdout || '').trim(),
      meta: { stderr: String(r.stderr || '').slice(-2000) },
    };
  } finally {
    fs.rmSync(qfile, { force: true });
  }
}

async function codexSend(a, task) {
  const cmd = a.command || 'codex';
  const outFile = path.join(TASKS_DIR, task.id + '.last.txt');
  const args = ['exec', '--skip-git-repo-check', '-o', outFile];
  if (task.session) args.push('resume', String(task.session));
  args.push('-');
  const cwd = task.cwd || a.cwd;
  const r = await runProc(cmd, args, { cwd, timeoutMs: task.timeoutMs, stdin: task.message, task });
  let text = '';
  try {
    if (fs.existsSync(outFile)) text = fs.readFileSync(outFile, 'utf8').trim();
  } catch {}
  fs.rmSync(outFile, { force: true });
  if (!text) text = String(r.stdout || '').trim();
  if (r.code !== 0) throw new Error(`codex exit ${r.code}: ${String(r.stderr || '').slice(-800)}`);
  const sm = String(r.stderr || '').match(/session id:\s*([0-9a-f-]{16,})/i);
  const sessionId = task.session || (sm ? sm[1] : null);
  // 让 Codex 桌面版能列出这条会话（否则 source='exec' 被 thread/list 白名单挡掉）。
  const visible = sessionId ? await markCodexThreadVisible(sessionId) : { ok: false, reason: 'no session id' };
  if (visible && !visible.ok) log('codex visibility failed', sessionId, visible.reason);
  return {
    sessionId,
    text,
    meta: { stderr: String(r.stderr || '').slice(-2000), codexVisible: visible },
  };
}

// Codex 桌面版调用 app-server 的 thread/list 时，内部 SQL 把来源写死为
// source IN ('cli','vscode','{"custom":"atlas"}','{"custom":"chatgpt"}')，
// 所以 `codex exec` 写入的 source='exec' 会话不会出现在桌面列表里。
// 这里把它改标成 cli 并刷新 updated_at，让桌面下次同步 catalog 时能列出并接着聊。
async function markCodexThreadVisible(threadId) {
  if (!threadId) return { ok: false, reason: 'no thread id' };
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const dbPath = path.join(home, '.codex', 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) return { ok: false, reason: 'state_5.sqlite not found' };
  let mod;
  try {
    mod = await import('node:sqlite');
  } catch (e) {
    return { ok: false, reason: 'node:sqlite unavailable: ' + String(e.message || e) };
  }
  const db = new mod.DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db.prepare('SELECT id, source FROM threads WHERE id = ?').get(threadId);
    if (!row) return { ok: false, reason: 'thread not found' };
    const now = Math.floor(Date.now() / 1000);
    db.prepare("UPDATE threads SET source = 'cli', updated_at = ? WHERE id = ?").run(now, threadId);
    return { ok: true, was: row.source || null, now: 'cli' };
  } catch (e) {
    return { ok: false, reason: String(e.message || e) };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

// Parse the newline-delimited JSON run stream produced by DSH headless --json.
// DSH 0.3.0-rc.5 and 0.4.0-rc.2 share this stream shape: a `session` event with
// sessionId at the start and a `final` event with the final text/reason at the
// end. Returns null when stdout is not a complete JSON stream (caller falls
// back to the legacy plain-text behavior).
function parseDshHeadlessJson(stdout, fallbackSessionId) {
  const lines = String(stdout || '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return null;
  let sessionId = fallbackSessionId || null;
  let final = null;
  let events = 0;
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return null;
    }
    if (!ev || typeof ev !== 'object') return null;
    events += 1;
    if (ev.type === 'session' && ev.sessionId) sessionId = String(ev.sessionId);
    if (ev.type === 'final') {
      final = ev;
      if (ev.sessionId) sessionId = String(ev.sessionId);
    }
  }
  if (!final) return null;
  return {
    sessionId,
    text: typeof final.text === 'string' ? final.text : '',
    finalReason: final.reason ?? null,
    events,
  };
}

async function dshSend(a, task) {
  // DSH desktop sessions cannot be resumed by `headless --session-id`.
  // When the gateway was started by the DSH plugin, ask the plugin to inject
  // through its host sessionController over IPC (no HTTP auth problem).
  if (task.session && IPC_DSH) {
    const wantWait = task.waitTurn !== false && a.injectWait !== false;
    const timeoutMs = Number(task.timeoutMs) || 300000;
    try {
      const res = await ipcInject(
        {
          sessionId: String(task.session),
          message: String(task.message),
          mode: 'queue',
          wait: wantWait,
          timeoutMs,
        },
        wantWait ? timeoutMs + 30000 : 30000,
      );
      return {
        sessionId: String(task.session),
        text:
          res?.text ||
          (wantWait
            ? `已投递到 DSH 会话 ${task.session}，但没有取到回复${res?.waitTimeout ? '（等待超时）' : ''}`
            : `已投递到 DSH 会话 ${task.session}（requestId=${res?.requestId || '?'}）`),
        meta: {
          injected: true,
          transport: 'dsh-plugin-ipc',
          waited: wantWait,
          waitTimeout: res?.waitTimeout ?? null,
          waitError: res?.waitError ?? null,
          requestId: res?.requestId ?? null,
        },
      };
    } catch (e) {
      log('dsh plugin IPC inject failed, falling back to headless:', String(e?.message || e));
    }
  }

  // 续接已有会话：没有插件 IPC 时，才回退到配置里的 HTTP 投递口（旧方式）。
  // CLI 的 `headless --session-id` 只能续 headless 自己建的会话，桌面会话跑在
  // cordis preset 下会被一次性 runner 拒绝；宿主的 sessionController.prompt 不挑 preset。
  if (task.session && a.injectUrl) {
    const wantWait = task.waitTurn !== false && a.injectWait !== false;
    try {
      const res = await jfetch(a.injectUrl, {
        method: 'POST',
        timeoutMs: Math.min((Number(task.timeoutMs) || 300000) + 30000, 3600000),
        body: {
          sessionId: String(task.session),
          message: String(task.message),
          mode: 'queue',
          wait: wantWait,
          timeoutMs: Number(task.timeoutMs) || 300000,
        },
      });
      return {
        sessionId: String(task.session),
        text:
          res?.text ||
          (wantWait
            ? `已投递到 DSH 会话 ${task.session}，但没有取到回复${res?.waitTimeout ? '（等待超时）' : ''}`
            : `已投递到 DSH 会话 ${task.session}（requestId=${res?.requestId || '?'}）`),
        meta: {
          injected: true,
          waited: wantWait,
          waitTimeout: res?.waitTimeout ?? null,
          waitError: res?.waitError ?? null,
          injectUrl: a.injectUrl,
          requestId: res?.requestId || null,
        },
      };
    } catch (e) {
      log('dsh inject failed, falling back to headless:', String(e?.message || e));
    }
  }

  const exe = a.exe || 'D:\\DSH\\DeepSeek Harness.exe';
  const cliPath =
    a.cliPath ||
    'D:\\DSH\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js';
  const args = ['--expose-internals', cliPath];
  if (a.profile) args.push('--profile', a.profile);
  args.push('headless', '--json');
  if (task.session) args.push('--session-id', String(task.session));
  if (a.approvalPolicy) args.push('--approval-policy', a.approvalPolicy);
  args.push('-');
  const r = await runProc(exe, args, {
    cwd: task.cwd || a.cwd,
    timeoutMs: task.timeoutMs,
    stdin: task.message,
    env: { ELECTRON_RUN_AS_NODE: '1' },
    task,
  });
  if (r.code !== 0) throw new Error(`dsh exit ${r.code}: ${String(r.stderr || '').slice(-800)}`);
  const parsed = parseDshHeadlessJson(r.stdout, task.session || null);
  if (parsed) {
    return {
      sessionId: parsed.sessionId || task.session || null,
      text: parsed.text,
      meta: {
        transport: 'dsh-headless-json',
        headlessJson: true,
        events: parsed.events,
        finalReason: parsed.finalReason,
        stderr: String(r.stderr || '').slice(-2000),
      },
    };
  }
  return {
    sessionId: task.session || null,
    text: String(r.stdout || '').trim(),
    meta: { transport: 'dsh-headless', headlessJson: false, stderr: String(r.stderr || '').slice(-2000) },
  };
}

// DSH session listing. The DSH plugin owns the host sessionController /
// sessionQuery / workspaceRegistry, so the gateway asks it over Node IPC.
// A standalone gateway has no DSH host context and reports supported:false.
async function dshSessions(a, limit = 20) {
  const n = Math.min(Math.max(Number(limit) || 20, 1), 200);
  if (!IPC_DSH) {
    return {
      supported: false,
      sessions: [],
      note: 'DSH session listing requires the DSH plugin-managed gateway (IPC)',
    };
  }
  const rows = await ipcDshSessions(n, 20000);
  const list = Array.isArray(rows) ? rows : Array.isArray(rows?.sessions) ? rows.sessions : [];
  const sessions = list.slice(0, n).map((s) => ({
    id: String(s.id),
    title: s.title ?? null,
    cwd: s.cwd ?? null,
    createdAt: s.createdAt ?? null,
    updatedAt: s.updatedAt ?? null,
    running: Boolean(s.running),
  }));
  return { supported: true, sessions };
}

// ---------------------------------------------------------------- workbuddy (CLI: bundled @genie/agent-cli)

function workbuddyTail(s, n = 2000) {
  const t = String(s || '');
  return t.length > n ? t.slice(-n) : t;
}

// Locate the CLI that ships inside WorkBuddy's installed version directories.
// Windows install root differs per machine, so explicit agents.<name>.cliEntry
// wins; otherwise scan known version roots and pick the newest one that has
// resources/app.asar.unpacked/cli/bin/codebuddy.
function resolveWorkbuddyCli(a) {
  if (a.cliEntry) {
    if (fs.existsSync(a.cliEntry)) return a.cliEntry;
    throw new Error(`workbuddy: cliEntry not found: ${a.cliEntry}`);
  }
  const roots = [
    a.versionsDir,
    process.env.WORKBUDDY_VERSIONS_DIR,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy', 'versions'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'WorkBuddy', 'versions'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'WorkBuddy', 'versions'),
    'D:/Program Files/WorkBuddy/versions',
  ].filter(Boolean);
  for (const root of roots) {
    let dirs = [];
    try {
      dirs = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      continue;
    }
    dirs.sort((x, y) => y.localeCompare(x, undefined, { numeric: true, sensitivity: 'base' }));
    for (const v of dirs) {
      const p = path.join(root, v, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error('workbuddy: bundled CLI not found; set agents.<name>.cliEntry to the "cli/bin/codebuddy" path');
}

function resolveWorkbuddyNode(a) {
  if (a.nodePath) return a.nodePath;
  if (process.env.WORKBUDDY_NODE_PATH) return process.env.WORKBUDDY_NODE_PATH;
  const exe = path.basename(process.execPath || '').toLowerCase();
  if (exe === 'node' || exe === 'node.exe') return process.execPath;
  return 'node';
}

// Strip WorkBuddy/CodeBuddy variables injected by WorkBuddy Desktop (auth fd,
// at-rest bootstrap, host markers), then point the CLI at its own config dir.
// The CLI keeps its own standalone login under
// %LOCALAPPDATA%/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info
// (never point CODEBUDDY_AUTH_FILE_PATH at the desktop's auth file).
function workbuddyChildEnv(a) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CODEBUDDY|WORKBUDDY)_/i.test(k)) continue;
    env[k] = v;
  }
  const configDir = a.configDir || path.join(os.homedir(), '.workbuddy-cli');
  env.WORKBUDDY_CONFIG_DIR = configDir;
  env.CODEBUDDY_CONFIG_DIR = configDir;
  env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1';
  env.CODEBUDDY_SKIP_GIT_BASH_CHECK = '1';
  return env;
}

// The bundled CLI's --output-format json prints one JSON value: an array of
// conversation items (message / file-history-snapshot / reasoning / ... /
// result). Newer/older builds may emit a single object or NDJSON lines; accept
// all three and pick the last result object.
function parseWorkbuddyJson(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  const candidates = [];
  const collect = (v) => {
    if (Array.isArray(v)) candidates.push(...v);
    else if (v && typeof v === 'object') candidates.push(v);
  };
  let whole;
  let wholeOk = false;
  try {
    whole = JSON.parse(raw);
    wholeOk = true;
  } catch {
    /* not a single JSON value; try NDJSON below */
  }
  if (wholeOk) {
    collect(whole);
  } else {
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s.startsWith('{') && !s.startsWith('[')) continue;
      try {
        collect(JSON.parse(s));
      } catch {
        /* ignore non-JSON lines */
      }
    }
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    const o = candidates[i];
    if (!o || typeof o !== 'object') continue;
    const isResult = o.type === 'result' || (typeof o.result === 'string' && (o.session_id || o.sessionId));
    if (!isResult) continue;
    const text =
      typeof o.result === 'string'
        ? o.result
        : typeof o.text === 'string'
          ? o.text
          : typeof o.message === 'string'
            ? o.message
            : '';
    return {
      sessionId: o.session_id || o.sessionId || null,
      text,
      isError: o.is_error === true || o.isError === true || (typeof o.subtype === 'string' && /^error/i.test(o.subtype)),
      subtype: o.subtype ?? null,
      durationMs: o.duration_ms ?? null,
      durationApiMs: o.duration_api_ms ?? null,
      numTurns: o.num_turns ?? null,
      totalCostUsd: o.total_cost_usd ?? null,
      usage: o.usage ?? null,
      permissionDenials: o.permission_denials ?? null,
      uuid: o.uuid ?? null,
    };
  }
  return null;
}

async function workbuddySend(a, task) {
  const cli = resolveWorkbuddyCli(a);
  const node = resolveWorkbuddyNode(a);
  const cwd = task.cwd || a.cwd;
  const args = [cli, '--print', '--output-format', 'json'];
  if (task.session) args.push('--resume', String(task.session));
  const model = task.model || a.model;
  if (model) args.push('--model', String(model));
  args.push('--permission-mode', String(a.permissionMode || 'dontAsk'));
  if (a.allowedTools) args.push('--allowedTools', String(a.allowedTools));
  if (a.disallowedTools) args.push('--disallowedTools', String(a.disallowedTools));
  args.push('--max-turns', String(Number(a.maxTurns) > 0 ? Number(a.maxTurns) : 20));
  if (cwd) args.push('--add-dir', cwd);
  // Anti-recursion: the WorkBuddy child gets no mesh MCP; only mcpConfig if
  // explicitly configured by the operator.
  const mcp = a.mcpConfig && typeof a.mcpConfig === 'object' ? a.mcpConfig : { mcpServers: {} };
  args.push('--strict-mcp-config', '--mcp-config', JSON.stringify(mcp));
  const r = await runProc(node, args, {
    cwd,
    timeoutMs: task.timeoutMs,
    env: workbuddyChildEnv(a),
    isolateEnv: true,
    stdin: task.message,
    task,
  });
  const stderrTail = workbuddyTail(r.stderr, 2000);
  if (r.code !== 0) throw new Error(`workbuddy exit ${r.code}: ${String(r.stderr || r.stdout || '').slice(-800)}`);
  const parsed = parseWorkbuddyJson(r.stdout);
  if (!parsed) {
    const out = String(r.stdout || '').trim();
    if (!out) {
      // The bundled CLI may exit 0 with an empty stdout when not logged in.
      if (/Authentication required|Please use \/login/i.test(r.stderr || '')) {
        throw new Error(
          'workbuddy not logged in: ' +
            workbuddyTail(String(r.stderr || '').trim(), 400) +
            ' (run agent-mesh-workbuddy-login once)',
        );
      }
      throw new Error('workbuddy returned no output' + (stderrTail ? ': ' + workbuddyTail(String(r.stderr || '').trim(), 400) : ''));
    }
    return {
      sessionId: task.session || null,
      text: out,
      meta: { transport: 'workbuddy-cli', json: false, stderr: stderrTail },
    };
  }
  if (parsed.isError) throw new Error('workbuddy error: ' + String(parsed.text || parsed.subtype || 'unknown').slice(0, 800));
  return {
    sessionId: parsed.sessionId || task.session || null,
    text: parsed.text,
    meta: {
      transport: 'workbuddy-cli',
      json: true,
      subtype: parsed.subtype,
      durationMs: parsed.durationMs,
      durationApiMs: parsed.durationApiMs,
      numTurns: parsed.numTurns,
      totalCostUsd: parsed.totalCostUsd,
      usage: parsed.usage,
      permissionDenials: parsed.permissionDenials,
      uuid: parsed.uuid,
      stderr: stderrTail,
    },
  };
}

// ---------------------------------------------------------------- workbuddy-desktop (local bridge)

// WorkBuddy 5.13.2 has no public API to drive desktop sessions. It can expose
// the bridge described in docs/WORKBUDDY.md (loopback HTTP + bearer token):
// endpoint file ~/.workbuddy/bridge/endpoint.json = {url, token}.
function workbuddyBridge(a) {
  let url = a.url || a.baseUrl || '';
  let token = a.token || '';
  const endpointFile = a.endpointFile || path.join(os.homedir(), '.workbuddy', 'bridge', 'endpoint.json');
  if (!url) {
    let endpoint = null;
    try {
      endpoint = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
    } catch (e) {
      throw new Error(`workbuddy-desktop: bridge endpoint file unreadable (${endpointFile}): ${e.message}`);
    }
    url = endpoint?.url || endpoint?.baseUrl || '';
    token = token || endpoint?.token || '';
  }
  if (!url) throw new Error('workbuddy-desktop: bridge url is not configured (set agents.<name>.url or the endpoint file)');
  let u;
  try {
    u = new URL(String(url));
  } catch {
    throw new Error('workbuddy-desktop: invalid bridge url');
  }
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) {
    throw new Error('workbuddy-desktop: bridge url must be loopback (127.0.0.1/localhost/::1)');
  }
  if (!token) throw new Error('workbuddy-desktop: bridge token is missing (endpoint file or agents.<name>.token)');
  return { url: String(url).replace(/\/+$/, ''), token, headers: { authorization: `Bearer ${token}` } };
}

function toEpochMs(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    if (/^-?\d+$/.test(v.trim())) return Number(v);
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

async function workbuddyDesktopSessions(a, limit = 20) {
  const n = Math.min(Math.max(Number(limit) || 20, 1), 200);
  const bridge = workbuddyBridge(a);
  let res;
  try {
    res = await jfetch(`${bridge.url}/sessions?limit=${n}`, { headers: bridge.headers, timeoutMs: 15000 });
  } catch (e) {
    throw new Error('workbuddy-desktop: ' + String(e?.message || e));
  }
  const rows = Array.isArray(res) ? res : Array.isArray(res?.sessions) ? res.sessions : [];
  return rows
    .slice(0, n)
    .map((s) => ({
      id: String(s.id ?? s.sessionId ?? ''),
      title: s.title ?? null,
      cwd: s.cwd ?? null,
      createdAt: toEpochMs(s.createdAt),
      updatedAt: toEpochMs(s.updatedAt),
      running: Boolean(s.running),
    }))
    .filter((s) => s.id);
}

async function workbuddyDesktopSend(a, task) {
  const bridge = workbuddyBridge(a);
  let sessionId = task.session ? String(task.session) : null;
  if (!sessionId) {
    const body = {};
    const cwd = task.cwd || a.cwd;
    if (cwd) body.cwd = cwd;
    if (task.model || a.model) body.model = task.model || a.model;
    if (a.mode) body.mode = a.mode;
    let created;
    try {
      created = await jfetch(`${bridge.url}/sessions`, { method: 'POST', headers: bridge.headers, timeoutMs: 30000, body });
    } catch (e) {
      throw new Error('workbuddy-desktop: ' + String(e?.message || e));
    }
    sessionId = created?.sessionId || created?.id || created?.data?.sessionId || created?.data?.id || null;
    if (!sessionId) throw new Error('workbuddy-desktop: bridge /sessions returned no sessionId');
    sessionId = String(sessionId);
  }
  const timeoutMs = Math.max(1000, Number(task.timeoutMs) || DEFAULT_TIMEOUT);
  let res;
  try {
    res = await jfetch(`${bridge.url}/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      headers: bridge.headers,
      timeoutMs: timeoutMs + 15000,
      body: { text: String(task.message), wait: true, timeoutMs },
    });
  } catch (e) {
    throw new Error('workbuddy-desktop: ' + String(e?.message || e));
  }
  if (res && res.error) throw new Error('workbuddy-desktop: ' + String(res.error).slice(0, 800));
  const status = res && res.status ? String(res.status) : null;
  if (status && ['error', 'failed', 'cancelled', 'canceled'].includes(status.toLowerCase())) {
    throw new Error('workbuddy-desktop: ' + String(res?.text || res?.error || status).slice(0, 800));
  }
  let text;
  if (typeof res === 'string') text = res;
  else if (res && typeof res.text === 'string') text = res.text;
  else if (res && typeof res.result === 'string') text = res.result;
  else if (res && res.result && typeof res.result.text === 'string') text = res.result.text;
  else if (res && typeof res.content?.markdown === 'string') text = res.content.markdown;
  else if (res && typeof res.message === 'string') text = res.message;
  if (typeof text !== 'string') throw new Error('workbuddy-desktop: bridge returned no text');
  return {
    sessionId: String(res?.sessionId || res?.session_id || sessionId),
    text,
    meta: {
      ...(res && typeof res.meta === 'object' && res.meta ? res.meta : {}),
      transport: 'workbuddy-desktop-bridge',
      bridgeStatus: status,
    },
  };
}

// ---------------------------------------------------------------- WorkBuddy desktop bridge supervisor
//
// agent-mesh 0.5.0 起自带 WorkBuddy 真桌面会话桥（workbuddy-bridge.mjs）。
// 当 agents 中配置了 workbuddy-desktop（未显式指定外部 url/token，且未关闭自动启动）时，
// 网关负责把包内桥作为子进程拉起，网关退出/重载时停止；无需用户另开 start-bridge.cmd。
//  - 若 endpoint 文件指向的桥已健康运行（例如用户手动启动的外部桥），直接复用，不重复启动；
//    之后外部桥若退出，网关会自动启动自带的桥接管。
//  - 桥启动失败（WorkBuddy 桌面未安装/未登录/未运行等）只记日志并按退避重试，不影响网关与其它 agent。
//  - 开关：顶层 workbuddyBridge.autoStart（默认 true）；节点 bridgeAutoStart:false 或显式
//    url/baseUrl/token 时不自动启动；顶层 workbuddyBridge.nodePath / versionsDir / script、
//    节点 versionsDir / bridgeNodePath / bridgeCwd 可覆盖。
//  - 依赖 WorkBuddy 内置端云远程控制通道（edge-sync + channel-sdk，非公开 OpenAPI），大版本升级需跟进。

const WB_BRIDGE_DEFAULT_ENDPOINT = path.join(os.homedir(), '.workbuddy', 'bridge', 'endpoint.json');
const WB_BRIDGE_DEFAULT_SCRIPT = process.env.AGENT_MESH_WB_BRIDGE_SCRIPT || path.join(ROOT, 'workbuddy-bridge.mjs');
const wbBridges = new Map(); // resolved endpointFile -> state
let wbBridgeTicker = null;
let wbBridgeTicking = false;

function readTextFileSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function workbuddyBridgeTargets() {
  const globalCfg = cfg.workbuddyBridge && typeof cfg.workbuddyBridge === 'object' ? cfg.workbuddyBridge : {};
  if (globalCfg.autoStart === false) return [];
  const targets = new Map();
  for (const [id, a] of Object.entries(cfg.agents || {})) {
    if (!a || a.type !== 'workbuddy-desktop') continue;
    if (a.bridgeAutoStart === false) continue;
    if (a.url || a.baseUrl || a.token) continue; // 显式外部桥，不自动启动
    const endpointFile = a.endpointFile || WB_BRIDGE_DEFAULT_ENDPOINT;
    const key = path.resolve(endpointFile);
    if (targets.has(key)) continue;
    targets.set(key, {
      id,
      endpointFile,
      cwd: a.bridgeCwd || a.cwd,
      versionsDir: a.versionsDir || globalCfg.versionsDir,
      nodePath: a.bridgeNodePath || globalCfg.nodePath,
      script: globalCfg.script || WB_BRIDGE_DEFAULT_SCRIPT,
    });
  }
  return [...targets.values()];
}

async function probeWorkbuddyBridge(endpointFile, timeoutMs = 1500) {
  try {
    const ep = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
    const url = String(ep?.url || ep?.baseUrl || '').replace(/\/+$/, '');
    if (!url) return null;
    const u = new URL(url);
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url + '/health', { signal: ctrl.signal });
      if (!r.ok) return null;
      const j = await r.json().catch(() => null);
      return j && j.ok === true ? { url, token: ep.token || null } : null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

function removeManagedWorkbuddyEndpoint(st) {
  try {
    const curRaw = readTextFileSafe(st.target.endpointFile);
    if (curRaw === null || curRaw === st.prevRaw) return;
    let cur = null;
    try {
      cur = JSON.parse(curRaw);
    } catch {
      /* corrupt: only remove when it was written by our bridge */
    }
    if (st.token && cur && cur.token !== st.token) return; // 已被别的桥覆盖
    if (st.token && !cur) return;
    fs.unlinkSync(st.target.endpointFile);
  } catch {
    /* ignore */
  }
}

function stopWorkbuddyBridges() {
  if (wbBridgeTicker) {
    clearInterval(wbBridgeTicker);
    wbBridgeTicker = null;
  }
  for (const st of wbBridges.values()) {
    st.stopping = true;
    const child = st.child;
    st.child = null;
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    removeManagedWorkbuddyEndpoint(st);
  }
  wbBridges.clear();
}

function scheduleWorkbuddyBridgeRetry(st, reason) {
  st.healthOk = false;
  st.reusing = false;
  st.spawnAt = 0;
  st.failures = (st.failures || 0) + 1;
  st.backoffMs = st.backoffMs > 0 ? Math.min(st.backoffMs * 2, 60000) : 5000;
  st.retryAt = Date.now() + st.backoffMs;
  if (!st.stopping) {
    log(`WorkBuddy desktop bridge not available (${reason}); retry in ${Math.round(st.backoffMs / 1000)}s`);
  }
}

function spawnWorkbuddyBridge(st) {
  const t = st.target;
  const env = { ...process.env };
  if (t.versionsDir) env.WORKBUDDY_VERSIONS_DIR = t.versionsDir;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const exe = t.nodePath || process.execPath;
  const args = [t.script, '--port', '0', '--endpoint-file', t.endpointFile, '--parent-pid', String(process.pid)];
  if (t.cwd) args.push('--cwd', t.cwd);
  if (t.versionsDir) args.push('--versions-dir', t.versionsDir);
  st.starting = true;
  st.healthOk = false;
  st.reusing = false;
  st.spawnAt = Date.now();
  st.token = null;
  let child;
  try {
    child = spawn(exe, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    st.starting = false;
    scheduleWorkbuddyBridgeRetry(st, 'spawn failed: ' + e.message);
    return;
  }
  st.child = child;
  log('starting bundled WorkBuddy desktop bridge: endpoint=' + t.endpointFile + ' cwd=' + (t.cwd || '(home)'));
  const pipe = (stream, label) => {
    if (!stream) return;
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.trim()) log(`[${label}] ${line}`);
      }
    });
    stream.on('end', () => {
      if (buf.trim()) log(`[${label}] ${buf.trim()}`);
    });
  };
  pipe(child.stdout, 'workbuddy-bridge');
  pipe(child.stderr, 'workbuddy-bridge');
  child.on('error', (e) => {
    if (st.child === child) st.child = null;
    st.starting = false;
    if (!st.stopping) scheduleWorkbuddyBridgeRetry(st, 'bridge error: ' + (e?.message || e));
  });
  child.on('exit', (code, signal) => {
    if (st.child === child) st.child = null;
    st.starting = false;
    if (st.stopping) return;
    const before = st.token;
    removeManagedWorkbuddyEndpoint(st);
    st.token = null;
    void before;
    scheduleWorkbuddyBridgeRetry(st, `bridge exited code=${code ?? 'null'} signal=${signal || 'none'}`);
  });
}

async function tickWorkbuddyBridges() {
  if (wbBridgeTicking) return;
  wbBridgeTicking = true;
  try {
    for (const st of wbBridges.values()) {
      if (st.stopping) continue;
      const child = st.child;
      const childAlive = Boolean(child && child.exitCode === null);
      if (childAlive) {
        if (st.healthOk) continue;
        if (Date.now() - st.spawnAt > 90000) {
          log('bundled WorkBuddy desktop bridge did not become ready in 90s; restarting');
          try {
            child.kill();
          } catch {
            /* ignore */
          }
          continue;
        }
        // 只认自己桥写出的 endpoint（内容与启动前不同且健康），避免误把外部桥当成本进程的
        const rawNow = readTextFileSafe(st.target.endpointFile);
        if (rawNow === null || rawNow === st.prevRaw) continue;
        const h = await probeWorkbuddyBridge(st.target.endpointFile);
        if (h) {
          st.healthOk = true;
          st.backoffMs = 0;
          st.retryAt = 0;
          st.failures = 0;
          st.token = h.token;
          log(`bundled WorkBuddy desktop bridge ready at ${h.url}`);
        }
        continue;
      }
      if (st.starting) {
        st.starting = false; // spawn threw asynchronously; retry gate below decides
      }
      if (Date.now() < st.retryAt) continue;
      const existing = await probeWorkbuddyBridge(st.target.endpointFile);
      if (existing) {
        st.healthOk = true;
        if (!st.reusing) {
          st.reusing = true;
          log(`reusing existing WorkBuddy desktop bridge at ${existing.url}`);
        }
        continue;
      }
      spawnWorkbuddyBridge(st);
    }
  } finally {
    wbBridgeTicking = false;
  }
}

function startWorkbuddyBridgeSupervisor() {
  const targets = workbuddyBridgeTargets();
  if (!targets.length) return;
  for (const t of targets) {
    const key = path.resolve(t.endpointFile);
    wbBridges.set(key, {
      target: t,
      child: null,
      starting: false,
      stopping: false,
      healthOk: false,
      reusing: false,
      token: null,
      prevRaw: readTextFileSafe(t.endpointFile),
      backoffMs: 0,
      retryAt: 0,
      failures: 0,
      spawnAt: 0,
    });
  }
  log('WorkBuddy desktop bridge auto-start enabled: ' + targets.map((t) => t.endpointFile).join(', '));
  tickWorkbuddyBridges();
  wbBridgeTicker = setInterval(tickWorkbuddyBridges, 1500);
  wbBridgeTicker.unref?.();
}

// ---------------------------------------------------------------- antigravity (CLI: agy headless)

function antigravityTail(s, n = 800) {
  const t = String(s || '');
  return t.length > n ? t.slice(-n) : t;
}

function antigravityCliCommand(a) {
  if (a.command) return a.command;
  const fromEnv = process.env.AGY_CLI_PATH || process.env.AGY_EXE;
  if (fromEnv) return fromEnv;
  const local = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
  if (process.env.LOCALAPPDATA && fs.existsSync(local)) return local;
  return 'agy';
}

// Run agy with stdout read line-by-line. stream-json step_update events can carry
// entire tool outputs, so we must not accumulate the whole stdout in memory.
function runAgyStream(cmd, args, { cwd, timeoutMs = DEFAULT_TIMEOUT, env, stdin, onLine, task } = {}) {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(cmd, args, {
        cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
        env: { ...process.env, ...(env || {}) },
        windowsHide: true,
        // POSIX: own process group so cancel can kill this task's whole tree.
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      return resolve({ code: -1, stderr: String(e.message || e) });
    }
    trackTaskChild(task, p);
    let err = '';
    let buf = '';
    let settled = false;
    let timer = null;
    const finish = (code, extra = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stderr: err + extra });
    };
    const flushLine = (line) => {
      const s = String(line).replace(/\r$/, '');
      if (!s.trim()) return;
      try {
        onLine?.(s);
      } catch {
        /* parser errors belong to the caller */
      }
    };
    p.stdin?.on('error', () => {});
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        flushLine(line);
      }
      if (buf.length > 4 * 1024 * 1024) {
        buf = '';
        err += '\n[gateway] dropped oversized stdout line';
      }
    });
    p.stderr.on('data', (d) => {
      err += d;
      if (err.length > 32768) err = err.slice(-16384);
    });
    p.on('error', (e) => finish(-1, '\n[gateway] spawn error: ' + e.message));
    p.on('close', (code) => {
      if (buf.trim()) flushLine(buf);
      buf = '';
      finish(code ?? -1);
    });
    if (Number(timeoutMs) > 0) {
      timer = setTimeout(() => {
        killProcessTree(p);
        finish(-1, '\n[gateway] timeout after ' + timeoutMs + 'ms');
      }, timeoutMs);
    }
    try {
      if (stdin !== undefined) p.stdin.write(String(stdin));
      p.stdin.end();
    } catch {}
  });
}

async function antigravitySend(a, task) {
  const timeoutMs = Math.max(1000, Number(task.timeoutMs) || Number(a.timeoutMs) || DEFAULT_TIMEOUT);
  // Give the CLI its own (slightly smaller) deadline so it can emit a structured
  // ERROR result instead of being killed by the gateway timer.
  const cliGraceMs = Math.min(5000, Math.max(100, Math.floor(timeoutMs * 0.1)));
  const cliTimeoutMs = Math.max(500, timeoutMs - cliGraceMs);
  const args = [];
  if (Array.isArray(a.commandArgs)) args.push(...a.commandArgs.map(String));
  args.push('--input-format', 'stream-json', '--output-format', 'stream-json');
  if (task.session) args.push('--conversation', String(task.session));
  const model = task.model || a.model;
  if (model) args.push('--model', String(model));
  if (a.effort) args.push('--effort', String(a.effort));
  if (a.agent) args.push('--agent', String(a.agent));
  if (a.mode) args.push('--mode', String(a.mode));
  if (a.sandbox === true) args.push('--sandbox');
  if (a.skipPermissions === true) args.push('--dangerously-skip-permissions');
  if (a.disableSlashCommands !== false) args.push('--disable-slash-commands');
  args.push('--print-timeout', `${Math.max(1, Math.floor(cliTimeoutMs / 1000))}s`);
  const cwd = task.cwd || a.cwd;
  const stdin = JSON.stringify({ event: 'user', message: { content: String(task.message) } }) + '\n';
  let result = null;
  let events = 0;
  let parseErrors = 0;
  const r = await runAgyStream(antigravityCliCommand(a), args, {
    cwd,
    timeoutMs,
    stdin,
    task,
    onLine(line) {
      events += 1;
      let ev = null;
      try {
        ev = JSON.parse(line);
      } catch {
        parseErrors += 1;
        return;
      }
      if (ev && ev.event === 'result' && ev.result && typeof ev.result === 'object') result = ev.result;
    },
  });
  if (!result) {
    throw new Error(
      `antigravity CLI returned no result event (exit ${r.code})${r.stderr ? ': ' + antigravityTail(r.stderr) : ''}`,
    );
  }
  // agy can exit 0 with result.status ERROR (invalid model, 503, print timeout
  // partial output...). Only SUCCESS is a success.
  if (r.code !== 0 || result.status !== 'SUCCESS') {
    const detail = result.error || antigravityTail(r.stderr) || `exit ${r.code}`;
    throw new Error(`antigravity ${result.status || 'FAILED'} (exit ${r.code}): ${detail}`);
  }
  return {
    sessionId: result.conversation_id || task.session || null,
    text: String(result.response ?? '').trim(),
    meta: {
      transport: 'agy-cli',
      status: result.status,
      durationSeconds: result.duration_seconds ?? null,
      numTurns: result.num_turns ?? null,
      usage: result.usage || null,
      structuredOutput: result.structured_output ?? null,
      events,
      parseErrors,
      stderr: antigravityTail(r.stderr, 2000),
    },
  };
}

// ---------------------------------------------------------------- antigravity (desktop App via sidecar bridge)

const ANTIGRAVITY_APP_DATA = path.join(os.homedir(), '.gemini', 'antigravity');

function antigravityStep(r) {
  const n = Number(r?.step_index);
  return Number.isFinite(n) ? n : -1;
}

function antigravityMaxStep(rows) {
  let m = -1;
  for (const r of rows) m = Math.max(m, antigravityStep(r));
  return m;
}

function antigravityTranscriptRows(appDataDir, conversationId) {
  const file = path.join(appDataDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* a partially written trailing line is normal while a turn is running */
    }
  }
  return rows;
}

function antigravityFindUserStep(rows, baselineStep) {
  for (const r of rows) {
    if (
      antigravityStep(r) > baselineStep &&
      r.source === 'USER_EXPLICIT' &&
      r.type === 'USER_INPUT' &&
      (r.status === undefined || r.status === 'DONE')
    ) {
      return antigravityStep(r);
    }
  }
  return null;
}

function antigravityFinalReply(rows, userStep) {
  const cands = rows
    .filter(
      (r) =>
        antigravityStep(r) > userStep &&
        r.source === 'MODEL' &&
        r.type === 'PLANNER_RESPONSE' &&
        (r.status === 'DONE' || r.status === undefined),
    )
    .sort((x, y) => antigravityStep(x) - antigravityStep(y));
  for (let i = cands.length - 1; i >= 0; i -= 1) {
    if (typeof cands[i].content === 'string' && cands[i].content.trim()) return cands[i];
  }
  return null;
}

function antigravityBridgeFile(a) {
  return (
    a.bridgeFile ||
    path.join(ANTIGRAVITY_APP_DATA, 'sidecar_data', 'agent-mesh-bridge', 'data', 'bridge.json')
  );
}

function antigravityBridgeInfo(a) {
  const file = antigravityBridgeFile(a);
  let info;
  try {
    info = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(
      `antigravity-desktop: 本地 sidecar 桥未就绪（${file}: ${e.message}）。` +
        '确认 Antigravity 桌面 App 正在运行，且 Automations 里的 agent-mesh-bridge 已启用。',
    );
  }
  if (!info?.port || !info?.token) throw new Error(`antigravity-desktop: sidecar 桥信息无效（${file}）`);
  return info;
}

async function antigravityBridgeRequest(a, pathname, { body, timeoutMs = 15000 } = {}) {
  const info = antigravityBridgeInfo(a);
  let r;
  try {
    r = await fetch(`http://127.0.0.1:${info.port}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-mesh-bridge-token': String(info.token) },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`antigravity-desktop: 调用本地 sidecar 桥失败（127.0.0.1:${info.port}${pathname}）：${e.message}`);
  }
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!r.ok || json?.ok === false) {
    throw new Error(`antigravity-desktop 桥 ${pathname} HTTP ${r.status}: ${json?.error || text.slice(0, 400)}`);
  }
  return json || {};
}

async function antigravityDesktopSessions(a, limit) {
  const data = await antigravityBridgeRequest(a, '/conversations/list', {
    body: { limit: Math.min(Math.max(Number(limit) || 20, 1), 100) },
  });
  const list = Array.isArray(data.conversations) ? data.conversations : [];
  return list.map((c) => ({
    id: c.id,
    title: c.annotations?.title || c.state?.summary || '',
    created: c.metadata?.createTime || null,
    updated: c.state?.updateTime || null,
    runState: c.state?.runState || null,
    projectId: c.metadata?.projectId || null,
  }));
}

async function antigravityDesktopSend(a, task) {
  const timeoutMs = Math.max(1000, Number(task.timeoutMs) || Number(a.timeoutMs) || DEFAULT_TIMEOUT);
  const deadline = Date.now() + timeoutMs;
  const appDataDir = a.appDataDir || ANTIGRAVITY_APP_DATA;
  const maxChars = Number(a.maxMessageChars) || 24000;
  const message = String(task.message);
  if (message.length > maxChars) {
    throw new Error(
      `antigravity-desktop: 消息长度 ${message.length} 字符超过上限 ${maxChars}（agentapi 走 Windows 命令行）；` +
        '请缩短内容；CLI 适配器 antigravity 用 stdin，无此限制',
    );
  }
  if (message.trimStart().startsWith('-')) {
    throw new Error('antigravity-desktop: 消息以 "-" 开头会被 agentapi 当成参数，请调整开头后再发');
  }
  const model = task.model || a.model || null;
  let sessionId = task.session ? String(task.session) : null;
  let baselineStep = -1;

  if (sessionId) {
    const got = await antigravityBridgeRequest(a, '/conversations/get', { body: { conversationId: sessionId } });
    const conv = got.conversation;
    if (!conv) throw new Error(`antigravity-desktop: 会话 ${sessionId} 不存在`);
    const runState = conv?.state?.runState;
    if (runState !== 'RUN_STATE_IDLE') {
      throw new Error(
        `antigravity-desktop: 会话 ${sessionId} 现在是 ${runState || '未知状态'}，不到空闲；本次没有发送消息，请等它跑完再派`,
      );
    }
    baselineStep = antigravityMaxStep(antigravityTranscriptRows(appDataDir, sessionId));
    await antigravityBridgeRequest(a, '/send-user', {
      body: { conversationId: sessionId, message, ...(model ? { model } : {}) },
    });
  } else {
    const titlePrefix = a.titlePrefix !== undefined ? String(a.titlePrefix) : 'mesh: ';
    const title = titlePrefix + message.replace(/\s+/g, ' ').slice(0, 60);
    const created = await antigravityBridgeRequest(a, '/conversations/create', {
      body: {
        model: model || a.defaultModel || 'flash',
        title,
        prompt: [{ text: message }],
        ...(a.projectId ? { projectId: a.projectId } : {}),
        ...(a.environmentId ? { environmentId: a.environmentId } : {}),
        ...(a.tags ? { tags: a.tags } : {}),
      },
      timeoutMs: Math.min(timeoutMs, 60000),
    });
    const conv = created.conversation;
    sessionId = conv?.id;
    if (!sessionId) throw new Error('antigravity-desktop: CreateConversation 没有返回 conversation id');
    baselineStep = -1;
  }

  let lastState = null;
  for (;;) {
    const got = await antigravityBridgeRequest(a, '/conversations/get', { body: { conversationId: sessionId } });
    lastState = got.conversation?.state?.runState || null;
    const rows = antigravityTranscriptRows(appDataDir, sessionId);
    const userStep = antigravityFindUserStep(rows, baselineStep);
    if (lastState === 'RUN_STATE_IDLE' && userStep !== null) {
      const reply = antigravityFinalReply(rows, userStep);
      if (reply) {
        // settle: the state must still be IDLE and no new step may have landed
        await sleep(300);
        const again = await antigravityBridgeRequest(a, '/conversations/get', { body: { conversationId: sessionId } });
        const rows2 = antigravityTranscriptRows(appDataDir, sessionId);
        const userStep2 = antigravityFindUserStep(rows2, baselineStep);
        const reply2 = userStep2 !== null ? antigravityFinalReply(rows2, userStep2) : null;
        if (
          again?.conversation?.state?.runState === 'RUN_STATE_IDLE' &&
          reply2 &&
          antigravityMaxStep(rows2) === antigravityMaxStep(rows)
        ) {
          return {
            sessionId,
            text: String(reply2.content).trim(),
            meta: {
              transport: 'antigravity-desktop',
              role: 'USER_INPUT',
              userStep: userStep2,
              replyStep: antigravityStep(reply2),
              model: reply2.model || null,
              runState: 'RUN_STATE_IDLE',
              usage: {
                inputTokens: reply2.input_tokens ?? null,
                cacheReadTokens: reply2.cache_read_tokens ?? null,
                outputTokens: reply2.output_tokens ?? null,
              },
              toolCalls: Array.isArray(reply2.tool_calls) ? reply2.tool_calls.length : 0,
            },
          };
        }
        continue;
      }
    }
    if (Date.now() > deadline) {
      throw new Error(
        `antigravity-desktop: 等回复超时（${timeoutMs}ms），会话 ${sessionId} state=${lastState}；` +
          '注意这一轮可能仍在运行（没有取消接口）',
      );
    }
    await sleep(1000);
  }
}

const ADAPTERS = {
  opencode: opencodeSend,
  hermes: hermesSend,
  codex: codexSend,
  dsh: dshSend,
  antigravity: antigravitySend,
  'antigravity-desktop': antigravityDesktopSend,
  workbuddy: workbuddySend,
  'workbuddy-desktop': workbuddyDesktopSend,
};

// ---------------------------------------------------------------- dispatch

function splitAgentId(id) {
  const s = String(id || '');
  const i = s.indexOf('/');
  if (i < 0) return { remote: null, agent: s };
  return { remote: s.slice(0, i), agent: s.slice(i + 1) };
}

function markTaskCancelled(task) {
  const now = Date.now();
  const ts = new Date(now).toISOString();
  task.status = 'cancelled';
  task.cancelledAt = ts;
  task.cancelReason = task.cancelReason || 'user';
  task.finishedAt = ts;
  task.durationMs = task.startedAt ? Math.max(0, now - Date.parse(task.startedAt)) : null;
  task.result = null;
  task.error = null;
  saveTask(task);
}

async function dispatchTask(task) {
  task.status = 'running';
  task.startedAt = nowIso();
  task.cancelledAt = null;
  task.cancelReason = null;
  saveTask(task);
  log('task start', task.id, task.agent);
  const rt = { children: new Set() };
  taskRuntime.set(task.id, rt);
  try {
    const { remote, agent } = splitAgentId(task.agent);
    if (remote) {
      await forwardRemote(task, remote, agent);
      if (task.status !== 'cancelled') task.status = 'done';
    } else {
      const a = cfg.agents?.[agent];
      if (!a) throw new Error(`unknown agent "${agent}"`);
      const run = ADAPTERS[a.type];
      if (!run) throw new Error(`unsupported agent type "${a.type}" for "${agent}"`);
      const out = await run(a, task);
      if (task.status !== 'cancelled') {
        task.result = out;
        if (out?.sessionId) task.session = out.sessionId;
        task.status = 'done';
      }
    }
  } catch (e) {
    if (task.status !== 'cancelled') {
      task.status = 'error';
      task.error = String(e?.message || e);
      log('task error', task.id, task.error);
    }
  } finally {
    if (task.status === 'cancelled') {
      if (!task.finishedAt) {
        const now = Date.now();
        task.finishedAt = new Date(now).toISOString();
        task.durationMs = task.startedAt ? Math.max(0, now - Date.parse(task.startedAt)) : null;
      }
    } else {
      task.finishedAt = nowIso();
      task.durationMs = task.startedAt ? Date.now() - Date.parse(task.startedAt) : null;
    }
    saveTask(task);
    if (taskRuntime.get(task.id) === rt) taskRuntime.delete(task.id);
    log('task finish', task.id, task.status, task.durationMs + 'ms');
  }
}

async function forwardRemote(task, remoteName, remoteAgent) {
  const r = cfg.remotes?.[remoteName];
  if (!r) throw new Error(`unknown remote "${remoteName}" (configured: ${Object.keys(cfg.remotes || {}).join(', ') || 'none'})`);
  const headers = r.token ? { authorization: `Bearer ${r.token}` } : {};
  const created = await jfetch(`${r.url.replace(/\/+$/, '')}/send`, {
    method: 'POST',
    headers,
    timeoutMs: 30000,
    body: {
      agent: remoteAgent,
      from: task.from || undefined,
      message: task.message,
      session: task.session || undefined,
      cwd: task.cwd || undefined,
      model: task.model || undefined,
      timeoutMs: task.timeoutMs,
    },
  });
  const rid = created?.taskId;
  if (!rid) throw new Error('remote returned no taskId');
  task.remoteTaskId = rid;
  saveTask(task);
  const deadline = Date.now() + (task.timeoutMs || DEFAULT_TIMEOUT) + 60000;
  for (;;) {
    await sleep(1500);
    const rt = await jfetch(`${r.url.replace(/\/+$/, '')}/tasks/${encodeURIComponent(rid)}`, {
      headers,
      timeoutMs: 20000,
    });
    if (rt.status === 'done') {
      task.result = rt.result;
      if (rt.result?.sessionId) task.session = rt.result.sessionId;
      task.status = 'done';
      return;
    }
    if (rt.status === 'error' || rt.status === 'cancelled') {
      throw new Error(`remote task ${rt.status}: ${rt.error || ''}`);
    }
    if (Date.now() > deadline) throw new Error('remote task polling timed out');
  }
}

async function probeRemote(name, r) {
  try {
    const started = Date.now();
    const h = await jfetch(`${r.url.replace(/\/+$/, '')}/health`, {
      headers: r.token ? { authorization: `Bearer ${r.token}` } : {},
      timeoutMs: 3000,
    });
    return { id: name, url: r.url, online: true, machine: h.machine, rttMs: Date.now() - started, agents: h.agents || null };
  } catch (e) {
    return { id: name, url: r.url, online: false, error: String(e?.message || e) };
  }
}

// ---------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  try {
    if (p === '/health') {
      return sendJson(res, 200, {
        ok: true,
        machine: MACHINE,
        version: VERSION,
        ipc: IPC_DSH,
        managedBy: process.env.AGENT_MESH_MANAGED_BY || null,
        uptimeSec: Math.floor((Date.now() - START_AT) / 1000),
        agents: Object.keys(cfg.agents || {}),
        remotes: Object.keys(cfg.remotes || {}),
      });
    }

    // ---- 看板（浏览器直接打开；?token= 鉴权） ----
    if (p === '/dashboard' && req.method === 'GET') {
      if (!webAuthorized(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
      try {
        const html = fs.readFileSync(DASHBOARD_FILE, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html),
          'cache-control': 'no-store',
        });
        return res.end(html);
      } catch (e) {
        return sendJson(res, 500, { error: 'dashboard.html 读取失败: ' + e.message });
      }
    }

    if (p === '/dashboard/data' && req.method === 'GET') {
      if (!webAuthorized(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
      const limit = Math.min(Number(url.searchParams.get('limit') || 200) || 200, 1000);
      return sendJson(res, 200, {
        machine: MACHINE,
        generatedAt: nowIso(),
        tasks: readAllTasks(limit).map(publicTask),
      });
    }

    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });

    if (p === '/agents' && req.method === 'GET') {
      const local = Object.entries(cfg.agents || {}).map(([id, a]) => ({
        id,
        type: a.type,
        cwd: a.cwd || null,
        model: a.model || null,
      }));
      const remotes = await Promise.all(
        Object.entries(cfg.remotes || {}).map(([n, r]) => probeRemote(n, r)),
      );
      return sendJson(res, 200, { machine: MACHINE, agents: local, remotes });
    }

    const sessMatch = p.match(/^\/agents\/([^/]+)\/sessions$/);
    if (sessMatch && req.method === 'GET') {
      const id = decodeURIComponent(sessMatch[1]);
      const a = cfg.agents?.[id];
      if (!a) return sendJson(res, 404, { error: `unknown agent "${id}"` });
      const limit = Number(url.searchParams.get('limit') || 20);
      if (a.type === 'dsh') {
        const listed = await dshSessions(a, limit);
        return sendJson(res, 200, {
          agent: id,
          supported: listed.supported,
          sessions: listed.sessions,
          ...(listed.note ? { note: listed.note } : {}),
        });
      }
      if (a.type === 'opencode') {
        return sendJson(res, 200, { agent: id, supported: true, sessions: await opencodeSessions(a, limit) });
      }
      if (a.type === 'antigravity-desktop') {
        return sendJson(res, 200, { agent: id, supported: true, sessions: await antigravityDesktopSessions(a, limit) });
      }
      if (a.type === 'workbuddy-desktop') {
        return sendJson(res, 200, { agent: id, supported: true, sessions: await workbuddyDesktopSessions(a, limit) });
      }
      return sendJson(res, 200, { agent: id, supported: false, sessions: [], note: `session listing not implemented for ${a.type}` });
    }

    if (p === '/send' && req.method === 'POST') {
      const body = await readBody(req);
      const agent = String(body.agent || '').trim();
      const message = String(body.message || '').trim();
      if (!agent) return sendJson(res, 400, { error: 'agent is required' });
      if (!message) return sendJson(res, 400, { error: 'message is required' });
      const { remote, agent: localAgent } = splitAgentId(agent);
      if (!remote && !cfg.agents?.[localAgent]) {
        return sendJson(res, 404, { error: `unknown agent "${agent}"`, known: Object.keys(cfg.agents || {}) });
      }
      if (remote && !cfg.remotes?.[remote]) {
        return sendJson(res, 404, { error: `unknown remote "${remote}"`, known: Object.keys(cfg.remotes || {}) });
      }
      const task = {
        id: newTaskId(),
        agent,
        from: body.from ? String(body.from) : null,
        message,
        session: body.session ? String(body.session) : null,
        waitTurn: typeof body.waitTurn === 'boolean' ? body.waitTurn : null,
        cwd: body.cwd ? String(body.cwd) : null,
        model: body.model || null,
        timeoutMs: Number(body.timeoutMs || DEFAULT_TIMEOUT),
        status: 'queued',
        createdAt: nowIso(),
      };
      tasks.set(task.id, task);
      saveTask(task);
      dispatchTask(task);
      return sendJson(res, 202, { taskId: task.id, agent, status: 'queued' });
    }

    if (p === '/tasks' && req.method === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 20), 200);
      const agent = url.searchParams.get('agent');
      let list = [...tasks.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      if (agent) list = list.filter((t) => t.agent === agent);
      return sendJson(res, 200, { tasks: list.slice(0, limit).map(publicTask) });
    }

    const cancelMatch = p.match(/^\/tasks\/([^/]+)\/cancel$/);
    if (cancelMatch && req.method === 'POST') {
      const id = decodeURIComponent(cancelMatch[1]);
      const t = tasks.get(id);
      if (!t) {
        const f = path.join(TASKS_DIR, id + '.json');
        let disk = null;
        try {
          if (fs.existsSync(f)) disk = JSON.parse(fs.readFileSync(f, 'utf8'));
        } catch {
          /* ignore corrupt */
        }
        if (!disk) return sendJson(res, 404, { error: 'task not found' });
        if (disk.status === 'cancelled') return sendJson(res, 200, publicTask(disk));
        return sendJson(res, 409, {
          error: 'not_cancellable',
          taskId: id,
          status: disk.status || null,
          message: 'task is not running in this gateway process',
        });
      }
      if (t.status === 'cancelled') return sendJson(res, 200, publicTask(t));
      if (t.status !== 'running') {
        return sendJson(res, 409, {
          error: 'not_cancellable',
          taskId: id,
          status: t.status,
          message: 'task is already ' + t.status,
        });
      }
      const rt = taskRuntime.get(id);
      const children = rt && rt.children ? [...rt.children] : [];
      if (!children.length) {
        return sendJson(res, 409, {
          error: 'not_cancellable',
          taskId: id,
          status: t.status,
          message: 'only running headless tasks started as child processes by agent-mesh can be cancelled',
        });
      }
      markTaskCancelled(t);
      for (const child of children) killProcessTree(child);
      log('task cancel', id, 'children=' + children.map((c) => c.pid).join(','));
      return sendJson(res, 200, publicTask(t));
    }

    const taskMatch = p.match(/^\/tasks\/([^/]+)$/);
    if (taskMatch && req.method === 'GET') {
      const id = decodeURIComponent(taskMatch[1]);
      const t = tasks.get(id);
      if (!t) {
        const f = path.join(TASKS_DIR, id + '.json');
        if (fs.existsSync(f)) {
          const disk = JSON.parse(fs.readFileSync(f, 'utf8'));
          return sendJson(res, 200, publicTask(disk));
        }
        return sendJson(res, 404, { error: 'task not found' });
      }
      return sendJson(res, 200, publicTask(t));
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    log('request error', req.method, p, e.message);
    return sendJson(res, 500, { error: String(e?.message || e) });
  }
});

loadRecentTasks();
server.listen(PORT, HOST, () => {
  log(`agent-mesh ${VERSION} on ${HOST}:${PORT} machine=${MACHINE} token=${TOKEN ? 'set' : 'loopback-only'}`);
  log('agents:', Object.keys(cfg.agents || {}).join(', ') || '(none)');
  log('remotes:', Object.keys(cfg.remotes || {}).join(', ') || '(none)');
  startWorkbuddyBridgeSupervisor();
});
process.on('SIGTERM', () => {
  try {
    stopWorkbuddyBridges();
  } catch {
    /* ignore */
  }
  process.exit(0);
});
process.on('SIGINT', () => {
  try {
    stopWorkbuddyBridges();
  } catch {
    /* ignore */
  }
  process.exit(0);
});
process.on('exit', () => {
  try {
    stopWorkbuddyBridges();
  } catch {
    /* ignore */
  }
});
