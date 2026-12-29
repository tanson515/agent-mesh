/**
 * agent-mesh — DSH Host plugin for the cross-agent, cross-machine task bus.
 *
 * The plugin contributes:
 *  - `POST /dsh-mesh/inject` and `GET /dsh-mesh/session-tail` on DSH's
 *    owner-authenticated WebServer (for other local tools that already have a
 *    DSH owner session);
 *  - a managed agent-mesh gateway process, auto-started with the plugin and
 *    wired to DSH's sessionController over Node IPC, so the gateway can post
 *    into desktop sessions without an unauthenticated HTTP round trip.
 *
 * Gateway config defaults to `$DSH_HOME/agent-mesh/agents.json`
 * (override: AGENT_MESH_CONFIG). Task history and logs stay under
 * `$DSH_HOME/agent-mesh/{data,logs}`.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const GATEWAY_SCRIPT = path.join(ROOT, 'gateway.mjs')
const PATH = '/dsh-mesh/inject'
const MAX_BODY = 1024 * 1024
const DEFAULT_WAIT_MS = 300_000
const POLL_MS = 1500

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function rejectNonOwner(res, peer) {
  if (peer?.principal?.kind === 'owner') return false
  sendJson(res, 403, { error: 'forbidden' })
  return true
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(new Error('invalid JSON body: ' + error.message))
      }
    })
    req.on('error', reject)
  })
}

function newRequestId() {
  return 'mesh_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function textOfMessage(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') parts.push(part)
    else if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n').trim()
}

/** Surface event message: either data.message or data itself is the message. */
function textOfEvent(event) {
  const data = event?.data ?? event?.payload
  return textOfMessage(data?.message ?? data)
}

/**
 * Wait until our message has been processed: idle session, our message visible
 * in the surface log, and an assistant reply after it. Matching is by exact
 * message text because runtime reminders also appear as user/message.
 */
async function waitForOurTurn(ctx, sessionId, message, timeoutMs) {
  const started = Date.now()
  const expected = message.trim()
  const controller = new AbortController()
  const guard = setTimeout(() => controller.abort(), timeoutMs + 5000)
  try {
    for (;;) {
      if (controller.signal.aborted) throw new Error('aborted')
      if (Date.now() - started > timeoutMs) throw new Error('wait timeout after ' + timeoutMs + 'ms')
      const state = await ctx.sessionController.state({ sessionId }, controller.signal)
      const busy = Boolean(state?.running) || Boolean(state?.queue && state.queue.length)
      if (!busy) {
        const snapshot = await ctx.sessionQuery.readSurface(sessionId)
        const events = Array.isArray(snapshot?.events) ? snapshot.events : []
        let userSeq = null
        for (const event of events) {
          if (event?.type !== 'user/message') continue
          if (textOfEvent(event) === expected) userSeq = event.seq
        }
        if (userSeq != null) {
          let reply = ''
          for (const event of events) {
            if (event?.type !== 'assistant/message') continue
            if (event.seq != null && event.seq <= userSeq) continue
            const candidate = textOfEvent(event)
            if (candidate) reply = candidate
          }
          if (reply) return reply
        }
      }
      await delay(POLL_MS)
    }
  } finally {
    clearTimeout(guard)
  }
}

function badRequest(message) {
  const error = new Error(message)
  error.statusCode = 400
  return error
}

