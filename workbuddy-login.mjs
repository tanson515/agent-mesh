#!/usr/bin/env node
/**
 * agent-mesh-workbuddy-login
 *
 * One-time WorkBuddy CLI login helper. The CLI bundled with WorkBuddy Desktop
 * has no TUI and no built Web UI, so the normal /login command is unavailable.
 * This script temporarily starts the CLI's own local --serve gateway, uses its
 * account-login API to print a browser authorization URL, and waits until the
 * CLI has saved its standalone login (separate from WorkBuddy Desktop's login).
 *
 * Usage:
 *   node workbuddy-login.mjs [--config-dir DIR] [--method internal|external|selfhosted|iOA]
 *                            [--cli PATH] [--timeout SECONDS]
 *
 * Nothing secret is printed: the internal server password / bearer token stay
 * in this process. The auth file itself is written by the CLI to its own store
 * (%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info
 * on Windows); WorkBuddy Desktop's own login is not touched.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
function argValue(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(
    [
      'Usage: agent-mesh-workbuddy-login [options]',
      '',
      'Options:',
      '  --config-dir DIR   CLI config dir (default: ~/.workbuddy-cli)',
      '  --method MODE      WorkBuddy account site: internal (default) | external | selfhosted | iOA',
      '  --cli PATH         Path to WorkBuddy bundled CLI (default: auto-detect)',
      '  --timeout SECONDS  Max wait for browser authorization (default: 600)',
      '  -h, --help         Show this help',
      '',
      'The CLI login is stored separately from WorkBuddy Desktop; Desktop keeps working untouched.',
    ].join('\n'),
  );
  process.exit(0);
}

const configDir = argValue('--config-dir', process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), '.workbuddy-cli'));
const method = argValue('--method', 'internal');
const timeoutSec = Number(argValue('--timeout', '600')) || 600;

function resolveCli() {
  const explicit = argValue('--cli', process.env.WORKBUDDY_CLI_ENTRY || '');
  if (explicit) {
    if (fs.existsSync(explicit)) return explicit;
    throw new Error(`cliEntry not found: ${explicit}`);
  }
  const roots = [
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
  throw new Error('WorkBuddy bundled CLI not found; pass --cli <.../cli/bin/codebuddy>');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let child = null;
function stopChild() {
  if (!child) return;
  try {
    child.kill();
  } catch {
    /* already gone */
  }
  child = null;
}
process.on('SIGINT', () => {
  stopChild();
  process.exit(130);
});

(async () => {
  const cli = resolveCli();
  const port = await freePort();
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CODEBUDDY|WORKBUDDY)_/i.test(k)) continue;
    env[k] = v;
  }
  env.WORKBUDDY_CONFIG_DIR = configDir;
  env.CODEBUDDY_CONFIG_DIR = configDir;
  env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1';
  env.CODEBUDDY_SKIP_GIT_BASH_CHECK = '1';

  child = spawn(process.execPath, [cli, '--serve', '--port', String(port), '--host', '127.0.0.1', '--auth', 'password'], {
    cwd: os.homedir(),
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));

  let password = null;
  const start = Date.now();
  while (Date.now() - start < 30000) {
    const m = out.match(/Password\s+([^\s\r\n]+)/);
    if (m) {
      password = m[1];
      break;
    }
    if (child.exitCode !== null) break;
    await sleep(250);
  }
  if (!password) {
    throw new Error('CLI login server did not start' + (err ? ': ' + String(err).trim().slice(-300) : ''));
  }
  const base = `http://127.0.0.1:${port}`;
  const call = async (httpMethod, p, body, token) => {
    const r = await fetch(base + p, {
      method: httpMethod,
      headers: {
        'content-type': 'application/json',
        'x-codebuddy-request': '1',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: r.status, data };
  };

  const li = await call('POST', '/api/v1/auth/login', { password });
  const token = li.data?.token;
  if (li.status !== 200 || !token) throw new Error('CLI server login failed: HTTP ' + li.status);
  const accountStatus = async () => {
    const r = await call('GET', '/api/v1/auth/account/status', undefined, token);
    return r.data?.data || r.data || {};
  };
  let st = await accountStatus();
  if (st.authenticated) {
    console.log('WorkBuddy CLI is already logged in' + (st.account?.userName ? ' as ' + st.account.userName : '') + '.');
    return;
  }
  const al = await call('POST', '/api/v1/auth/account/login', { method }, token);
  const authUrl = al.data?.data?.authUrl || al.data?.authUrl;
  if (!authUrl) throw new Error('CLI account login failed: ' + JSON.stringify(al.data).slice(0, 300));
  console.log('Open this URL in your browser and finish the WorkBuddy login (site: ' + method + '):');
  console.log(authUrl);
  console.log('Waiting for authorization... (Ctrl+C to cancel)');
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    await sleep(2000);
    st = await accountStatus();
    if (st.authenticated) {
      console.log('WorkBuddy CLI login OK' + (st.account?.userName ? ' as ' + st.account.userName : '') + '.');
      return;
    }
  }
  throw new Error('timed out waiting for browser authorization');
})()
  .catch((e) => {
    console.error('ERROR: ' + (e?.message || e));
    process.exitCode = 1;
  })
  .finally(() => {
    stopChild();
    setTimeout(() => process.exit(process.exitCode || 0), 200);
  });
