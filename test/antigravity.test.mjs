/**
 * Antigravity adapters (no real Antigravity needed):
 * - "antigravity" (CLI): fake agy speaks stream-json over stdin/stdout.
 *   Covers SUCCESS, --conversation, bad-model (exit 1 + ERROR envelope),
 *   missing result (exit 0) and timeout kill.
 * - "antigravity-desktop": fake loopback sidecar bridge plus fake
 *   transcript_full.jsonl. Covers new conversation, --as-user resume
 *   (ignores intermediate tool-call progress), busy target refusal,
 *   session listing and message length limit.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-antigravity-test-'))
const gatewayFile = path.join(import.meta.dirname, '..', 'gateway.mjs')
const fakeAgy = path.join(root, 'fake-agy.mjs')
const fakeAgyLog = path.join(root, 'fake-agy-calls.jsonl')
let gateway
let bridgeServer
const logs = []
const timers = []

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

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    return {}
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(data))
}

function writeFakeAgy() {
  fs.writeFileSync(fakeAgy, `
import fs from 'node:fs'
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => { input += d })
process.stdin.on('end', () => {
  const argv = process.argv.slice(2)
  if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ argv, input }) + '\\n')
  const valueOf = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined }
  const model = valueOf('--model')
  const session = valueOf('--conversation')
  if (model === 'hang') { setTimeout(() => {}, 60000); return }
  if (model === 'bad-model') {
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection (fake)' } }) + '\\n')
    process.exit(1)
  }
  if (model === 'no-result') { process.stdout.write('not json at all\\n'); process.exit(0) }
  const conv = session || 'fake-conv-1'
  const events = [
    { event: 'init', conversation_id: conv },
    { event: 'step_update', step_update: { conversation_id: conv, state: 'DONE', step_type: 'tool', tool_info: { output: 'x'.repeat(500) } } },
    { event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'FAKE_OK:' + (session ? 'resumed' : 'new') + '\\n', duration_seconds: 0.1, num_turns: session ? 2 : 1, usage: { input_tokens: 1, output_tokens: 2 } } },
  ]
  for (const e of events) process.stdout.write(JSON.stringify(e) + '\\n')
})
`, 'utf8')
}

function setupFakeBridge(rootDir) {
  const appData = path.join(rootDir, 'agyapp')
  const bridgeFile = path.join(rootDir, 'bridge.json')
  const transcript = (id) =>
    path.join(appData, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl')
  const appendRow = (id, row) => {
    fs.mkdirSync(path.dirname(transcript(id)), { recursive: true })
    fs.appendFileSync(transcript(id), JSON.stringify(row) + '\n')
  }
  const rowsOf = (id) => {
    try {
      return fs.readFileSync(transcript(id), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
    } catch {
      return []
    }
  }
  const nextStep = (id) => rowsOf(id).reduce((m, r) => Math.max(m, Number(r.step_index) || 0), -1) + 1
  const convs = new Map()
  const baseConv = (id, title, runState = 'RUN_STATE_IDLE') => ({
    id,
    annotations: { title },
    metadata: { createTime: new Date().toISOString(), projectId: 'outside-of-project' },
    state: { runState, summary: 'summary ' + id, updateTime: new Date().toISOString() },
  })
  convs.set('conv-existing', baseConv('conv-existing', 'Existing'))
  convs.set('conv-busy', baseConv('conv-busy', 'Busy', 'RUN_STATE_RUNNING'))
  appendRow('conv-existing', { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>old</USER_REQUEST>' })
  appendRow('conv-existing', { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'old reply', tool_calls: [] })

  const calls = []
  const server = http.createServer(async (req, res) => {
    if (req.headers['x-agent-mesh-bridge-token'] !== 'test-bridge-token') {
      return sendJson(res, 401, { ok: false, error: 'unauthorized' })
    }
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    const body = await readJson(req)
    calls.push({ pathname, body })
    if (pathname === '/conversations/get') {
      return sendJson(res, 200, { ok: true, conversation: convs.get(body.conversationId) || null })
    }
    if (pathname === '/conversations/list') {
      return sendJson(res, 200, { ok: true, conversations: [...convs.values()] })
    }
    if (pathname === '/conversations/create') {
      const id = 'conv-new-1'
      const conv = baseConv(id, body.title || '', 'RUN_STATE_RUNNING')
      convs.set(id, conv)
      const text = body.prompt?.[0]?.text || ''
      appendRow(id, { step_index: nextStep(id), source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + text + '\\n</USER_REQUEST>' })
      timers.push(setTimeout(() => {
        appendRow(id, { step_index: nextStep(id), source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'new desktop reply: ' + text, model: 'fake-model', tool_calls: [] })
        conv.state.runState = 'RUN_STATE_IDLE'
        conv.state.updateTime = new Date().toISOString()
      }, 150))
      return sendJson(res, 200, { ok: true, conversation: conv })
    }
    if (pathname === '/send-user') {
      const conv = convs.get(body.conversationId)
      if (conv) {
        conv.state.runState = 'RUN_STATE_RUNNING'
        conv.state.updateTime = new Date().toISOString()
        timers.push(setTimeout(() => {
          appendRow(conv.id, { step_index: nextStep(conv.id), source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + body.message + '\\n</USER_REQUEST>' })
          // intermediate progress that must NOT be returned as the final reply
          appendRow(conv.id, { step_index: nextStep(conv.id), source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'working on it...', tool_calls: [{ name: 'run_command' }], model: 'fake-model' })
          appendRow(conv.id, { step_index: nextStep(conv.id), source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'desktop reply: ' + body.message, tool_calls: [], model: 'fake-model' })
          conv.state.runState = 'RUN_STATE_IDLE'
          conv.state.updateTime = new Date().toISOString()
        }, 120))
      }
      return sendJson(res, 200, { ok: true, result: { sendMessage: { recipientId: body.conversationId, content: body.message } } })
    }
    return sendJson(res, 404, { ok: false, error: 'not found' })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      fs.writeFileSync(bridgeFile, JSON.stringify({ port, token: 'test-bridge-token', pid: process.pid }), 'utf8')
      resolve({ server, calls, appData, bridgeFile })
    })
  })
}

async function sendAndWait(base, agent, message, extra = {}, maxMs = 30000) {
  const res = await fetch(base + '/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent, message, ...extra }),
  })
  const created = await res.json()
  assert.equal(res.status, 202, JSON.stringify(created))
  const started = Date.now()
  let task
  for (;;) {
    await sleep(200)
    task = await (await fetch(base + '/tasks/' + encodeURIComponent(created.taskId))).json()
    if (task.status === 'done' || task.status === 'error') break
    if (Date.now() - started > maxMs) throw new Error('client wait timeout: ' + JSON.stringify(task))
  }
  task.elapsedMs = Date.now() - started
  return task
}

try {
  writeFakeAgy()
  const fake = await setupFakeBridge(root)
  bridgeServer = fake.server
  const gwPort = await freePort()
  const configFile = path.join(root, 'agents.json')
  fs.writeFileSync(configFile, JSON.stringify({
    machine: 'test-box', host: '127.0.0.1', port: gwPort, token: '', remotes: {}, defaultTimeoutMs: 60000,
    agents: {
      antigravity: {
        type: 'antigravity', command: process.execPath, commandArgs: [fakeAgy],
        cwd: root, model: 'fake-model',
      },
      'antigravity-desktop': {
        type: 'antigravity-desktop', bridgeFile: fake.bridgeFile, appDataDir: fake.appData,
      },
    },
  }, null, 2))
  gateway = spawn(process.execPath, [gatewayFile], {
    env: {
      ...process.env, AGENT_MESH_CONFIG: configFile, AGENT_MESH_DATA_DIR: path.join(root, 'data'),
      AGENT_MESH_PORT: String(gwPort), AGENT_MESH_TOKEN: '', AGENT_MESH_HOST: '127.0.0.1', FAKE_AGY_LOG: fakeAgyLog,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  gateway.stdout.on('data', (d) => logs.push(String(d)))
  gateway.stderr.on('data', (d) => logs.push(String(d)))
  let health
  for (let i = 0; i < 80; i++) {
    await sleep(150)
    try {
      const res = await fetch(`http://127.0.0.1:${gwPort}/health`)
      if (res.ok) { health = await res.json(); break }
    } catch { /* starting */ }
  }
  assert.equal(health?.ok, true, 'gateway should start: ' + logs.join('').slice(-1000))
  assert.deepEqual(health.agents.sort(), ['antigravity', 'antigravity-desktop'])
  const base = `http://127.0.0.1:${gwPort}`
  const agyCalls = () => fs.readFileSync(fakeAgyLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

  // ---- CLI: new conversation ----
  const cliNew = await sendAndWait(base, 'antigravity', 'hello cli', { timeoutMs: 15000 })
  assert.equal(cliNew.status, 'done', JSON.stringify(cliNew) + logs.join('').slice(-800))
  assert.equal(cliNew.result?.text, 'FAKE_OK:new')
  assert.equal(cliNew.result?.sessionId, 'fake-conv-1')
  assert.equal(cliNew.result?.meta?.transport, 'agy-cli')
  assert.equal(cliNew.result?.meta?.status, 'SUCCESS')
  assert.equal(cliNew.result?.meta?.parseErrors, 0)
  let calls = agyCalls()
  let last = calls[calls.length - 1]
  assert.ok(last.argv.includes('--input-format') && last.argv.includes('stream-json'))
  assert.ok(last.argv.includes('--disable-slash-commands'))
  assert.ok(last.argv.includes('--conversation') === false, 'new conversation must not pass --conversation')
  assert.equal(last.argv[last.argv.indexOf('--model') + 1], 'fake-model')
  assert.ok(last.argv.includes('--print-timeout'))
  assert.equal(last.argv[last.argv.indexOf('--print-timeout') + 1], '13s', 'CLI deadline should be slightly smaller than 15s')
  assert.deepEqual(JSON.parse(last.input.trim()), { event: 'user', message: { content: 'hello cli' } })

  // ---- CLI: resume ----
  const cliResume = await sendAndWait(base, 'antigravity', 'follow up', { session: 'fake-conv-9', model: 'override-model', timeoutMs: 15000 })
  assert.equal(cliResume.status, 'done', JSON.stringify(cliResume))
  assert.equal(cliResume.result?.text, 'FAKE_OK:resumed')
  assert.equal(cliResume.result?.sessionId, 'fake-conv-9')
  assert.equal(cliResume.result?.meta?.numTurns, 2)
  last = agyCalls().pop()
  assert.equal(last.argv[last.argv.indexOf('--conversation') + 1], 'fake-conv-9')
  assert.equal(last.argv[last.argv.indexOf('--model') + 1], 'override-model')

  // ---- CLI: non-SUCCESS envelope is an error even with exit 0 ----
  const cliBad = await sendAndWait(base, 'antigravity', 'hi', { model: 'bad-model', timeoutMs: 15000 })
  assert.equal(cliBad.status, 'error')
  assert.match(cliBad.error, /invalid model selection/)
  assert.match(cliBad.error, /ERROR/)

  // ---- CLI: missing result event is an error, not a fake success ----
  const cliNoResult = await sendAndWait(base, 'antigravity', 'hi', { model: 'no-result', timeoutMs: 15000 })
  assert.equal(cliNoResult.status, 'error')
  assert.match(cliNoResult.error, /no result event/)

  // ---- CLI: timeout kills the process and reports error ----
  const cliHang = await sendAndWait(base, 'antigravity', 'hi', { model: 'hang', timeoutMs: 1200 })
  assert.equal(cliHang.status, 'error')
  assert.match(cliHang.error, /timeout after/)
  assert.ok(cliHang.elapsedMs < 8000, 'timeout should happen promptly: ' + cliHang.elapsedMs)

  // ---- desktop: existing conversation, --as-user, skip tool-call progress ----
  const deskResume = await sendAndWait(base, 'antigravity-desktop', 'follow up 你好', { session: 'conv-existing', timeoutMs: 20000 })
  assert.equal(deskResume.status, 'done', JSON.stringify(deskResume) + logs.join('').slice(-800))
  assert.equal(deskResume.result?.sessionId, 'conv-existing')
  assert.equal(deskResume.result?.text, 'desktop reply: follow up 你好')
  assert.equal(deskResume.result?.meta?.transport, 'antigravity-desktop')
  assert.equal(deskResume.result?.meta?.role, 'USER_INPUT')
  assert.equal(deskResume.result?.meta?.userStep, 2)
  assert.equal(deskResume.result?.meta?.replyStep, 4)
  const sendUserCalls = fake.calls.filter((c) => c.pathname === '/send-user')
  assert.equal(sendUserCalls.length, 1)
  assert.equal(sendUserCalls[0].body.conversationId, 'conv-existing')
  assert.equal(sendUserCalls[0].body.message, 'follow up 你好')

  // ---- desktop: busy target must not be sent to ----
  const deskBusy = await sendAndWait(base, 'antigravity-desktop', 'should not send', { session: 'conv-busy', timeoutMs: 5000 })
  assert.equal(deskBusy.status, 'error')
  assert.match(deskBusy.error, /RUN_STATE_RUNNING/)
  assert.equal(fake.calls.filter((c) => c.pathname === '/send-user').length, 1, 'busy target must not receive send-user')

  // ---- desktop: new conversation ----
  const deskNew = await sendAndWait(base, 'antigravity-desktop', 'brand new task', { timeoutMs: 20000 })
  assert.equal(deskNew.status, 'done', JSON.stringify(deskNew))
  assert.equal(deskNew.result?.sessionId, 'conv-new-1')
  assert.equal(deskNew.result?.text, 'new desktop reply: brand new task')
  assert.equal(deskNew.result?.meta?.role, 'USER_INPUT')
  const createCall = fake.calls.find((c) => c.pathname === '/conversations/create')
  assert.equal(createCall.body.model, 'flash')
  assert.ok(createCall.body.title.startsWith('mesh: '))
  assert.deepEqual(createCall.body.prompt, [{ text: 'brand new task' }])

  // ---- desktop: sessions list ----
  const sessionsRes = await fetch(base + '/agents/antigravity-desktop/sessions?limit=5')
  const sessions = await sessionsRes.json()
  assert.equal(sessions.supported, true)
  const ids = sessions.sessions.map((s) => s.id)
  assert.ok(ids.includes('conv-existing') && ids.includes('conv-new-1') && ids.includes('conv-busy'))
  assert.equal(sessions.sessions.find((s) => s.id === 'conv-existing').title, 'Existing')

  // ---- desktop: message length limit (Windows command line) ----
  const deskLong = await sendAndWait(base, 'antigravity-desktop', 'x'.repeat(25000), { timeoutMs: 5000 })
  assert.equal(deskLong.status, 'error')
  assert.match(deskLong.error, /超过上限|超过上限 24000|超过上限/)

  // ---- sessions endpoint unsupported for CLI ----
  const cliSessions = await (await fetch(base + '/agents/antigravity/sessions')).json()
  assert.equal(cliSessions.supported, false)

  console.log('antigravity.test.mjs: ALL OK')
} finally {
  if (gateway) {
    gateway.kill()
    await Promise.race([new Promise((resolve) => gateway.once('exit', resolve)), sleep(2000)])
  }
  for (const t of timers) clearTimeout(t)
  if (bridgeServer) await new Promise((resolve) => bridgeServer.close(resolve))
  fs.rmSync(root, { recursive: true, force: true })
}