async function performInject(ctx, body) {
  const sessionId = String(body?.sessionId || '').trim()
  const message = String(body?.message || '').trim()
  if (!sessionId || !message) throw badRequest('sessionId and message are required')
  const mode = body.mode === 'steer' ? 'steer' : 'queue'
  const wait = body.wait === true
  const waitMs = Math.min(
    Math.max(Number(body.timeoutMs) || DEFAULT_WAIT_MS, 1000),
    3_600_000,
  )
  const requestId = newRequestId()
  // sessionController.prompt takes an AbortSignal as its second argument.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30000)
  let result
  try {
    result = await ctx.sessionController.prompt(
      {
        requestId,
        sessionId,
        mode,
        content: [{ type: 'text', text: message }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      controller.signal,
    )
  } finally {
    clearTimeout(timer)
  }

  let text = ''
  let waitTimeout = false
  let waitError = null
  if (wait) {
    try {
      text = await waitForOurTurn(ctx, sessionId, message, waitMs)
    } catch (error) {
      waitTimeout = true
      waitError = String(error?.message || error)
    }
  }

  return {
    ok: true,
    requestId,
    sessionId,
    mode,
    result: result ?? null,
    text,
    waitTimeout,
    waitError,
  }
}

function resolveMeshPaths() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const meshHome = process.env.AGENT_MESH_HOME || path.join(dshHome, 'agent-mesh')
  return {
    dshHome,
    meshHome,
    configPath: process.env.AGENT_MESH_CONFIG || path.join(meshHome, 'agents.json'),
    dataDir: process.env.AGENT_MESH_DATA_DIR || path.join(meshHome, 'data'),
    logsDir: path.join(meshHome, 'logs'),
  }
}

function loadOrCreateConfig(paths, log) {
  if (fs.existsSync(paths.configPath)) {
    return JSON.parse(fs.readFileSync(paths.configPath, 'utf8'))
  }
  const initial = {
    machine: os.hostname(),
    host: '127.0.0.1',
    port: 4317,
    token: '',
    defaultTimeoutMs: 1800000,
    agents: {
      dsh: { type: 'dsh' },
    },
    remotes: {},
  }
  fs.mkdirSync(path.dirname(paths.configPath), { recursive: true })
  fs.writeFileSync(paths.configPath, JSON.stringify(initial, null, 2) + '\n', 'utf8')
  log(`created default config at ${paths.configPath}`)
  return initial
}

async function probeGateway(host, port) {
  const probeHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  const authority = String(probeHost).includes(':') ? `[${probeHost}]` : probeHost
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1200)
  try {
    const response = await fetch(`http://${authority}:${port}/health`, { signal: controller.signal })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function startGateway(ctx, { log, warn }) {
  const paths = resolveMeshPaths()
  let cfg
  try {
    cfg = loadOrCreateConfig(paths, log)
  } catch (error) {
    warn(`config ${paths.configPath} could not be read; gateway not started: ${error?.message || error}`)
    return null
  }
  const port = Number(process.env.AGENT_MESH_PORT || cfg.port || 4317)
  const host = String(process.env.AGENT_MESH_HOST || cfg.host || '127.0.0.1')
  const existing = await probeGateway(host, port)
  if (existing?.ok) {
    if (existing.ipc) {
      log(`agent-mesh gateway already running on ${host}:${port} (version ${existing.version || '?'})`)
    } else {
      warn(
        `an external agent-mesh gateway is already listening on ${host}:${port}; ` +
          'the DSH-managed gateway was not started, so DSH session injection will fall back to headless. ' +
          'Stop the standalone gateway and reload this plugin to use DSH IPC injection.',
      )
    }
    return null
  }

  fs.mkdirSync(paths.dataDir, { recursive: true })
  fs.mkdirSync(paths.logsDir, { recursive: true })
  const logFile = path.join(paths.logsDir, 'gateway.log')
  const logStream = fs.createWriteStream(logFile, { flags: 'a' })
  const env = {
    ...process.env,
    AGENT_MESH_CONFIG: paths.configPath,
    AGENT_MESH_DATA_DIR: paths.dataDir,
    AGENT_MESH_DSH_IPC: '1',
    AGENT_MESH_MANAGED_BY: 'dsh-plugin',
    DSH_HOME: paths.dshHome,
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'

  let child
  try {
    child = spawn(process.execPath, [GATEWAY_SCRIPT], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    })
  } catch (error) {
    logStream.end()
    warn(`failed to spawn agent-mesh gateway: ${error?.message || error}`)
    return null
  }

  let stopped = false
  child.stdout?.pipe(logStream, { end: false })
  child.stderr?.pipe(logStream, { end: false })
  child.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return
    const id = msg.id
    if (msg.type === 'agent-mesh:inject') {
      try {
        const result = await performInject(ctx, msg.payload || {})
        if (child.connected) child.send({ type: 'agent-mesh:ipc-result', id, ok: true, result })
      } catch (error) {
        const message = String(error?.message || error)
        if (error?.statusCode !== 400) warn(`gateway injection failed: ${message}`)
        if (child.connected) child.send({ type: 'agent-mesh:ipc-result', id, ok: false, error: message })
      }
      return
    }
    if (msg.type === 'agent-mesh:dsh-sessions') {
      try {
        const result = await listDshSessions(ctx, msg.payload?.limit)
        if (child.connected) child.send({ type: 'agent-mesh:ipc-result', id, ok: true, result })
      } catch (error) {
        const message = String(error?.message || error)
        warn(`gateway dsh-sessions failed: ${message}`)
        if (child.connected) child.send({ type: 'agent-mesh:ipc-result', id, ok: false, error: message })
      }
    }
  })
  child.on('error', (error) => {
    warn(`agent-mesh gateway process error: ${error?.message || error}`)
  })
  child.on('exit', (code, signal) => {
    if (!stopped) {
      warn(`agent-mesh gateway exited (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}); log: ${logFile}`)
    }
    logStream.end()
  })

  // Report readiness asynchronously; apply() stays non-blocking.
  ;(async () => {
    for (let i = 0; i < 40 && !stopped; i++) {
      await delay(250)
      const health = await probeGateway(host, port)
      if (health?.ok && health.ipc) {
        log(`agent-mesh gateway ready on ${host}:${port} (version ${health.version || '?'})`)
        return
      }
    }
    if (!stopped) warn(`agent-mesh gateway did not become ready on ${host}:${port}; check ${logFile}`)
  })()

  log(`started agent-mesh gateway (${host}:${port}); config: ${paths.configPath}; log: ${logFile}`)
  return {
    child,
    stop() {
      if (stopped) return
      stopped = true
      try {
        if (child.connected) child.send({ type: 'agent-mesh:shutdown' })
      } catch {
        /* ignore */
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* already gone */
        }
      }, 1500)
      killTimer.unref?.()
    },
  }
}

