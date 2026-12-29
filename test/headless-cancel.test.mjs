/**
 * Standalone gateway tests for headless DSH tasks and task cancellation:
 *  - DSH headless --json stream yields the new sessionId and final text;
 *    plain (non-JSON) output falls back to the legacy behavior.
 *  - POST /tasks/:id/cancel kills only that task's child process tree
 *    (parent + grandchild), marks the task cancelled, is idempotent, and
 *    leaves other tasks, a bystander process and the gateway itself alive.
 *  - Non-child tasks (DSH injectUrl path) and finished tasks return 409.
 *
 * Run: node test/headless-cancel.test.mjs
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-headless-test-'))
const pidsFile = path.join(root, 'pids.jsonl')
const fakeDsh = path.join(root, 'fake-dsh.mjs')
const fakeAgy = path.join(root, 'fake-agy.mjs')
const cleanup = []
let gateway = null
let bystander = null
let injectServer = null
try {
  fs.writeFileSync(
    fakeDsh,
    [
      "import fs from 'node:fs'",
      "import { spawn } from 'node:child_process'",
      "let input = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => { input += c })",
      "process.stdin.on('end', () => {",
      '  const msg = input',
      "  if (msg.includes('FAKE_DSH_JSON')) {",
      "    console.log(JSON.stringify({ type: 'session', sessionId: 'session-fake-json-001', cwd: process.cwd() }))",
      "    console.log(JSON.stringify({ type: 'assistant_delta', text: 'partial' }))",
      "    console.log(JSON.stringify({ type: 'final', sessionId: 'session-fake-json-001', reason: { kind: 'completed' }, text: 'FAKE_DSH_JSON_OK' }))",
      '    return',
      '  }',
      "  if (msg.includes('FAKE_DSH_PLAIN')) {",
      "    console.log('FAKE_DSH_PLAIN_OK')",
      '    return',
      '  }',
      "  if (msg.includes('FAKE_DSH_SLOW_OK')) {",
      "    console.log(JSON.stringify({ type: 'session', sessionId: 'session-fake-slow', cwd: process.cwd() }))",
      '    setTimeout(() => {',
      "      console.log(JSON.stringify({ type: 'final', sessionId: 'session-fake-slow', reason: { kind: 'completed' }, text: 'FAKE_DSH_SLOW_OK' }))",
      '    }, 1600)',
      '    return',
      '  }',
      "  if (msg.includes('FAKE_DSH_LONG_CANCEL')) {",
      "    console.log(JSON.stringify({ type: 'session', sessionId: 'session-fake-long', cwd: process.cwd() }))",
      "    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })",
      "    fs.appendFileSync(process.env.FAKE_PIDS_FILE, JSON.stringify({ tag: 'dsh-long', parentPid: process.pid, grandPid: grand.pid }) + '\\n')",
      '    setInterval(() => {}, 1000)',
      '    return',
      '  }',
      "  console.error('fake dsh: unknown request')",
      '  process.exit(2)',
      '})',
    ].join('\n'),
    'utf8',
  )
  fs.writeFileSync(
    fakeAgy,
    [
      "import fs from 'node:fs'",
      "import { spawn } from 'node:child_process'",
      "let input = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => { input += c })",
      "process.stdin.on('end', () => {",
      "  let content = ''",
      '  try { content = JSON.parse(input).message.content } catch {}',
      "  if (String(content).includes('FAKE_AGY_LONG')) {",
      "    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })",
      "    fs.appendFileSync(process.env.FAKE_PIDS_FILE, JSON.stringify({ tag: 'antigravity-long', parentPid: process.pid, grandPid: grand.pid }) + '\\n')",
      '    setInterval(() => {}, 1000)',
      '    return',
      '  }',
      "  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-fake-1', response: 'FAKE_AGY_OK' } }))",
      '})',
    ].join('\n'),
    'utf8',
  )

  let injectRequested = 0
  injectServer = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      injectRequested += 1
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, text: 'INJECT_OK', requestId: 'req-fake' }))
      }, 1400)
    })
  })
  await new Promise((resolve) => injectServer.listen(0, '127.0.0.1', resolve))
  const injectPort = injectServer.address().port
  cleanup.push(() => injectServer.close())

  // A process that belongs to no mesh task must never be touched by cancel.
  bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  cleanup.push(() => {
    try {
      bystander.kill()
    } catch {
      /* already gone */
    }
  })
  assert.ok(isAlive(bystander.pid), 'bystander should start')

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
          dsh: { type: 'dsh', exe: process.execPath, cliPath: fakeDsh, cwd: root },
          'dsh-inject': { type: 'dsh', injectUrl: `http://127.0.0.1:${injectPort}/dsh-mesh/inject`, cwd: root },
          antigravity: {
            type: 'antigravity',
            command: process.execPath,
            commandArgs: [fakeAgy],
            cwd: root,
            timeoutMs: 30000,
          },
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
      FAKE_PIDS_FILE: pidsFile,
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

  const readPids = async (tag) => {
    if (!fs.existsSync(pidsFile)) return null
    const rows = fs
      .readFileSync(pidsFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
    return rows.find((row) => row.tag === tag) || null
  }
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

  // 1) DSH headless --json: new session id + final text (not intermediate events).
  const jsonSend = await send('dsh', 'FAKE_DSH_JSON')
  assert.equal(jsonSend.status, 202)
  const jsonTask = await waitTerminal(jsonSend.body.taskId, 'dsh json task')
  assert.equal(jsonTask.status, 'done', JSON.stringify(jsonTask))
  assert.equal(jsonTask.result?.text, 'FAKE_DSH_JSON_OK')
  assert.equal(jsonTask.result?.sessionId, 'session-fake-json-001')
  assert.equal(jsonTask.session, 'session-fake-json-001')
  assert.equal(jsonTask.result?.meta?.headlessJson, true)
  assert.equal(jsonTask.result?.meta?.transport, 'dsh-headless-json')
  assert.equal(jsonTask.cancellable, false)
  assert.equal(jsonTask.cancelledAt, null)

  // 2) Plain non-JSON output still falls back to the legacy text/session behavior.
  const plainSend = await send('dsh', 'FAKE_DSH_PLAIN')
  const plainTask = await waitTerminal(plainSend.body.taskId, 'dsh plain task')
  assert.equal(plainTask.status, 'done', JSON.stringify(plainTask))
  assert.equal(plainTask.result?.text, 'FAKE_DSH_PLAIN_OK')
  assert.equal(plainTask.result?.sessionId, null)
  assert.equal(plainTask.session, null)
  assert.equal(plainTask.result?.meta?.headlessJson, false)

  // 3) A running injectUrl task has no child process: cancel must be refused
  //    and the injection must still finish normally.
  const injectSend = await send('dsh-inject', 'INJECT_PLEASE', { session: 'session-inject-1' })
  assert.equal(injectSend.status, 202)
  await waitFor(
    async () => {
      const t = await getTask(injectSend.body.taskId)
      return t.status === 'running' && injectRequested > 0
    },
    { label: 'inject task running' },
  )
  const injectCancel = await cancel(injectSend.body.taskId)
  assert.equal(injectCancel.status, 409)
  assert.equal(injectCancel.body.error, 'not_cancellable')
  assert.equal(injectCancel.body.status, 'running')
  const injectTask = await waitTerminal(injectSend.body.taskId, 'inject task done', 8000)
  assert.equal(injectTask.status, 'done', JSON.stringify(injectTask))
  assert.equal(injectTask.result?.text, 'INJECT_OK')
  assert.equal(injectTask.result?.meta?.injected, true)

  // 4) Cancel a running DSH headless task: status cancelled, child tree dead,
  //    concurrent headless task and bystander process unaffected.
  const longSend = await send('dsh', 'FAKE_DSH_LONG_CANCEL')
  const slowSend = await send('dsh', 'FAKE_DSH_SLOW_OK')
  const longRunning = await waitFor(
    async () => {
      const t = await getTask(longSend.body.taskId)
      return t.status === 'running' && t.cancellable === true ? t : null
    },
    { label: 'long dsh cancellable' },
  )
  assert.equal(longRunning.cancellable, true)
  const longPids = await waitFor(async () => await readPids('dsh-long'), { label: 'dsh-long pids' })
  assert.ok(isAlive(longPids.parentPid), 'fake dsh parent should be alive before cancel')
  assert.ok(isAlive(longPids.grandPid), 'fake dsh grandchild should be alive before cancel')

  const cancelLong = await cancel(longSend.body.taskId)
  assert.equal(cancelLong.status, 200, JSON.stringify(cancelLong))
  assert.equal(cancelLong.body.id, longSend.body.taskId)
  assert.equal(cancelLong.body.status, 'cancelled')
  assert.equal(cancelLong.body.cancellable, false)
  assert.equal(cancelLong.body.result, null)
  assert.equal(cancelLong.body.error, null)
  assert.equal(cancelLong.body.cancelReason, 'user')
  assert.equal(typeof cancelLong.body.cancelledAt, 'string')
  assert.equal(typeof cancelLong.body.finishedAt, 'string')
  assert.equal(typeof cancelLong.body.durationMs, 'number')

  await waitFor(async () => !isAlive(longPids.parentPid) && !isAlive(longPids.grandPid), {
    timeout: 6000,
    label: 'dsh-long process tree dead',
  })
  const cancelledView = await getTask(longSend.body.taskId)
  assert.equal(cancelledView.status, 'cancelled')
  assert.equal(cancelledView.cancellable, false)
  const diskTask = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks', longSend.body.taskId + '.json'), 'utf8'))
  assert.equal(diskTask.status, 'cancelled')

  // Repeat cancel is idempotent.
  const cancelAgain = await cancel(longSend.body.taskId)
  assert.equal(cancelAgain.status, 200)
  assert.equal(cancelAgain.body.status, 'cancelled')

  // The other headless task completes normally.
  const slowTask = await waitTerminal(slowSend.body.taskId, 'slow dsh task done', 10000)
  assert.equal(slowTask.status, 'done', JSON.stringify(slowTask))
  assert.equal(slowTask.result?.text, 'FAKE_DSH_SLOW_OK')
  assert.equal(slowTask.result?.sessionId, 'session-fake-slow')

  // Already-finished task: 409. Unknown task: 404.
  const cancelDone = await cancel(slowSend.body.taskId)
  assert.equal(cancelDone.status, 409)
  assert.equal(cancelDone.body.error, 'not_cancellable')
  assert.equal(cancelDone.body.status, 'done')
  const cancelMissing = await cancel('t_does_not_exist')
  assert.equal(cancelMissing.status, 404)
  assert.equal(cancelMissing.body.error, 'task not found')

  // The bystander process and the gateway itself survive all cancellations.
  assert.ok(isAlive(bystander.pid), 'bystander process must survive task cancellation')
  const healthAfter = await (await fetch(base + '/health')).json()
  assert.equal(healthAfter.ok, true)

  // 5) Antigravity CLI (runAgyStream) uses the same cancel machinery.
  const agySend = await send('antigravity', 'FAKE_AGY_LONG')
  assert.equal(agySend.status, 202)
  await waitFor(
    async () => {
      const t = await getTask(agySend.body.taskId)
      return t.status === 'running' && t.cancellable === true ? t : null
    },
    { label: 'antigravity long cancellable' },
  )
  const agyPids = await waitFor(async () => await readPids('antigravity-long'), { label: 'antigravity pids' })
  assert.ok(isAlive(agyPids.parentPid), 'fake agy parent should be alive before cancel')
  assert.ok(isAlive(agyPids.grandPid), 'fake agy grandchild should be alive before cancel')
  const cancelAgy = await cancel(agySend.body.taskId)
  assert.equal(cancelAgy.status, 200, JSON.stringify(cancelAgy))
  assert.equal(cancelAgy.body.status, 'cancelled')
  assert.equal(cancelAgy.body.cancellable, false)
  await waitFor(async () => !isAlive(agyPids.parentPid) && !isAlive(agyPids.grandPid), {
    timeout: 6000,
    label: 'antigravity process tree dead',
  })
  assert.ok(isAlive(bystander.pid), 'bystander process must survive antigravity cancellation')

  console.log('headless-cancel.test.mjs: ALL OK')
} finally {
  for (const fn of cleanup.reverse()) {
    try {
      await fn()
    } catch {
      /* ignore cleanup errors */
    }
  }
  await sleep(300)
  fs.rmSync(root, { recursive: true, force: true })
}
