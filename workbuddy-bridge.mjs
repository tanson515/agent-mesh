#!/usr/bin/env node
/**
 * WorkBuddy 真桌面会话桥（agent-mesh 内置；契约 v1，配合 workbuddy-desktop 适配器使用）
 *
 * 随 agent-mesh 0.5.0 起一并提供：默认由 agent-mesh 网关（gateway.mjs）在配置了
 * workbuddy-desktop 时自动作为子进程拉起，网关退出时停止；也可单独运行：
 *   agent-mesh-workbuddy-bridge [--port 0] [--endpoint-file <path>] [--cwd <dir>]
 *                               [--versions-dir <dir>] [--parent-pid <pid>]
 *
 * 注意：本桥依赖 WorkBuddy 内置的端云远程控制通道（常驻扩展 edge-sync + 官方
 * channel-sdk），并非 WorkBuddy 公开的开发者 OpenAPI；WorkBuddy 大版本升级若调整
 * 该通道协议，桥需要同步适配。
 *
 * 原理（不修改 WorkBuddy 安装目录、不用 UI 自动化、不用 CLI 冒充、不改 DB/JSONL）：
 *  1. 通过桌面自带的 WBIPC 本地命名管道（~/.workbuddy/wbipc/endpoint.json）调用官方 wb.request/http.fetch，
 *     由桌面 daemon 自动附带登录鉴权头请求 /edge-cloud/credentials，获取官方 channel-sdk 凭证（不碰加密 token 文件）。
 *  2. 在内存中原样加载 WorkBuddy 内置 edge-sync 扩展里的官方 channel-sdk（读取源码后附加一行导出，在内存编译，
 *     不改动 Program Files 下任何文件，也不落盘临时副本），以 consumer 身份连官方 wss 通道。
 *  3. 向桌面 edge-sync 监听的 executor:{deviceId} 频道发送官方远程指令（与手机 App / 小程序同一条链路）：
 *       session.create / prompt.submit / wb:conversations:list|get|requestEntries|cancelByUser
 *     所有消息由桌面 daemon 的真实 ConversationService 执行，窗口实时可见、可正常续聊。
 *  4. 对外在 127.0.0.1 随机端口提供契约 v1 HTTP 服务，原子写 endpoint.json（{url, token}），Bearer 鉴权。
 */

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';

const HOME_WB = path.join(os.homedir(), '.workbuddy');

function log(...args) {
  console.error(`[wb-desktop-bridge ${new Date().toISOString()}]`, ...args);
}

function findEdgeSyncEntry(versionsDir) {
  const candidates = [
    versionsDir,
    process.env.WORKBUDDY_VERSIONS_DIR,
    'D:/Program Files/WorkBuddy/versions',
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'WorkBuddy', 'versions') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy', 'versions') : '',
  ].filter(Boolean);
  const found = [];
  for (const dir of candidates) {
    let subs = [];
    try { subs = fs.readdirSync(dir); } catch { continue; }
    for (const ver of subs) {
      const p = path.join(dir, ver, 'resources', 'app.asar.unpacked', 'resources', 'extensions', 'edge-sync', 'server', 'index.cjs');
      if (fs.existsSync(p)) found.push({ ver, p });
    }
  }
  if (!found.length) throw new Error('未找到 WorkBuddy 内置 edge-sync/server/index.cjs（桌面端是否已安装？）');
  found.sort((a, b) => b.ver.localeCompare(a.ver, undefined, { numeric: true, sensitivity: 'base' }));
  return found[0].p;
}