function archivedDshSessionIds(ctx) {
  try {
    const ids = ctx.workspaceRegistry?.archivedSessionIds
    if (Array.isArray(ids)) return new Set(ids.map(String))
  } catch {
    /* fall through to the read-only file */
  }
  try {
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const raw = JSON.parse(fs.readFileSync(path.join(dshHome, 'storages', 'workspace.json'), 'utf8'))
    const ids = raw?.global?.archivedSessionIds
    if (Array.isArray(ids)) return new Set(ids.map(String))
  } catch {
    /* no archive set available */
  }
  return new Set()
}

/**
 * Read-only DSH session listing through the host's own services.
 * DSH 0.3.0-rc.5 and 0.4.x both provide:
 *   sessionController.list({}, signal) -> { items: SessionSummary[] }
 *   sessionQuery.readTitleSnapshots(ids, signal) -> [{ sessionId, status, value: { session, title? } }]
 *   workspaceRegistry.archivedSessionIds
 * Blank and archived Sessions are omitted; sessions are returned newest first.
 */
async function listDshSessions(ctx, rawLimit) {
  const limit = Math.min(Math.max(Number(rawLimit) || 20, 1), 200)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  try {
    const response = await ctx.sessionController.list({}, controller.signal)
    const items = Array.isArray(response?.items) ? response.items : []
    const archived = archivedDshSessionIds(ctx)
    const candidates = items
      .filter((s) => s && s.sessionId && s.blank !== true && !archived.has(String(s.sessionId)))
      .slice(0, limit)
    const observations = new Map()
    if (candidates.length && typeof ctx.sessionQuery?.readTitleSnapshots === 'function') {
      try {
        const results = await ctx.sessionQuery.readTitleSnapshots(
          candidates.map((s) => String(s.sessionId)),
          controller.signal,
        )
        for (const entry of Array.isArray(results) ? results : []) {
          if (entry?.status === 'fulfilled') observations.set(String(entry.sessionId), entry.value || {})
        }
      } catch (error) {
        if (controller.signal.aborted) throw error
        /* title/createdAt are optional; keep the list without them */
      }
    }
    return candidates
      .map((s) => {
        const observed = observations.get(String(s.sessionId)) || {}
        const header = observed.session || {}
        return {
          id: String(s.sessionId),
          title: observed.title?.title ?? null,
          cwd: s.cwd ?? header.cwd ?? null,
          createdAt: typeof header.createdAt === 'number' ? header.createdAt : null,
          updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : null,
          running: Boolean(s.running),
        }
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  } finally {
    clearTimeout(timer)
  }
}

export const inject = ['webServer', 'sessionController', 'sessionQuery', 'workspaceRegistry']

export function apply(ctx) {
  const log = (message) => {
    try {
      ctx.logger?.info?.(`agent-mesh: ${message}`)
    } catch {
      /* logging must never break the plugin */
    }
  }
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(new Error(`agent-mesh: ${message}`))
    } catch {
      /* ignore */
    }
  }

  // Auto-start the bundled gateway. If one is already listening on the
  // configured port we leave it alone and explain if it cannot do IPC.
  ctx.effect(() => {
    let disposed = false
    let handle = null
    startGateway(ctx, { log, warn }).then(
      (started) => {
        if (!started) return
        if (disposed) started.stop()
        else handle = started
      },
      (error) => warn(`gateway startup failed: ${error?.message || error}`),
    )
    return () => {
      disposed = true
      handle?.stop()
      handle = null
    }
  }, 'agent-mesh: bundled gateway')

  // Read-only debug endpoint.
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-mesh/session-tail',
        auth: 'required',
        async handler(req, res, peer) {
          if (rejectNonOwner(res, peer)) return
          try {
            const url = new URL(req.url, 'http://127.0.0.1')
            const sessionId = String(url.searchParams.get('sessionId') || '').trim()
            const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 8, 1), 50)
            if (!sessionId) {
              sendJson(res, 400, { error: 'sessionId is required' })
              return
            }
            const snapshot = await ctx.sessionQuery.readSurface(sessionId)
            const events = Array.isArray(snapshot?.events) ? snapshot.events : []
            const tail = events.slice(-limit).map((event) => ({
              type: event?.type,
              seq: event?.seq,
              text: textOfEvent(event),
            }))
            let logTail = []
            try {
              const logData = await ctx.sessionQuery.readSession(sessionId)
              logTail = (logData?.events || []).slice(-Math.min(limit, 12)).map((event) => ({
                type: event?.type,
                seq: event?.seq,
                raw: JSON.stringify(event?.data ?? event?.payload ?? null).slice(0, 600),
              }))
            } catch {
              /* optional */
            }
            sendJson(res, 200, { ok: true, sessionId, total: events.length, tail, logTail })
          } catch (error) {
            sendJson(res, 500, { error: 'tail-failed', message: String(error?.message || error) })
          }
        },
      }),
    'agent-mesh: GET /dsh-mesh/session-tail',
  )

  // Owner-authenticated injection route (kept for callers that already have a
  // DSH owner session). The managed gateway uses the IPC path above instead.
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: PATH,
        auth: 'required',
        async handler(req, res, peer) {
          if (rejectNonOwner(res, peer)) return
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' })
            res.end()
            return
          }
          try {
            const body = await readBody(req)
            const result = await performInject(ctx, body)
            sendJson(res, 200, result)
          } catch (error) {
            const message = String(error?.message || error)
            if (error?.statusCode === 400) {
              sendJson(res, 400, { error: message })
              return
            }
            try {
              ctx.logger?.warn?.(new Error('agent-mesh inject: ' + message))
            } catch {
              /* logging must never break the response */
            }
            sendJson(res, 500, { error: 'inject-failed', message })
          }
        },
      }),
    'agent-mesh: POST ' + PATH,
  )
}
