/**
 * End-to-end plugin/gateway test without DSH:
 *  - loads index.js with a mock DSH context,
 *  - lets it auto-spawn the bundled gateway with a temp DSH_HOME,
 *  - posts a task with a DSH session and checks that injection happened over
 *    the parent IPC channel (sessionController.prompt + reply text),
 *  - checks route auth guards and gateway cleanup on plugin dispose.
 *
 * Run: node test/plugin.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-dsh-test-'))
const port = await freePort()
const cleanup = []
try {
  const meshDir = path.join(root, 'agent-mesh')
  fs.mkdirSync(meshDir, { recursive: true })
  fs.writeFileSync(
    path.join(meshDir, 'agents.json'),
    JSON.stringify(
      {
        machine: 'test-box',
        host: '127.0.0.1',
        port,
        token: '',
        agents: { dsh: { type: 'dsh' } },
        remotes: {},
      },
      null,
      2,
    ),
  )
  process.env.DSH_HOME = root
  delete process.env.AGENT_MESH_CONFIG
  delete process.env.AGENT_MESH_DATA_DIR

  const routes = new Map()
  const calls = { prompt: [], state: [] }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanup.push(dispose)
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => {}
      },
    },
    sessionController: {
      async prompt(request, signal) {
        calls.prompt.push({ request, hasSignal: signal instanceof AbortSignal })
        return { accepted: true }
      },
      async state() {
        calls.state.push(1)
        return { running: false, queue: [] }
      },
    },
    sessionQuery: {
      async readSurface() {
        return {
          events: [
            {
              type: 'user/message',
              seq: 1,
              data: { message: { content: [{ type: 'text', text: 'hello from ipc' }] } },
            },
            {
              type: 'assistant/message',
              seq: 2,
              data: { message: { content: [{ type: 'text', text: 'ipc reply' }] } },
            },
          ],
        }
      },
      async readSession() {
        return { events: [] }
      },
    },
    logger: {
      info() {},
      warn() {},
    },
  }

  const plugin = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href)
  assert.deepEqual(plugin.inject, ['webServer', 'sessionController', 'sessionQuery'])
  plugin.apply(ctx)

  let health = null
  for (let i = 0; i < 60; i++) {
    await sleep(200)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`)
      if (response.ok) {
        health = await response.json()
        break
      }
    } catch {
      /* not ready */
    }
  }
  assert.equal(health?.ok, true, 'gateway should become ready')
  assert.equal(health.ipc, true, 'gateway should advertise DSH IPC')
  assert.equal(health.managedBy, 'dsh-plugin')

  const created = await (
    await fetch(`http://127.0.0.1:${port}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'dsh',
        session: 'session-test',
        message: 'hello from ipc',
        waitTurn: true,
        timeoutMs: 3000,
      }),
    })
  ).json()
  assert.ok(created.taskId)

  let task = null
  for (let i = 0; i < 50; i++) {
    await sleep(150)
    task = await (await fetch(`http://127.0.0.1:${port}/tasks/${created.taskId}`)).json()
    if (task.status === 'done' || task.status === 'error') break
  }
  assert.equal(task?.status, 'done', 'task should finish: ' + JSON.stringify(task))
  assert.equal(task.result?.text, 'ipc reply')
  assert.equal(task.result?.meta?.transport, 'dsh-plugin-ipc')
  assert.equal(task.result?.meta?.injected, true)
  assert.equal(calls.prompt.length, 1)
  assert.equal(calls.prompt[0].hasSignal, true)

  const tailRoute = routes.get('/dsh-mesh/session-tail')
  const injectRoute = routes.get('/dsh-mesh/inject')
  assert.ok(tailRoute?.auth === 'required' && injectRoute?.auth === 'required')
  const fakeRes = () => {
    const out = { status: 0, body: '' }
    out.writeHead = (status) => {
      out.status = status
    }
    out.end = (chunk) => {
      if (chunk) out.body += chunk
    }
    return out
  }
  const tailRes = fakeRes()
  await tailRoute.handler(
    { method: 'GET', url: '/dsh-mesh/session-tail?sessionId=session-test&limit=2' },
    tailRes,
    { principal: { kind: 'owner' } },
  )
  assert.equal(tailRes.status, 200)
  assert.equal(JSON.parse(tailRes.body).tail.length, 2)

  const deniedRes = fakeRes()
  await injectRoute.handler({ method: 'POST', url: '/dsh-mesh/inject' }, deniedRes, { principal: { kind: 'viewer' } })
  assert.equal(deniedRes.status, 403)
  const methodRes = fakeRes()
  await injectRoute.handler({ method: 'GET', url: '/dsh-mesh/inject' }, methodRes, { principal: { kind: 'owner' } })
  assert.equal(methodRes.status, 405)

  // Stop the plugin-managed gateway; the port must close.
  for (const fn of cleanup.splice(0).reverse()) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
  let alive = true
  for (let i = 0; i < 20 && alive; i++) {
    await sleep(200)
    try {
      await fetch(`http://127.0.0.1:${port}/health`)
    } catch {
      alive = false
    }
  }
  assert.equal(alive, false, 'gateway should stop after plugin dispose')
  console.log('plugin.test.mjs: ALL OK')
} finally {
  for (const fn of cleanup.reverse()) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
  await sleep(800)
  fs.rmSync(root, { recursive: true, force: true })
}