function loadOfficialChannelSdk(versionsDir) {
  const extPath = findEdgeSyncEntry(versionsDir);
  const src = fs.readFileSync(extPath, 'utf8');
  const mod = new Module(extPath, null);
  mod.filename = extPath;
  mod.paths = Module._nodeModulePaths(path.dirname(extPath));
  // 仅在内存编译，绝不写回 extPath
  mod._compile(src + '\nmodule.exports.__chsdk = { init_lib, lib_exports };\n', extPath);
  const chsdk = mod.exports.__chsdk;
  chsdk.init_lib();
  const verMatch = extPath.replace(/\\/g, '/').match(/\/versions\/([^/]+)\//);
  log(`loaded official channel-sdk ${chsdk.lib_exports.SDK_VERSION} from WorkBuddy ${verMatch ? verMatch[1] : '(bundled)'}`);
  return chsdk.lib_exports;
}

function readDesktopIdentity() {
  const infoPath = path.join(HOME_WB, 'auth', 'workbuddy-desktop.info');
  const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
  const uid = info?.account?.uid || info?.accounts?.find((a) => a?.lastLogin)?.uid || info?.accounts?.[0]?.uid;
  if (!uid) throw new Error('无法从 workbuddy-desktop.info 读取 account.uid（桌面端是否已登录？）');
  const deviceId = fs.readFileSync(path.join(HOME_WB, 'device-id'), 'utf8').trim();
  if (!deviceId) throw new Error('无法读取 ~/.workbuddy/device-id');
  return { uid, deviceId };
}

/** 桌面自带 WBIPC 命名管道客户端（HMAC 挑战应答 + 换行 JSON 帧） */
class WbipcClient {
  constructor() {
    this.sock = null;
    this.ready = false;
    this.connecting = null;
    this.buf = Buffer.alloc(0);
    this.waiters = new Map();
    this.seq = 1;
  }

  cfgPath() { return path.join(HOME_WB, 'wbipc', 'endpoint.json'); }

  async ensure() {
    if (this.ready && this.sock && !this.sock.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = this._connect().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  _connect() {
    return new Promise((resolve, reject) => {
      let cfg;
      try { cfg = JSON.parse(fs.readFileSync(this.cfgPath(), 'utf8')); } catch (e) { reject(new Error('WBIPC endpoint.json 不可读（WorkBuddy 桌面未运行？）: ' + e.message)); return; }
      const endpoint = cfg.endpoint;
      const ticket = cfg.ticket;
      if (!endpoint || !ticket) { reject(new Error('WBIPC endpoint.json 缺少 endpoint/ticket')); return; }

      const ticketId = crypto.createHash('sha256').update(ticket, 'utf8').digest('hex').slice(0, 16);
      const clientNonce = crypto.randomBytes(16).toString('base64url');
      const encodeTranscript = (role, t) => {
        const parts = [role === 'server' ? 'wbipc-s' : 'wbipc-c', String(t.protocol), t.endpoint, t.clientNonce, t.serverNonce];
        const bufs = [];
        for (const p of parts) { const b = Buffer.from(p, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32BE(b.length, 0); bufs.push(l, b); }
        return Buffer.concat(bufs);
      };

      const sock = net.createConnection(endpoint);
      const timer = setTimeout(() => { sock.destroy(new Error('WBIPC connect timeout')); }, 8000);
      sock.setNoDelay(true);

      const cleanupWaiters = (err) => {
        for (const w of this.waiters.values()) w.rej(err);
        this.waiters.clear();
      };

      sock.on('data', (d) => {
        this.buf = Buffer.concat([this.buf, d]);
        let idx;
        while ((idx = this.buf.indexOf(10)) >= 0) {
          const line = this.buf.subarray(0, idx).toString('utf8');
          this.buf = this.buf.subarray(idx + 1);
          if (!line.trim()) continue;
          let m;
          try { m = JSON.parse(line); } catch { continue; }
          if (m.type === 'session_challenge') {
            const tr = { protocol: 1, endpoint, clientNonce, serverNonce: m.server_nonce };
            const proof = crypto.createHmac('sha256', Buffer.from(ticket, 'utf8')).update(encodeTranscript('client', tr)).digest('base64url');
            sock.write(JSON.stringify({ type: 'session_prove', client_proof: proof }) + '\n');
          } else if (m.type === 'session_hello_ack') {
            this.sock = sock;
            this.ready = true;
            this.rpcRaw('broker/GetPipe', { pipe: 'wb.request' })
              .then(() => { clearTimeout(timer); resolve(); })
              .catch((e) => { clearTimeout(timer); sock.destroy(); reject(e); });
          } else if (m.type === 'session_hello_error') {
            clearTimeout(timer);
            sock.destroy();
            reject(new Error('WBIPC 握手失败: ' + m.code));
          } else if (m.id !== undefined && this.waiters.has(m.id)) {
            const w = this.waiters.get(m.id);
            this.waiters.delete(m.id);
            m.error ? w.rej(new Error(m.error.message || JSON.stringify(m.error))) : w.res(m.result);
          }
        }
      });
      sock.on('error', (e) => {
        if (!this.ready) { clearTimeout(timer); reject(e); }
      });
      sock.on('close', () => {
        if (this.sock === sock) { this.sock = null; this.ready = false; }
        cleanupWaiters(new Error('WBIPC 连接断开（桌面可能正在重启，下次调用自动重连）'));
      });
      sock.on('connect', () => {
        sock.write(JSON.stringify({
          type: 'session_hello', protocol_min: 1, protocol_max: 1,
          client_nonce: clientNonce, ticket_id: ticketId,
          client: { kind: 'workbuddy-desktop-bridge', id: 'workbuddy-desktop-bridge', version: '1.0.0' },
        }) + '\n');
      });
    });
  }

  rpcRaw(method, params, mode) {
    const id = this.seq++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        if (this.waiters.delete(id)) rej(new Error(`WBIPC 调用超时: ${method}`));
      }, 65000);
      this.waiters.set(id, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
      const frame = { jsonrpc: '2.0', id, method, params };
      if (mode) frame.mode = mode;
      this.sock.write(JSON.stringify(frame) + '\n');
    });
  }

  async rpc(method, params, mode) {
    await this.ensure();
    try {
      return await this.rpcRaw(method, params, mode);
    } catch (e) {
      if (String(e?.message || e).includes('连接断开')) {
        await this.ensure();
        return this.rpcRaw(method, params, mode);
      }
      throw e;
    }
  }

  async gatewayFetch(method, apiPath, body) {
    const params = { method, path: apiPath, headers: { 'content-type': 'application/json', accept: 'application/json' } };
    if (body !== undefined) params.body_b64 = Buffer.from(JSON.stringify(body), 'utf8').toString('base64');
    const r = await this.rpc('c:wb.request/http.fetch', params, 'call');
    const text = Buffer.from(r.body_b64, 'base64').toString('utf8');
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`网关返回非 JSON (HTTP ${r.status}): ${text.slice(0, 200)}`); }
    return { status: r.status, json };
  }

  close() {
    this.ready = false;
    try { this.sock?.destroy(); } catch {}
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export async function startBridge(opts = {}) {
  const sdkLib = loadOfficialChannelSdk(opts.versionsDir);
  const wbipc = new WbipcClient();
  const defaultCwd = opts.cwd || process.env.WORKBUDDY_DEFAULT_CWD || os.homedir();

  // 固定 consumer deviceId（同一用户/机器稳定，避免每次启动在云端注册新设备）
  const consumerDeviceId = 'wbmesh-' + crypto.createHash('sha256').update(os.homedir() + '|workbuddy-desktop-bridge').digest('hex').slice(0, 24);
  let targetDevice = null;
  let uid = null;

  function refreshIdentity() {
    const id = readDesktopIdentity();
    uid = id.uid;
    targetDevice = id.deviceId;
  }
  refreshIdentity();

  async function fetchCreds() {
    // uid/deviceId 每次取最新（用户切账号或桌面重算 deviceId 时自动跟随）
    refreshIdentity();
    const r = await wbipc.gatewayFetch('POST', '/edge-cloud/credentials', {
      userId: uid,
      deviceId: consumerDeviceId,
      clientType: 'web',
      deviceName: 'workbuddy-desktop-bridge',
      useDefaultScopes: true,
      scopes: [`executor:${targetDevice}`],
      chSdkVersion: sdkLib.SDK_VERSION || '2.5.2',
      capabilities: { decompress: [], flags: 3 },
    });
    const data = r.json?.data && typeof r.json.data === 'object' ? r.json.data : r.json;
    if (r.status !== 200 || !data?.connectToken) {
      throw new Error(`获取 channel-sdk 凭证失败 (HTTP ${r.status}): ${r.json?.message || r.json?.msg || 'no connectToken'}`);
    }
    return data;
  }

  let sdk = null;
  let sdkConnecting = null;
  async function ensureSdk() {
    if (sdk) return sdk;
    if (sdkConnecting) return sdkConnecting;
    sdkConnecting = (async () => {
      log('connecting official channel-sdk as remote consumer...');
      const res = await sdkLib.handshake({
        userId: uid,
        deviceId: consumerDeviceId,
        clientType: 'web',
        fetchCredentials: fetchCreds,
        publishKeepAliveEnabled: false,
        onMetric: () => {},
        onTrace: () => {},
        onConnectionStateChange: (st) => log(`channel-sdk state: ${st?.phase || st}`),
        acpProvider: {}, // 仅用于云端沙箱 ACP；本桥只用 sdk.request 远程控制本地会话，不会触达
        logger: {
          error: (m) => log('[channel-sdk error]', m),
          warn: () => {},
          info: () => {},
          debug: () => {},
        },
      });
      sdk = res.sdk;
      log('channel-sdk connected');
      return sdk;
    })().finally(() => { sdkConnecting = null; });
    return sdkConnecting;
  }

  function unwrapRemote(r) {
    const v = r?.payload ?? r;
    if (v && typeof v === 'object' && v.success === false && v.error) throw new Error(String(v.error));
    if (v && typeof v === 'object' && v.channel && 'result' in v) return v.result;
    return v;
  }

  async function remoteCall(type, body, timeoutMs = 60000, args) {
    const s = await ensureSdk();
    refreshIdentity();
    const ch = `executor:${targetDevice}`;
    const payload = { type, ...(args !== undefined ? { args } : {}), ...(body || {}) };
    const r = await s.request(ch, payload, { method: type, timeoutMs });
    return unwrapRemote(r);
  }

  async function getConversation(id) {
    const r = await remoteCall('wb:conversations:get', null, 30000, [id]);
    const obj = r || {};
    return obj.info || obj;
  }

  async function getHistory(id) {
    return remoteCall('wb:conversations:requestEntries', null, 45000, [id, { resultScope: 'page', byteLength: 500000 }]);
  }

  // 同一 session 串行发送，避免上下文交叉
  const sessionQueues = new Map();
  function enqueueSession(id, fn) {
    const prev = sessionQueues.get(id) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    sessionQueues.set(id, next.finally(() => {
      if (sessionQueues.get(id) === next) sessionQueues.delete(id);
    }));
    return next;
  }

  function extractAssistantText(req) {
    const content = req?.assistantMessage?.content;
    if (!Array.isArray(content)) return '';
    return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
  }

  const api = {
    async listSessions(limit = 20) {
      const n = Math.min(Math.max(Number(limit) || 20, 1), 200);
      const r = await remoteCall('wb:conversations:list', null, 30000, [{ limit: n, page: 1, size: n }]);
      const items = Array.isArray(r?.items) ? r.items : Array.isArray(r) ? r : [];
      return items
        .map((s) => ({
          id: String(s.id),
          title: s.title ?? null,
          cwd: s.space?.cwd || s.cwd || null,
          createdAt: s.createdAt ?? null,
          updatedAt: s.lastActivityAt || s.updatedAt || null,
          running: s.state === 'working' || s.state === 'running',
          state: s.state || null,
        }))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, n);
    },

    async createSession({ cwd, model, mode } = {}) {
      const body = { cwd: cwd || defaultCwd, isPlayground: false };
      if (model) body.model = model;
      if (mode) body.mode = mode;
      try {
        const r = await remoteCall('session.create', body, 60000);
        if (r?.sessionId) return { sessionId: String(r.sessionId) };
        log('session.create 未返回 sessionId，回退 wb:conversations:create:', JSON.stringify(r).slice(0, 200));
      } catch (e) {
        log('session.create 失败，回退 wb:conversations:create:', e.message);
      }
      const r2 = await remoteCall('wb:conversations:create', null, 60000, [{ ...body, transport: 'local' }]);
      const sid = r2?.info?.id || r2?.id || r2?.sessionId;
      if (!sid) throw new Error('创建桌面会话未返回 sessionId: ' + JSON.stringify(r2).slice(0, 300));
      return { sessionId: String(sid) };
    },

    async sendMessage(sessionId, text, { timeoutMs = 1800000, model } = {}) {
      const id = String(sessionId);
      return enqueueSession(id, async () => {
        const timeout = Math.max(10000, Number(timeoutMs) || 1800000);
        // 确认会话存在
        const before = await getConversation(id);
        if (!before || (!before.id && !before.info)) throw new Error(`桌面会话不存在: ${id}`);

        let baselineMaxSeq = -1;
        try {
          const h0 = await getHistory(id);
          const reqs0 = Array.isArray(h0?.requests) ? h0.requests : [];
          for (const r of reqs0) if (typeof r.requestSeq === 'number' && r.requestSeq > baselineMaxSeq) baselineMaxSeq = r.requestSeq;
        } catch {}

        const extra = {};
        if (model) extra.model = model;
        const sub = await remoteCall('prompt.submit', { sessionId: id, prompt: String(text), ...extra }, 90000);
        if (sub && sub.success === false) throw new Error(sub.error || 'prompt.submit 返回失败');

        const deadline = Date.now() + timeout - 2000;
        let lastState = '';
        while (Date.now() < deadline) {
          await sleep(2000);
          try {
            const h = await getHistory(id);
            const reqs = Array.isArray(h?.requests) ? h.requests : [];
            const candidates = reqs
              .filter((r) => (r.requestSeq ?? 0) > baselineMaxSeq)
              .sort((a, b) => (a.requestSeq ?? 0) - (b.requestSeq ?? 0));
            const target = candidates.find((r) => {
              const c = r?.userMessage?.content;
              return Array.isArray(c) && c.some((b) => b.type === 'text' && b.text === String(text));
            }) || candidates[candidates.length - 1];

            if (target) {
              const st = String(target.state || target.assistantMessage?.state || '');
              if (st !== lastState) { lastState = st; log(`session ${id} request state -> ${st}`); }
              const conv = await getConversation(id);
              const convState = conv?.info?.state || conv?.state || '';
              const convBusy = convState === 'working' || convState === 'running';

              if (['failed', 'error', 'cancelled', 'canceled'].includes(st.toLowerCase()) && !convBusy) {
                return { status: st.toLowerCase().includes('cancel') ? 'cancelled' : 'error', sessionId: id, text: extractAssistantText(target), error: `本轮执行状态为 ${st}` };
              }
              if (!convBusy && (st === 'completed' || target.finishTimestamp || target.assistantMessage?.state === 'completed')) {
                const txt = extractAssistantText(target);
                const u = target.usage?.details || target.usage || {};
                return {
                  status: 'done',
                  sessionId: id,
                  text: txt,
                  meta: {
                    state: st || 'completed',
                    model: target.responseModel?.id || target.requestedModel?.id || null,
                    modelName: target.responseModel?.name || target.requestedModel?.name || null,
                    inputTokens: u.inputTokens ?? null,
                    outputTokens: u.outputTokens ?? target.usage?.outputTokens ?? null,
                    totalTokens: u.totalTokens ?? target.usage?.totalTokens ?? null,
                  },
                };
              }
            }
          } catch (e) {
            log('poll error (will retry):', e.message);
          }
        }

        // 超时时附上 pending 状态，方便判断是不是在等桌面权限审批
        let pendingHint = '';
        try {
          const p = await remoteCall('wb:conversations:getPendingInfo', null, 10000, [id]);
          if (p && (p.inputType || p.type || p.pending)) pendingHint = `（桌面端存在待处理项 inputType=${p.inputType || p.type || 'unknown'}，请在 WorkBuddy 窗口中处理权限/提问）`;
        } catch {}
        const err = new Error(`等待桌面会话回复超时 (${timeout}ms)${pendingHint}`);
        err.httpStatus = 504;
        throw err;
      });
    },

    async cancelSession(id) {
      await remoteCall('wb:conversations:cancelByUser', null, 20000, [String(id)]).catch(() =>
        remoteCall('wb:conversations:cancel', null, 20000, [String(id)])
      );
      return { status: 'cancelled' };
    },

    async close() {
      try { await sdk?.close(); } catch {}
      wbipc.close();
    },
  };

  // 启动前先预热一次（尽早暴露桌面未运行 / 未登录等问题）
  await ensureSdk();

  const host = '127.0.0.1';
  const port = Number(opts.port ?? process.env.WB_BRIDGE_PORT ?? 0);
  const endpointFile = opts.endpointFile || process.env.WB_BRIDGE_ENDPOINT_FILE || path.join(HOME_WB, 'bridge', 'endpoint.json');
  const token = crypto.randomBytes(32).toString('base64url');

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };
    try {
      const u = new URL(req.url || '/', `http://${host}`);
      if (u.pathname === '/health' && req.method === 'GET') {
        return send(200, { ok: true, transport: 'workbuddy-official-edge-sync-channel', targetDevice });
      }
      // 防浏览器跨站请求：浏览器发起的请求带 Origin，直接拒绝
      if (req.headers.origin !== undefined) return send(403, { error: 'forbidden origin' });
      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });

      if (u.pathname === '/sessions' && req.method === 'GET') {
        const sessions = await api.listSessions(u.searchParams.get('limit') || 20);
        return send(200, { sessions });
      }
      if (u.pathname === '/sessions' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const r = await api.createSession(body || {});
        return send(201, r);
      }
      const mMsg = u.pathname.match(/^\/sessions\/([^/]+)\/messages$/);
      if (mMsg && req.method === 'POST') {
        const id = decodeURIComponent(mMsg[1]);
        const body = await readJsonBody(req);
        if (typeof body?.text !== 'string') return send(400, { error: 'text (string) is required' });
        const r = await api.sendMessage(id, body.text, { timeoutMs: body.timeoutMs, model: body.model });
        const code = r.status === 'done' ? 200 : 200; // status 字段交由 agent-mesh 判断
        return send(code, r);
      }
      const mCancel = u.pathname.match(/^\/sessions\/([^/]+)\/cancel$/);
      if (mCancel && req.method === 'POST') {
        const r = await api.cancelSession(decodeURIComponent(mCancel[1]));
        return send(200, r);
      }
      return send(404, { error: 'not found' });
    } catch (e) {
      return send(e.httpStatus || 500, { status: 'error', error: String(e?.message || e) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  const url = `http://${host}:${actualPort}`;

  fs.mkdirSync(path.dirname(endpointFile), { recursive: true });
  const tmpFile = `${endpointFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmpFile, JSON.stringify({ url, token }, null, 2), { mode: 0o600 });
  fs.renameSync(tmpFile, endpointFile);
  log(`bridge listening on ${url}; endpoint written to ${endpointFile}`);

  let closing = false;
  let parentWatch = null;
  async function shutdown() {
    if (closing) return;
    closing = true;
    if (parentWatch) clearInterval(parentWatch);
    log('shutting down...');
    try {
      const cur = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
      if (cur.token === token) fs.unlinkSync(endpointFile);
    } catch {}
    server.close();
    await api.close();
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // 由 agent-mesh 网关托管时，父进程若被强制结束（收不到 shutdown 消息），
  // 桥通过 --parent-pid 自检并自行退出、清理 endpoint 文件。
  const parentPid = Number(opts.parentPid || process.env.WB_BRIDGE_PARENT_PID || 0);
  if (parentPid > 0) {
    parentWatch = setInterval(() => {
      try { process.kill(parentPid, 0); }
      catch (e) { if (e?.code !== 'EPERM') { log(`parent process ${parentPid} is gone; shutting down`); shutdown(); } }
    }, 3000);
    parentWatch.unref?.();
  }

  return { url, token, endpointFile, api, server, shutdown };
}

function readJsonBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) { reject(new Error('request body too large')); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// 直接作为脚本运行时启动
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const argVal = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  startBridge({
    port: argVal('--port') !== undefined ? Number(argVal('--port')) : undefined,
    endpointFile: argVal('--endpoint-file'),
    cwd: argVal('--cwd'),
    versionsDir: argVal('--versions-dir'),
    parentPid: argVal('--parent-pid') !== undefined ? Number(argVal('--parent-pid')) : undefined,
  }).catch((e) => { console.error('[wb-desktop-bridge] startup failed:', e); process.exit(1); });
}
