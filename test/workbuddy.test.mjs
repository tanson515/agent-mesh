/**
 * WorkBuddy adapter tests (fake WorkBuddy CLI + fake desktop bridge).
 *
 *  - workbuddy (CLI): --print --output-format json JSON-array result parsing,
 *    NDJSON fallback, plain-text fallback, --resume, model/permission/turn
 *    args, clean child env, empty-stdout auth error with exit 0, is_error,
 *    non-zero exit, and cancellation of a running CLI child.
 *  - workbuddy-desktop (local bridge): endpoint file discovery, Bearer token,
 *    session create + message wait, resume without create, bridge errors,
 *    session listing, non-child tasks are not cancellable, missing endpoint.
 *
 * Run: node test/workbuddy.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function waitFor(fn, { timeout = 10000, interval = 80, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + label)
    await sleep(interval)
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-workbuddy-test-'))
const recordsDir = path.join(root, 'records')
fs.mkdirSync(recordsDir)
const configDir = path.join(root, 'wb-cli-config')
const fakeWorkDir = path.join(root, 'wb-cwd')
fs.mkdirSync(configDir)
fs.mkdirSync(fakeWorkDir)
const pidsFile = path.join(root, 'pids.jsonl')
const fakeCli = path.join(root, 'fake-codebuddy.mjs')
const endpointFile = path.join(root, 'endpoint.json')
const bridgeToken = 'wb-bridge-test-token'
let gateway = null
let bridge = null
const cleanup = []

const fakeCliSource = String.raw`import fs from 'node:fs';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  const recordsDir = process.env.FAKE_WB_RECORDS_DIR;
  const rec = {
    argv,
    cwd: process.cwd(),
    input,
    env: {
      CODEBUDDY_FORCE_LITE_WB_BUNDLE: process.env.CODEBUDDY_FORCE_LITE_WB_BUNDLE || null,
      CODEBUDDY_SKIP_GIT_BASH_CHECK: process.env.CODEBUDDY_SKIP_GIT_BASH_CHECK || null,
      WORKBUDDY_CONFIG_DIR: process.env.WORKBUDDY_CONFIG_DIR || null,
      CODEBUDDY_CONFIG_DIR: process.env.CODEBUDDY_CONFIG_DIR || null,
      hasLeakedAuth: Object.keys(process.env).some((k) => /^(CODEBUDDY|WORKBUDDY)_/i.test(k) && ['CODEBUDDY_FORCE_LITE_WB_BUNDLE', 'CODEBUDDY_SKIP_GIT_BASH_CHECK', 'WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_CONFIG_DIR'].indexOf(k) < 0),
    },
  };
  const tag = input.match(/FAKE_WB_[A-Z_]+/);
  const name = tag ? tag[0] : 'FAKE_WB_UNKNOWN';
  fs.writeFileSync(recordsDir + '/' + name + '.json', JSON.stringify(rec));
  if (name === 'FAKE_WB_AUTH') {
    process.stderr.write('Authentication required. Please use /login command to sign in to your account\n');
    process.exit(0);
  }
  if (name === 'FAKE_WB_EXIT') {
    process.stderr.write('fatal workbuddy failure\n');
    process.exit(2);
  }
  if (name === 'FAKE_WB_PLAIN') {
    process.stdout.write('FAKE_WB_PLAIN_OK\n');
    return;
  }
  if (name === 'FAKE_WB_ERROR') {
    process.stdout.write(JSON.stringify([{ type: 'message' }, { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'FAKE_WB_ERROR_DETAIL', session_id: 'wb-err-001' }]));
    return;
  }
  if (name === 'FAKE_WB_NDJSON') {
    process.stdout.write([
      JSON.stringify({ type: 'message', role: 'user' }),
      JSON.stringify({ type: 'reasoning' }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'FAKE_WB_NDJSON_OK', session_id: 'wb-ndjson-001', duration_ms: 5, num_turns: 1 }),
    ].join('\n'));
    return;
  }
  if (name === 'FAKE_WB_LONG') {
    fs.appendFileSync(process.env.FAKE_WB_PIDS_FILE, JSON.stringify({ pid: process.pid }) + '\n');
    setInterval(() => {}, 1000);
    return;
  }
  const resumeIdx = argv.indexOf('--resume');
  const sid = resumeIdx >= 0 ? argv[resumeIdx + 1] : 'wb-session-fake-001';
  const ok = name === 'FAKE_WB_RESUME' ? 'FAKE_WB_RESUME_OK' : 'FAKE_WB_OK';
  const out = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] },
    { type: 'file-history-snapshot' },
    { type: 'reasoning' },
    { type: 'message', role: 'assistant', content: ok },
    { type: 'result', subtype: 'success', is_error: false, result: ok, session_id: sid, duration_ms: 12, duration_api_ms: 10, num_turns: 2, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 2 }, permission_denials: [], uuid: 'u-1' },
  ];
  process.stdout.write(JSON.stringify(out, null, 2));
});
`
fs.writeFileSync(fakeCli, fakeCliSource, 'utf8')

const bridgeState = { requests: [], sessionsCreated: [], messages: [] }

try {
  // ---- fake WorkBuddy desktop bridge -------------------------------------
  bridge = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', async () => {
      const url = new URL(req.url, 'http://127.0.0.1')
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        body = null
      }
      bridgeState.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body })
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, transport: 'fake-desktop-bridge' })
      if (req.headers.authorization !== 'Bearer ' + bridgeToken) return send(401, { error: 'unauthorized' })
      if (req.method === 'GET' && url.pathname === '/sessions') {
        const limit = Number(url.searchParams.get('limit') || 20)
        const all = [
          { id: 'desk-1', title: '桌面会话一', cwd: 'D:/workbuddy workspace', createdAt: 1700000000000, updatedAt: 1700000001000, running: false },
          { id: 'desk-2', title: '桌面会话二', cwd: 'D:/workbuddy workspace', createdAt: 1700000002000, updatedAt: 1700000003000, running: true },
        ]
        return send(200, { sessions: all.slice(0, limit) })
      }
      if (req.method === 'POST' && url.pathname === '/sessions') {
        bridgeState.sessionsCreated.push(body || {})
        return send(200, { sessionId: 'wb-desk-001' })
      }
      const mm = url.pathname.match(/^\/sessions\/([^/]+)\/messages$/)
      if (req.method === 'POST' && mm) {
        const sid = decodeURIComponent(mm[1])
        bridgeState.messages.push({ sid, ...(body || {}) })
        const text = String(body?.text || '')
        if (text.includes('FAKE_BRIDGE_SLOW')) await sleep(900)
        if (text.includes('FAKE_BRIDGE_ERR')) return send(500, { error: 'bridge boom' })
        if (text.includes('FAKE_BRIDGE_STATUS_ERR')) return send(200, { status: 'error', error: 'status boom' })
        return send(200, { status: 'done', sessionId: sid, text: 'BRIDGE_REPLY_OK', meta: { model: 'fake-bridge-model' } })
      }
      return send(404, { error: 'not_found' })
    })
  })
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve))
  const bridgePort = bridge.address().port
  fs.writeFileSync(endpointFile, JSON.stringify({ url: `http://127.0.0.1:${bridgePort}`, token: bridgeToken }), 'utf8')
  cleanup.push(() => bridge.close())

  // ---- gateway under test ------------------------------------------------
  const port = await freePort()
  const configPath = path.join(root, 'agents.json')
  const dataDir = path.join(root, 'data')
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        machine: 'test-box',
        host: '127.0.0.1',
        port,
        token: '',
        defaultTimeoutMs: 8000,
        agents: {
          workbuddy: {
            type: 'workbuddy',
            cliEntry: fakeCli,
            nodePath: process.execPath,
            configDir,
            cwd: fakeWorkDir,
            permissionMode: 'dontAsk',
            maxTurns: 7,
            model: 'config-model',
            allowedTools: 'Read',
          },
          'workbuddy-desktop': { type: 'workbuddy-desktop', endpointFile, cwd: fakeWorkDir, bridgeAutoStart: false },
          'wbdesk-broken': { type: 'workbuddy-desktop', endpointFile: path.join(root, 'missing-endpoint.json'), cwd: fakeWorkDir, bridgeAutoStart: false },
        },
        remotes: {},
      },
      null,
      2,
    ),
  )
  gateway = spawn(process.execPath, [path.join(REPO, 'gateway.mjs')], {
    cwd: REPO,
    env: {
      ...process.env,
      AGENT_MESH_CONFIG: configPath,
      AGENT_MESH_DATA_DIR: dataDir,
      FAKE_WB_RECORDS_DIR: recordsDir,
      FAKE_WB_PIDS_FILE: pidsFile,
      // These simulate inherited WorkBuddy Desktop child-process variables.
      // They MUST NOT reach the WorkBuddy CLI child spawned by the adapter.
      CODEBUDDY_AUTH_FILE_PATH: 'C:/leak/desktop-auth.info',
      WORKBUDDY_AT_REST_ENCRYPTION: 'fields',
      CODEBUDDY_SIDECAR_CREDENTIAL_BOOTSTRAP_SOCKET: 'leak-socket',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let gatewayLog = ''
  gateway.stdout.on('data', (d) => (gatewayLog += d))
  gateway.stderr.on('data', (d) => (gatewayLog += d))
  cleanup.push(() => {
    try {
      gateway.kill()
    } catch {
      /* already gone */
    }
  })

  const base = `http://127.0.0.1:${port}`
  await waitFor(
    async () => {
      try {
        const r = await fetch(base + '/health')
        return r.ok ? await r.json() : null
      } catch {
        return null
      }
    },
    { timeout: 15000, label: 'gateway health' },
  )

  const send = async (agent, message, extra = {}) => {
    const r = await fetch(base + '/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent, message, ...extra }),
    })
    return { status: r.status, body: await r.json() }
  }
  const getTask = async (id) => await (await fetch(base + '/tasks/' + encodeURIComponent(id))).json()
  const cancel = async (id) => {
    const r = await fetch(base + '/tasks/' + encodeURIComponent(id) + '/cancel', { method: 'POST' })
    return { status: r.status, body: await r.json() }
  }
  const waitTerminal = async (id, label, timeout = 10000) =>
    await waitFor(
      async () => {
        const t = await getTask(id)
        return t.status === 'done' || t.status === 'error' || t.status === 'cancelled' ? t : null
      },
      { timeout, label },
    )
  const readRecord = (name) => JSON.parse(fs.readFileSync(path.join(recordsDir, name + '.json'), 'utf8'))

  // ---- registration / listing -------------------------------------------
  const health = await (await fetch(base + '/health')).json()
  assert.ok(health.agents.includes('workbuddy'), 'health lists workbuddy')
  assert.ok(health.agents.includes('workbuddy-desktop'), 'health lists workbuddy-desktop')
  const agentsList = await (await fetch(base + '/agents')).json()
  const listed = Object.fromEntries(agentsList.agents.map((a) => [a.id, a]))
  assert.equal(listed.workbuddy.type, 'workbuddy')
  assert.equal(listed['workbuddy-desktop'].type, 'workbuddy-desktop')

  const wbSessions = await (await fetch(base + '/agents/workbuddy/sessions')).json()
  assert.equal(wbSessions.supported, false)

  // ---- workbuddy CLI: normal JSON-array result ---------------------------
  const normal = await send('workbuddy', 'FAKE_WB_NORMAL please reply')
  assert.equal(normal.status, 202)
  const normalTask = await waitTerminal(normal.body.taskId, 'workbuddy normal')
  assert.equal(normalTask.status, 'done', JSON.stringify(normalTask) + '\n' + gatewayLog.slice(-1500))
  assert.equal(normalTask.result?.text, 'FAKE_WB_OK')
  assert.equal(normalTask.result?.sessionId, 'wb-session-fake-001')
  assert.equal(normalTask.session, 'wb-session-fake-001')
  assert.equal(normalTask.result?.meta?.transport, 'workbuddy-cli')
  assert.equal(normalTask.result?.meta?.json, true)
  assert.equal(normalTask.result?.meta?.numTurns, 2)
  assert.equal(normalTask.result?.meta?.usage?.input_tokens, 10)
  assert.equal(normalTask.cancellable, false)
  assert.equal(normalTask.cancelledAt, null)
  const normalRec = readRecord('FAKE_WB_NORMAL')
  assert.equal(normalRec.input, 'FAKE_WB_NORMAL please reply')
  assert.equal(normalRec.cwd, fakeWorkDir)
  const av = normalRec.argv
  assert.equal(av[0], '--print')
  assert.ok(av.includes('--output-format') && av[av.indexOf('--output-format') + 1] === 'json')
  assert.equal(av[av.indexOf('--permission-mode') + 1], 'dontAsk')
  assert.equal(av[av.indexOf('--max-turns') + 1], '7')
  assert.equal(av[av.indexOf('--model') + 1], 'config-model')
  assert.equal(av[av.indexOf('--allowedTools') + 1], 'Read')
  assert.equal(av[av.indexOf('--add-dir') + 1], fakeWorkDir)
  assert.ok(av.includes('--strict-mcp-config'))
  assert.equal(av[av.indexOf('--mcp-config') + 1], '{"mcpServers":{}}')
  assert.ok(!av.includes('--resume'))
  assert.equal(normalRec.env.CODEBUDDY_FORCE_LITE_WB_BUNDLE, '1')
  assert.equal(normalRec.env.CODEBUDDY_SKIP_GIT_BASH_CHECK, '1')
  assert.equal(normalRec.env.WORKBUDDY_CONFIG_DIR, configDir)
  assert.equal(normalRec.env.CODEBUDDY_CONFIG_DIR, configDir)
  assert.equal(normalRec.env.hasLeakedAuth, false, 'inherited WorkBuddy/CodeBuddy auth env must be stripped')

  // ---- workbuddy CLI: resume + per-task model ----------------------------
  const resumeSend = await send('workbuddy', 'FAKE_WB_RESUME continue', { session: 'wb-session-existing', model: 'task-model' })
  const resumeTask = await waitTerminal(resumeSend.body.taskId, 'workbuddy resume')
  assert.equal(resumeTask.status, 'done', JSON.stringify(resumeTask))
  assert.equal(resumeTask.result?.text, 'FAKE_WB_RESUME_OK')
  assert.equal(resumeTask.result?.sessionId, 'wb-session-existing')
  assert.equal(resumeTask.session, 'wb-session-existing')
  const resumeRec = readRecord('FAKE_WB_RESUME')
  assert.equal(resumeRec.argv[resumeRec.argv.indexOf('--resume') + 1], 'wb-session-existing')
  assert.equal(resumeRec.argv[resumeRec.argv.indexOf('--model') + 1], 'task-model')

  // ---- workbuddy CLI: NDJSON output ---------------------------------------
  const nd = await send('workbuddy', 'FAKE_WB_NDJSON')
  const ndTask = await waitTerminal(nd.body.taskId, 'workbuddy ndjson')
  assert.equal(ndTask.status, 'done', JSON.stringify(ndTask))
  assert.equal(ndTask.result?.text, 'FAKE_WB_NDJSON_OK')
  assert.equal(ndTask.result?.sessionId, 'wb-ndjson-001')
  assert.equal(ndTask.result?.meta?.json, true)

  // ---- workbuddy CLI: plain-text fallback ---------------------------------
  const plain = await send('workbuddy', 'FAKE_WB_PLAIN')
  const plainTask = await waitTerminal(plain.body.taskId, 'workbuddy plain')
  assert.equal(plainTask.status, 'done', JSON.stringify(plainTask))
  assert.equal(plainTask.result?.text, 'FAKE_WB_PLAIN_OK')
  assert.equal(plainTask.result?.sessionId, null)
  assert.equal(plainTask.result?.meta?.json, false)

  // ---- workbuddy CLI: failures ---------------------------------------------
  const authSend = await send('workbuddy', 'FAKE_WB_AUTH')
  const authTask = await waitTerminal(authSend.body.taskId, 'workbuddy auth error')
  assert.equal(authTask.status, 'error')
  assert.match(authTask.error, /not logged in/i)

  const errSend = await send('workbuddy', 'FAKE_WB_ERROR')
  const errTask = await waitTerminal(errSend.body.taskId, 'workbuddy is_error')
  assert.equal(errTask.status, 'error')
  assert.match(errTask.error, /workbuddy error/)
  assert.match(errTask.error, /FAKE_WB_ERROR_DETAIL/)

  const exitSend = await send('workbuddy', 'FAKE_WB_EXIT')
  const exitTask = await waitTerminal(exitSend.body.taskId, 'workbuddy exit')
  assert.equal(exitTask.status, 'error')
  assert.match(exitTask.error, /workbuddy exit 2/)

  // ---- workbuddy CLI: cancel a running child -------------------------------
  const longSend = await send('workbuddy', 'FAKE_WB_LONG run forever')
  assert.equal(longSend.status, 202)
  await waitFor(() => fs.existsSync(path.join(recordsDir, 'FAKE_WB_LONG.json')), { label: 'fake workbuddy child started' })
  const longPid = JSON.parse(fs.readFileSync(pidsFile, 'utf8').trim().split('\n').pop()).pid
  await waitFor(async () => (await getTask(longSend.body.taskId)).cancellable === true, { label: 'workbuddy task cancellable' })
  assert.ok(isAlive(longPid), 'fake workbuddy child alive before cancel')
  const wbCancel = await cancel(longSend.body.taskId)
  assert.equal(wbCancel.status, 200)
  assert.equal(wbCancel.body.status, 'cancelled')
  assert.equal(wbCancel.body.cancelReason, 'user')
  assert.equal(wbCancel.body.result, null)
  assert.equal(wbCancel.body.cancellable, false)
  await waitFor(() => !isAlive(longPid), { timeout: 8000, label: 'fake workbuddy child killed' })

  // ---- workbuddy-desktop bridge: new session + wait for reply --------------
  const desk = await send('workbuddy-desktop', 'Hello bridge')
  assert.equal(desk.status, 202)
  const deskTask = await waitTerminal(desk.body.taskId, 'workbuddy-desktop send')
  assert.equal(deskTask.status, 'done', JSON.stringify(deskTask) + '\n' + gatewayLog.slice(-1500))
  assert.equal(deskTask.result?.text, 'BRIDGE_REPLY_OK')
  assert.equal(deskTask.result?.sessionId, 'wb-desk-001')
  assert.equal(deskTask.session, 'wb-desk-001')
  assert.equal(deskTask.result?.meta?.transport, 'workbuddy-desktop-bridge')
  assert.equal(deskTask.result?.meta?.model, 'fake-bridge-model')
  const created = bridgeState.sessionsCreated[0]
  assert.equal(created.cwd, fakeWorkDir)
  const firstMsg = bridgeState.messages.find((m) => m.sid === 'wb-desk-001')
  assert.equal(firstMsg.text, 'Hello bridge')
  assert.equal(firstMsg.wait, true)
  assert.equal(firstMsg.timeoutMs, 8000)

  // ---- workbuddy-desktop bridge: resume uses task.session, no create -------
  const createdBefore = bridgeState.sessionsCreated.length
  const deskResume = await send('workbuddy-desktop', 'Second message', { session: 'wb-desk-002' })
  const deskResumeTask = await waitTerminal(deskResume.body.taskId, 'workbuddy-desktop resume')
  assert.equal(deskResumeTask.status, 'done', JSON.stringify(deskResumeTask))
  assert.equal(deskResumeTask.result?.sessionId, 'wb-desk-002')
  assert.equal(deskResumeTask.session, 'wb-desk-002')
  assert.equal(bridgeState.sessionsCreated.length, createdBefore, 'resume must not create a new session')
  assert.ok(bridgeState.messages.some((m) => m.sid === 'wb-desk-002' && m.text === 'Second message'))

  // ---- workbuddy-desktop bridge: errors ------------------------------------
  const deskErr = await send('workbuddy-desktop', 'FAKE_BRIDGE_ERR')
  const deskErrTask = await waitTerminal(deskErr.body.taskId, 'workbuddy-desktop HTTP error')
  assert.equal(deskErrTask.status, 'error')
  assert.match(deskErrTask.error, /bridge boom/)

  const deskStatusErr = await send('workbuddy-desktop', 'FAKE_BRIDGE_STATUS_ERR', { session: 'wb-desk-001' })
  const deskStatusErrTask = await waitTerminal(deskStatusErr.body.taskId, 'workbuddy-desktop status error')
  assert.equal(deskStatusErrTask.status, 'error')
  assert.match(deskStatusErrTask.error, /status boom/)

  const broken = await send('wbdesk-broken', 'hello')
  const brokenTask = await waitTerminal(broken.body.taskId, 'workbuddy-desktop missing endpoint')
  assert.equal(brokenTask.status, 'error')
  assert.match(brokenTask.error, /endpoint file unreadable/)

  // ---- workbuddy-desktop bridge: non-child task cannot be cancelled --------
  const slowSend = await send('workbuddy-desktop', 'FAKE_BRIDGE_SLOW hold on')
  await waitFor(() => bridgeState.messages.some((m) => String(m.text).includes('FAKE_BRIDGE_SLOW')), {
    label: 'bridge slow request',
  })
  const slowCancel = await cancel(slowSend.body.taskId)
  assert.equal(slowCancel.status, 409)
  assert.equal(slowCancel.body.error, 'not_cancellable')
  assert.equal(slowCancel.body.status, 'running')
  const slowTask = await waitTerminal(slowSend.body.taskId, 'workbuddy-desktop slow done', 8000)
  assert.equal(slowTask.status, 'done', JSON.stringify(slowTask))
  assert.equal(slowTask.result?.text, 'BRIDGE_REPLY_OK')

  // ---- workbuddy-desktop bridge: session listing ---------------------------
  const deskSessionsRes = await fetch(base + '/agents/workbuddy-desktop/sessions?limit=1')
  assert.equal(deskSessionsRes.status, 200)
  const deskSessions = await deskSessionsRes.json()
  assert.equal(deskSessions.supported, true)
  assert.equal(deskSessions.sessions.length, 1)
  assert.equal(deskSessions.sessions[0].id, 'desk-1')
  assert.equal(deskSessions.sessions[0].title, '桌面会话一')
  assert.equal(deskSessions.sessions[0].createdAt, 1700000000000)
  assert.equal(deskSessions.sessions[0].updatedAt, 1700000001000)
  assert.equal(deskSessions.sessions[0].running, false)
  const listReq = bridgeState.requests.filter((r) => r.method === 'GET' && r.path === '/sessions' && r.query.limit === '1')
  assert.ok(listReq.length >= 1, 'limit forwarded to bridge')

  console.log('workbuddy.test.mjs: ALL OK')
} catch (e) {
  console.error('workbuddy.test.mjs FAILED:', e?.stack || e)
  process.exitCode = 1
} finally {
  for (const fn of cleanup.reverse()) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
  await sleep(300)
  if (fs.existsSync(pidsFile)) {
    for (const line of fs.readFileSync(pidsFile, 'utf8').split('\n').filter(Boolean)) {
      try {
        const pid = JSON.parse(line).pid
        if (isAlive(pid)) process.kill(pid)
      } catch {
        /* ignore */
      }
    }
  }
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
