#!/usr/bin/env node
/**
 * agent-mesh bridge — a tiny Antigravity desktop sidecar.
 *
 * Antigravity runs this process (see sidecar.json installed under
 * ~/.gemini/config/sidecars/agent-mesh-bridge/). It is a loopback-only HTTP
 * server that lets the local agent-mesh gateway:
 *   - list / get / create desktop conversations (Connect HTTP+JSON RPC);
 *   - send a message to an existing conversation as the USER:
 *       agentapi send-message --as-user [--model=...] <conversationId> <content>
 *     Only Antigravity sidecars are allowed to use --as-user, which is why this
 *     bridge has to be a sidecar instead of a plain gateway call.
 *
 * Discovery: writes bridge.json (port + random token + pid) into
 * ANTIGRAVITY_EXECUTABLE_DATA_DIR, which defaults to
 * ~/.gemini/antigravity/sidecar_data/agent-mesh-bridge/data/.
 * Every request must carry x-agent-mesh-bridge-token.
 *
 * No dependencies. Node >= 18.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const VERSION = '0.2.2';
const STARTED_AT = new Date().toISOString();
const HOST = '127.0.0.1';
const PORT = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
const LS_ADDRESS = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
const CSRF = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
const AGENTAPI_EXE = String(process.env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
const MAX_MESSAGE_CHARS = Number(process.env.AGENT_MESH_BRIDGE_MAX_MESSAGE_CHARS) || 24000;
const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agent-mesh-bridge', 'data');
const BRIDGE_FILE = path.join(DATA_DIR, 'bridge.json');
const TOKEN = crypto.randomBytes(24).toString('hex');

if (!PORT) {
  console.error('[agent-mesh-bridge] ANTIGRAVITY_SIDECAR_WEB_PORT is not set; this script must run as an Antigravity sidecar');
  process.exit(1);
}
if (!LS_ADDRESS || !CSRF) {
  console.error('[agent-mesh-bridge] ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN are not set; this script must run as an Antigravity sidecar');
  process.exit(1);
}

function log(...args) {
  console.error(new Date().toISOString(), '[agent-mesh-bridge]', ...args);
}

function lsBase() {
  let s = LS_ADDRESS;
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s.replace(/\/+$/, '');
}

async function lsRpc(method, body, timeoutMs = 15000) {
  const res = await fetch(`${lsBase()}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'connect-protocol-version': '1',
      'x-antigravity-csrf-token': CSRF,
    },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {}
  if (!res.ok) {
    const msg = json?.message || json?.error || text.slice(0, 300);
    throw new Error(`Language Server ${method} HTTP ${res.status}: ${msg}`);
  }
  return json ?? {};
}

function sendAsUser(conversationId, message, model) {
  return new Promise((resolve, reject) => {
    const file = AGENTAPI_EXE || 'agentapi';
    const args = AGENTAPI_EXE ? ['agentapi'] : [];
    args.push('send-message', '--as-user');
    if (model) args.push('--model=' + model);
    args.push(conversationId, message);
    execFile(
      file,
      args,
      { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, env: process.env, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message || err).trim().slice(0, 800);
          return reject(new Error(`agentapi send-message --as-user failed: ${detail}`));
        }
        const text = String(stdout || '').trim();
        let json = null;
        try {
          json = text ? JSON.parse(text) : {};
        } catch {}
        resolve(json ?? { raw: text });
      },
    );
  });
}

function readJsonBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(new Error('invalid JSON body: ' + e.message));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  try {
    if (req.headers['x-agent-mesh-bridge-token'] !== TOKEN) {
      return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    }
    if (url.pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, service: 'agent-mesh-bridge', version: VERSION, pid: process.pid, startedAt: STARTED_AT });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    const body = await readJsonBody(req);

    if (url.pathname === '/conversations/list') {
      const r = await lsRpc('ListConversations', {
        pageSize: Math.min(Math.max(Number(body.limit) || 20, 1), 100),
        ...(body.includeArchived === true ? { includeArchived: true } : {}),
      });
      return sendJson(res, 200, {
        ok: true,
        conversations: Array.isArray(r.conversations) ? r.conversations : [],
        nextPageToken: r.nextPageToken || '',
      });
    }

    if (url.pathname === '/conversations/get') {
      if (!body.conversationId) return sendJson(res, 400, { ok: false, error: 'conversationId is required' });
      const r = await lsRpc('GetConversation', { conversationId: String(body.conversationId) });
      return sendJson(res, 200, { ok: true, conversation: r });
    }

    if (url.pathname === '/conversations/create') {
      const payload = {
        prompt: Array.isArray(body.prompt) ? body.prompt : [],
        ...(body.model ? { model: String(body.model) } : {}),
        ...(body.title ? { title: String(body.title) } : {}),
        ...(Array.isArray(body.tags) ? { tags: body.tags } : {}),
        ...(body.projectId ? { projectId: String(body.projectId) } : {}),
        ...(body.environmentId ? { environmentId: String(body.environmentId) } : {}),
      };
      const r = await lsRpc('CreateConversation', payload, 30000);
      return sendJson(res, 200, { ok: true, conversation: r.conversation || r });
    }

    if (url.pathname === '/send-user') {
      if (!body.conversationId || typeof body.message !== 'string' || !body.message) {
        return sendJson(res, 400, { ok: false, error: 'conversationId and message are required' });
      }
      if (body.message.length > MAX_MESSAGE_CHARS) {
        return sendJson(res, 413, {
          ok: false,
          error: `message too long (${body.message.length} > ${MAX_MESSAGE_CHARS} chars; Windows command line limit)`,
        });
      }
      const result = await sendAsUser(
        String(body.conversationId),
        body.message,
        body.model ? String(body.model) : '',
      );
      return sendJson(res, 200, { ok: true, result });
    }

    return sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
  }
});

server.on('error', (e) => {
  console.error('[agent-mesh-bridge] server error:', e.message);
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      BRIDGE_FILE,
      JSON.stringify({ port: PORT, token: TOKEN, pid: process.pid, startedAt: STARTED_AT, version: VERSION, service: 'agent-mesh-bridge' }, null, 2),
      'utf8',
    );
  } catch (e) {
    console.error('[agent-mesh-bridge] failed to write bridge file:', e.message);
    process.exit(1);
  }
  log(`listening on ${HOST}:${PORT}, bridge file: ${BRIDGE_FILE}`);
});

function shutdown(signal) {
  try {
    fs.rmSync(BRIDGE_FILE, { force: true });
  } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
