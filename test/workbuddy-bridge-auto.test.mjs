/**
 * Bundled WorkBuddy desktop bridge supervisor tests.
 *
 * The gateway auto-starts workbuddy-bridge.mjs when a workbuddy-desktop agent
 * is configured (unless disabled). These tests use a fake bridge script that
 * implements the same CLI flags and HTTP contract, and verify:
 *  1. auto-start + real adapter calls through the managed bridge + cleanup on
 *     gateway shutdown (bridge process exited, endpoint file removed);
 *  2. an already healthy external bridge is reused (not spawned twice) and is
 *     left running when the gateway exits;
 *  3. bridgeAutoStart:false / top-level workbuddyBridge.autoStart:false disable
 *     auto-start;
 *  4. a failing bridge script does not prevent the gateway from starting.
 *
 * Run: node test/workbuddy-bridge-auto.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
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

async function waitFor(fn, { timeout = 15000, interval = 80, label = 'condition' } = {}) {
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

function readLines(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mesh-wb-bridge-auto-'))
const recordsFile = path.join(root, 'bridge-records.jsonl')
const pidFile = path.join(root, 'bridge-pids.jsonl')
const fakeCwd = path.join(root, 'workbuddy-cwd')
fs.mkdirSync(fakeCwd)
const token = 'auto-bridge-token'
const fakeBridge = path.join(root, 'fake-bridge.mjs')
fs.writeFileSync(
  fakeBridge,
  String.raw`import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const argv = process.argv.slice(2);
const argVal = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
fs.appendFileSync(process.env.FAKE_BRIDGE_RECORDS_FILE, JSON.stringify({ argv, pid: process.pid }) + '\n');
if (process.env.FAKE_BRIDGE_FAIL === '1') {
  process.stderr.write('fake bridge startup failed: WorkBuddy desktop not running\n');
  process.exit(3);
}
const endpointFile = argVal('--endpoint-file');
const port = Number(argVal('--port') || 0);
const token = 'auto-bridge-token';
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, transport: 'fake-auto-bridge' });
    if (req.headers.authorization !== 'Bearer ' + token) return send(401, { error: 'unauthorized' });
    if (req.method === 'GET' && url.pathname === '/sessions') {
      return send(200, { sessions: [{ id: 'auto-sess-1', title: '自动桥会话', cwd: process.cwd(), createdAt: 1700000000000, updatedAt: 1700000005000, running: false }] });
    }
    if (req.method === 'POST' && url.pathname === '/sessions') return send(201, { sessionId: 'auto-sess-1' });
    const mm = url.pathname.match(/^\/sessions\/([^/]+)\/messages$/);
    if (req.method === 'POST' && mm) {
      const body = raw ? JSON.parse(raw) : {};
      if (String(body.text || '').includes('FAKE_AUTO_FAIL')) return send(500, { error: 'auto bridge boom' });
      return send(200, { status: 'done', sessionId: decodeURIComponent(mm[1]), text: 'AUTO_BRIDGE_REPLY_OK', meta: { model: 'fake-auto-model' } });
    }
    return send(404, { error: 'not_found' });
  });
});
server.listen(port, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + server.address().port;
  fs.mkdirSync(path.dirname(endpointFile), { recursive: true });
  fs.writeFileSync(endpointFile, JSON.stringify({ url, token }, null, 2), 'utf8');
  fs.appendFileSync(process.env.FAKE_BRIDGE_PID_FILE, JSON.stringify({ pid: process.pid, port: server.address().port }) + '\n');
});
const shutdown = () => {
  try { const cur = JSON.parse(fs.readFileSync(endpointFile, 'utf8')); if (cur.token === token) fs.unlinkSync(endpointFile); } catch {}
  server.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
  'utf8',
)

const cleanups = []
const childEnv = {
  ...process.env,
  FAKE_BRIDGE_RECORDS_FILE: recordsFile,
  FAKE_BRIDGE_PID_FILE: pidFile,
}

function writeConfig(name, obj) {
  const file = path.join(root, name + '-agents.json')
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8')
  return file
}

async function startGateway(configPath, dataDir) {
  const port = await freePort()
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  config.port = port
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')
  const child = spawn(process.execPath, [path.join(REPO, 'gateway.mjs')], {
    cwd: REPO,
    env: { ...childEnv, FAKE_BRIDGE_FAIL: process.env.FAKE_BRIDGE_FAIL || '', AGENT_MESH_CONFIG: configPath, AGENT_MESH_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  })
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  cleanups.push(() => {
    try {
      child.kill()
    } catch {
      /* already gone */
    }
  })
  const base = `http://127.0.0.1:${port}`
  try {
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
  } catch (e) {
    console.error('gateway did not start; log:\n' + log + '\nexitCode=' + child.exitCode)
    throw e
  }
  return { child, base, exited, getLog: () => log, port }
}

