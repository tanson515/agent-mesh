/**
 * Regression for resuming an existing opencode v2 session via agent-mesh.
 * Bug: opencodeSend set isV2 only on the new-session path, so a provided
 * session fell through to the old v1 prompt_async route and got HTTP 405.
 *
 * This launches the real gateway against a small fake opencode v2 HTTP
 * server with a full (50-message) window; a v1 route hit is an immediate
 * failure, and the reply evicts old messages so a count-based baseline
 * (the second live bug) hangs instead of completing.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-opencode-test-'))
const gatewayFile = path.join(import.meta.dirname, '..', 'gateway.mjs')
const auth = 'Basic ' + Buffer.from('opencode:test-secret').toString('base64')
let gateway
let opencodeServer
let pendingReply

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

try {
  // A full 50-message window: adding two new assistant messages evicts two old ones,
  // so the assistant count stays 50. Count-based detection hung forever (real bug).
  const messages = Array.from({ length: 50 }, (_, i) => ({
    id: 'old-' + i, type: 'assistant', finish: 'stop', time: { created: 1000 + i },
    content: [{ type: 'text', text: '旧回复' + i }],
  }))
  const promptBodies = []
  let v1Hits = 0
  let authFailures = 0
  const ocPort = await freePort()
  opencodeServer = http.createServer(async (req, res) => {
    if (req.headers.authorization !== auth) {
      authFailures += 1
      return sendJson(res, 401, { error: 'unauthorized' })
    }
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    if (pathname === '/api/session/ses_existing/message' && req.method === 'GET') {
      const data = messages.slice().sort((a, b) => b.time.created - a.time.created).slice(0, 50)
      return sendJson(res, 200, { data })
    }
    if (pathname === '/api/session/ses_existing/prompt' && req.method === 'POST') {
      const body = await readJson(req)
      promptBodies.push(body)
      messages.push({
        id: 'new-tool', type: 'assistant', finish: 'tool-calls', time: { created: 2000 },
        content: [{ type: 'text', text: '先查核实' }],
      })
      // The first assistant message after a prompt is an intermediate tool-calls message;
      // only the later stop message is the final reply. Returning the progress text early
      // is the third live bug (wrong "finished" check).
      pendingReply = setTimeout(() => {
        const finalMessage = {
          id: 'new-reply', type: 'assistant', finish: 'stop', time: { created: 2001 },
          content: [{ type: 'text', text: 'v2 续接成功：' }],
        }
        messages.push(finalMessage)
        // Real opencode first exposes finish=stop while the final text is still
        // streaming; the body is finalized and an idle marker appended later.
        setTimeout(() => {
          finalMessage.content = [{ type: 'text', text: 'v2 续接成功：' + String(body.text || '') }]
          messages.push({ id: 'new-idle', type: 'idle', time: { created: 2002 } })
        }, 250)
      }, 400)
      return sendJson(res, 200, { ok: true })
    }
    if (pathname === '/api/session' && req.method === 'GET') {
      return sendJson(res, 200, { data: [{ id: 'ses_existing' }] })
    }
    if (pathname.startsWith('/session/')) {
      v1Hits += 1
      return sendJson(res, 405, { error: 'v1 session route must not be used for v2 existing session' })
    }
    return sendJson(res, 404, { error: 'not found', pathname })
  })
  await new Promise((resolve) => opencodeServer.listen(ocPort, '127.0.0.1', resolve))

  const gwPort = await freePort()
  const configFile = path.join(root, 'agents.json')
  fs.writeFileSync(configFile, JSON.stringify({
    machine: 'test-box', host: '127.0.0.1', port: gwPort, token: '', remotes: {},
    agents: { opencode: { type: 'opencode', host: '127.0.0.1', port: ocPort, password: 'test-secret' } },
  }, null, 2))
  const logs = []
  gateway = spawn(process.execPath, [gatewayFile], {
    env: { ...process.env, AGENT_MESH_CONFIG: configFile, AGENT_MESH_DATA_DIR: path.join(root, 'data'), AGENT_MESH_PORT: String(gwPort), AGENT_MESH_TOKEN: '', AGENT_MESH_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  gateway.stdout.on('data', (d) => logs.push(String(d)))
  gateway.stderr.on('data', (d) => logs.push(String(d)))
  let health
  for (let i = 0; i < 60; i++) {
    await sleep(150)
    try {
      const res = await fetch(`http://127.0.0.1:${gwPort}/health`)
      if (res.ok) { health = await res.json(); break }
    } catch { /* starting */ }
  }
  assert.equal(health?.ok, true, 'gateway should start: ' + logs.join('').slice(-1000))

  const send = await fetch(`http://127.0.0.1:${gwPort}/send`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'opencode', session: 'ses_existing', message: '只读复核 hello', timeoutMs: 5000 }),
  })
  const created = await send.json()
  assert.equal(send.status, 202, JSON.stringify(created))
  let task
  for (let i = 0; i < 80; i++) {
    await sleep(100)
    task = await (await fetch(`http://127.0.0.1:${gwPort}/tasks/${created.taskId}`)).json()
    if (task.status === 'done' || task.status === 'error') break
  }
  assert.equal(task?.status, 'done', 'existing v2 session should complete: ' + JSON.stringify(task) + '\n' + logs.join('').slice(-1000))
  assert.equal(task.result?.sessionId, 'ses_existing')
  assert.equal(task.result?.text, 'v2 续接成功：只读复核 hello')
  assert.equal(task.result?.meta?.mode, 'v2-poll')
  assert.equal(task.result?.meta?.baselineAssistants, 50, 'fixture must exercise a full capped message window')
  assert.deepEqual(promptBodies, [{ text: '只读复核 hello' }], 'should use POST /api/session/:id/prompt {text}')
  assert.equal(v1Hits, 0, 'must not call legacy /session/:id/prompt_async for v2')
  assert.equal(authFailures, 0, 'all opencode v2 requests must carry basic auth from config')
  console.log('opencode.test.mjs: ALL OK')
} finally {
  if (gateway) {
    gateway.kill()
    await Promise.race([new Promise((resolve) => gateway.once('exit', resolve)), sleep(2000)])
  }
  clearTimeout(pendingReply)
  if (opencodeServer) await new Promise((resolve) => opencodeServer.close(resolve))
  fs.rmSync(root, { recursive: true, force: true })
}