async function stopGateway(gw) {
  if (gw.child.exitCode !== null) return
  gw.child.send({ type: 'agent-mesh:shutdown' })
  const result = await Promise.race([gw.exited, sleep(6000).then(() => null)])
  if (!result) {
    gw.child.kill()
    await gw.exited
  }
}

async function listSessions(base) {
  const r = await fetch(base + '/agents/workbuddy-desktop/sessions?limit=5')
  return { status: r.status, body: await r.json() }
}

async function sendAndWait(base, message, extra = {}) {
  const send = await fetch(base + '/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'workbuddy-desktop', message, timeoutMs: 8000, ...extra }),
  })
  const sent = await send.json()
  assert.equal(send.status, 202, JSON.stringify(sent))
  const deadline = Date.now() + 15000
  for (;;) {
    const r = await fetch(base + '/tasks/' + sent.taskId)
    const t = await r.json()
    if (['done', 'error', 'cancelled'].includes(t.status)) return t
    if (Date.now() > deadline) throw new Error('task timeout: ' + JSON.stringify(t))
    await sleep(120)
  }
}

try {
  // ---- 1. auto-start, use the managed bridge, clean up on shutdown ---------
  {
    process.env.FAKE_BRIDGE_FAIL = ''
    const endpointFile = path.join(root, 'ep1', 'endpoint.json')
    const configPath = writeConfig('auto', {
      machine: 'test-box',
      host: '127.0.0.1',
      port: 0,
      token: '',
      defaultTimeoutMs: 8000,
      workbuddyBridge: { script: fakeBridge },
      agents: {
        'workbuddy-desktop': { type: 'workbuddy-desktop', endpointFile, cwd: fakeCwd, bridgeAutoStart: true },
      },
      remotes: {},
    })
    const gw = await startGateway(configPath, path.join(root, 'data-auto'))
    await waitFor(() => fs.existsSync(endpointFile), { label: 'managed endpoint file' })
    await waitFor(() => gw.getLog().includes('bundled WorkBuddy desktop bridge ready'), { timeout: 8000, label: 'managed bridge ready log' })
    const pidRecords = readLines(pidFile)
    assert.equal(pidRecords.length, 1, 'exactly one bridge spawned')
    const bridgePid = pidRecords[0].pid
    assert.ok(isAlive(bridgePid), 'bridge child alive')

    const rec = readLines(recordsFile)
    assert.equal(rec.length, 1)
    assert.ok(rec[0].argv.includes('--endpoint-file'))
    assert.equal(rec[0].argv[rec[0].argv.indexOf('--endpoint-file') + 1], endpointFile)
    assert.equal(rec[0].argv[rec[0].argv.indexOf('--cwd') + 1], fakeCwd)
    assert.equal(rec[0].argv[rec[0].argv.indexOf('--parent-pid') + 1], String(gw.child.pid))

    const listed = await listSessions(gw.base)
    assert.equal(listed.status, 200, JSON.stringify(listed.body))
    assert.equal(listed.body.supported, true)
    assert.equal(listed.body.sessions.length, 1)
    assert.equal(listed.body.sessions[0].id, 'auto-sess-1')

    const task = await sendAndWait(gw.base, 'hello through auto bridge')
    assert.equal(task.status, 'done', JSON.stringify(task) + '\n' + gw.getLog().slice(-2000))
    assert.equal(task.result?.text, 'AUTO_BRIDGE_REPLY_OK')
    assert.equal(task.result?.sessionId, 'auto-sess-1')
    assert.equal(task.result?.meta?.transport, 'workbuddy-desktop-bridge')
    assert.equal(task.result?.meta?.model, 'fake-auto-model')

    const failed = await sendAndWait(gw.base, 'FAKE_AUTO_FAIL')
    assert.equal(failed.status, 'error')
    assert.match(failed.error, /auto bridge boom/)

    // Calling again does not spawn a second bridge.
    await sleep(1200)
    assert.equal(readLines(recordsFile).length, 1, 'bridge not spawned twice while healthy')
    assert.equal(readLines(pidFile).length, 1)

    await stopGateway(gw)
    await waitFor(() => !isAlive(bridgePid), { timeout: 8000, label: 'managed bridge stopped with gateway' })
    await waitFor(() => !fs.existsSync(endpointFile), { timeout: 5000, label: 'managed endpoint removed' })
    assert.match(gw.getLog(), /WorkBuddy desktop bridge auto-start enabled/)
    assert.match(gw.getLog(), /bundled WorkBuddy desktop bridge ready/)
  }

  // ---- 2. reuse an already healthy external bridge -------------------------
  {
    const endpointFile = path.join(root, 'ep2', 'endpoint.json')
    const before = readLines(recordsFile).length
    const ext = spawn(process.execPath, [fakeBridge, '--port', '0', '--endpoint-file', endpointFile], {
      env: childEnv,
      stdio: 'ignore',
      windowsHide: true,
    })
    cleanups.push(() => {
      try {
        ext.kill()
      } catch {
        /* ignore */
      }
    })
    await waitFor(() => fs.existsSync(endpointFile), { label: 'external bridge endpoint' })
    await waitFor(() => readLines(recordsFile).length === before + 1, { label: 'external bridge record' })
    const extPid = readLines(pidFile).pop().pid
    const configPath = writeConfig('reuse', {
      machine: 'test-box',
      host: '127.0.0.1',
      port: 0,
      token: '',
      defaultTimeoutMs: 8000,
      workbuddyBridge: { script: fakeBridge },
      agents: { 'workbuddy-desktop': { type: 'workbuddy-desktop', endpointFile, cwd: fakeCwd } },
      remotes: {},
    })
    const gw = await startGateway(configPath, path.join(root, 'data-reuse'))
    await waitFor(() => gw.getLog().includes('reusing existing WorkBuddy desktop bridge'), { timeout: 8000, label: 'reuse log' })
    await sleep(1200)
    assert.equal(readLines(recordsFile).length, before + 1, 'no extra bridge spawned when external bridge is healthy')
    assert.equal(readLines(pidFile).length, before + 1)
    const listed = await listSessions(gw.base)
    assert.equal(listed.status, 200)
    assert.equal(listed.body.sessions[0].id, 'auto-sess-1')
    const task = await sendAndWait(gw.base, 'hello external bridge')
    assert.equal(task.status, 'done')
    assert.equal(task.result?.text, 'AUTO_BRIDGE_REPLY_OK')
    await stopGateway(gw)
    await sleep(600)
    assert.ok(isAlive(extPid), 'external bridge is not stopped by gateway shutdown')
    assert.ok(fs.existsSync(endpointFile), 'external endpoint is left alone')
    try {
      ext.kill()
    } catch {
      /* ignore */
    }
    await waitFor(() => !isAlive(extPid), { timeout: 8000, label: 'external bridge killed by test cleanup' })
  }

  // ---- 2b. external bridge exits later -> gateway takes over with the bundled bridge
  {
    const endpointFile = path.join(root, 'ep2b', 'endpoint.json')
    const beforeRecords = readLines(recordsFile).length
    const beforePids = readLines(pidFile).length
    const ext = spawn(process.execPath, [fakeBridge, '--port', '0', '--endpoint-file', endpointFile], {
      env: childEnv,
      stdio: 'ignore',
      windowsHide: true,
    })
    cleanups.push(() => {
      try {
        ext.kill()
      } catch {
        /* ignore */
      }
    })
    await waitFor(() => fs.existsSync(endpointFile), { label: 'external bridge 2b endpoint' })
    await waitFor(() => readLines(pidFile).length === beforePids + 1, { label: 'external bridge 2b record' })
    const extPid = readLines(pidFile).pop().pid
    const oldUrl = JSON.parse(fs.readFileSync(endpointFile, 'utf8')).url
    const configPath = writeConfig('takeover', {
      machine: 'test-box',
      host: '127.0.0.1',
      port: 0,
      token: '',
      defaultTimeoutMs: 8000,
      workbuddyBridge: { script: fakeBridge },
      agents: { 'workbuddy-desktop': { type: 'workbuddy-desktop', endpointFile, cwd: fakeCwd } },
      remotes: {},
    })
    const gw = await startGateway(configPath, path.join(root, 'data-takeover'))
    await waitFor(() => gw.getLog().includes('reusing existing WorkBuddy desktop bridge'), { timeout: 8000, label: 'takeover reuse log' })
    assert.equal(readLines(recordsFile).length, beforeRecords + 1, 'reused external bridge, nothing spawned yet')
    ext.kill()
    await waitFor(() => !isAlive(extPid), { timeout: 8000, label: 'external bridge 2b stopped' })
    await waitFor(() => gw.getLog().includes('starting bundled WorkBuddy desktop bridge'), { timeout: 10000, label: 'takeover spawn log' })
    await waitFor(() => gw.getLog().includes('bundled WorkBuddy desktop bridge ready'), { timeout: 10000, label: 'takeover ready log' })
    await waitFor(() => readLines(pidFile).length === beforePids + 2, { timeout: 8000, label: 'bundled bridge 2b spawned' })
    const bundledPid = readLines(pidFile).pop().pid
    assert.notEqual(bundledPid, extPid)
    const newEp = JSON.parse(fs.readFileSync(endpointFile, 'utf8'))
    assert.notEqual(newEp.url, oldUrl, 'endpoint now points at the bundled bridge')
    const listed = await listSessions(gw.base)
    assert.equal(listed.status, 200, JSON.stringify(listed.body))
    assert.equal(listed.body.sessions[0].id, 'auto-sess-1')
    const task = await sendAndWait(gw.base, 'hello takeover bridge')
    assert.equal(task.status, 'done', JSON.stringify(task) + '\n' + gw.getLog().slice(-2000))
    assert.equal(task.result?.text, 'AUTO_BRIDGE_REPLY_OK')
    await stopGateway(gw)
    await waitFor(() => !isAlive(bundledPid), { timeout: 8000, label: 'takeover bundled bridge stopped' })
    await waitFor(() => !fs.existsSync(endpointFile), { timeout: 5000, label: 'takeover endpoint removed' })
  }

  // ---- 3. opt-out switches: node bridgeAutoStart:false and top-level autoStart:false
  {
    const before = readLines(recordsFile).length
    const epA = path.join(root, 'ep3a', 'endpoint.json')
    const cfgA = writeConfig('off-node', {
      machine: 'test-box',
      host: '127.0.0.1',
      port: 0,
      token: '',
      defaultTimeoutMs: 8000,
      workbuddyBridge: { script: fakeBridge },
      agents: { 'workbuddy-desktop': { type: 'workbuddy-desktop', endpointFile: epA, cwd: fakeCwd, bridgeAutoStart: false } },
      remotes: {},
    })
    const gwA = await startGateway(cfgA, path.join(root, 'data-off-node'))
    await sleep(1500)
    assert.equal(readLines(recordsFile).length, before, 'node bridgeAutoStart:false must not spawn')
    assert.ok(!fs.existsSync(epA))
    await stopGateway(gwA)

    const epB = path.join(root, 'ep3b', 'endpoint.json')
    const cfgB = writeConfig('off-global', {
      machine: 'test-box',
      host: '127.0.0.1',
      port: 0,
      token: '',
      defaultTimeoutMs: 8000,
      workbuddyBridge: { script: fakeBridge, autoStart: false },
      agents: { 'workbuddy-desktop': { type: 'workbuddy-desktop', endpointFile: epB, cwd: fakeCwd } },
      remotes: {},
    })
    const gwB = await startGateway(cfgB, path.join(root, 'data-off-global'))
    await sleep(1500)
    assert.equal(readLines(recordsFile).length, before, 'top-level workbuddyBridge.autoStart:false must not spawn')
    assert.ok(!fs.existsSync(epB))
    await stopGateway(gwB)
  }

  // ---- 4. a failing bridge script does not block the gateway ---------------
  {
    const endpointFile = path.join(root, 'ep4', 'endpoint.json')
    const configPath = writeConfig('fail', {
      machine: 'test-box',
      host: '127.0.0.1',
      port: 0,
      token: '',
      defaultTimeoutMs: 8000,
      workbuddyBridge: { script: fakeBridge, nodePath: process.execPath },
      agents: { 'workbuddy-desktop': { type: 'workbuddy-desktop', endpointFile, cwd: fakeCwd } },
      remotes: {},
    })
    process.env.FAKE_BRIDGE_FAIL = '1'
    const before = readLines(recordsFile).length
    const gw = await startGateway(configPath, path.join(root, 'data-fail'))
    await waitFor(() => gw.getLog().includes('WorkBuddy desktop bridge not available'), { timeout: 12000, label: 'failure log' })
    const health = await (await fetch(gw.base + '/health')).json()
    assert.equal(health.ok, true)
    assert.equal(health.version, '0.5.0')
    await before
    const after = readLines(recordsFile).length
    assert.ok(after > before, 'failing bridge was attempted')
    process.env.FAKE_BRIDGE_FAIL = ''
    await stopGateway(gw)
  }

  console.log('workbuddy-bridge-auto.test.mjs: ALL OK')
} catch (e) {
  console.error('workbuddy-bridge-auto.test.mjs FAILED:', e?.stack || e)
  process.exitCode = 1
} finally {
  for (const fn of cleanups.reverse()) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
  await sleep(300)
  for (const rec of readLines(pidFile)) {
    try {
      if (isAlive(rec.pid)) process.kill(rec.pid)
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
