#!/usr/bin/env node
/**
 * Install / uninstall the agent-mesh Antigravity sidecar bridge.
 *
 *   node antigravity-sidecar/install.mjs            # install + enable
 *   node antigravity-sidecar/install.mjs --uninstall # disable + remove files
 *
 * What it touches (only these):
 *   ~/.gemini/config/sidecars/agent-mesh-bridge/{bridge.mjs,sidecar.json}
 *   ~/.gemini/config/config.json  -> sidecars["agent-mesh-bridge"].enabled = true
 *   (uninstall also removes the sidecar's own project file and sidecar_data)
 *
 * A timestamped backup of config.json is written next to it before editing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const SIDECAR_ID = 'agent-mesh-bridge';
const HOME = os.homedir();
const CFG_DIR = path.join(HOME, '.gemini', 'config');
const CONFIG_FILE = path.join(CFG_DIR, 'config.json');
const SIDECARS_DIR = path.join(CFG_DIR, 'sidecars');
const TARGET_DIR = path.join(SIDECARS_DIR, SIDECAR_ID);
const DATA_DIR = path.join(HOME, '.gemini', 'antigravity', 'sidecar_data', SIDECAR_ID);
const uninstall = process.argv.includes('--uninstall');
const statusOnly = process.argv.includes('--status');

function fail(msg) {
  console.error('agent-mesh sidecar: ' + msg);
  process.exit(1);
}

function readConfig() {
  if (!fs.existsSync(CONFIG_FILE)) fail(`Antigravity config not found: ${CONFIG_FILE} (is Antigravity installed on this machine?)`);
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    fail(`cannot parse ${CONFIG_FILE}: ${e.message}`);
  }
}

function backupConfig() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = CONFIG_FILE + '.bak-agent-mesh-bridge-' + stamp;
  fs.copyFileSync(CONFIG_FILE, backup);
  return backup;
}

function writeConfigAtomic(cfg) {
  const tmp = CONFIG_FILE + '.agent-mesh-bridge.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, CONFIG_FILE);
}

function assertInside(child, parent) {
  const c = path.resolve(child);
  const p = path.resolve(parent);
  if (c !== p && !c.startsWith(p + path.sep)) fail(`refusing to touch unexpected path: ${c}`);
  return c;
}

if (statusOnly) {
  const cfg = readConfig();
  const entry = cfg.sidecars?.[SIDECAR_ID];
  console.log(
    JSON.stringify(
      {
        configFile: CONFIG_FILE,
        sidecarId: SIDECAR_ID,
        sidecarDir: TARGET_DIR,
        sidecarInstalled: fs.existsSync(path.join(TARGET_DIR, 'sidecar.json')),
        enabled: entry?.enabled === true || Boolean(entry?.projectId),
        configEntry: entry || null,
        sidecarDataDir: DATA_DIR,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (uninstall) {
  const cfg = readConfig();
  const entry = cfg.sidecars?.[SIDECAR_ID] || null;
  if (entry) {
    const backup = backupConfig();
    delete cfg.sidecars[SIDECAR_ID];
    writeConfigAtomic(cfg);
    console.log('config updated (backup: ' + backup + ')');
    if (entry.projectId) {
      const projectFile = path.join(CFG_DIR, 'projects', String(entry.projectId) + '.json');
      if (/^[0-9a-f-]+$/i.test(String(entry.projectId)) && fs.existsSync(projectFile)) {
        fs.rmSync(projectFile, { force: true });
        console.log('removed sidecar project: ' + projectFile);
      }
    }
  } else {
    console.log('no agent-mesh-bridge entry in config.json (nothing to remove there)');
  }
  if (fs.existsSync(TARGET_DIR)) {
    assertInside(TARGET_DIR, SIDECARS_DIR);
    fs.rmSync(TARGET_DIR, { recursive: true, force: true });
    console.log('removed: ' + TARGET_DIR);
  }
  const dataRoot = path.join(HOME, '.gemini', 'antigravity', 'sidecar_data');
  if (fs.existsSync(DATA_DIR)) {
    assertInside(DATA_DIR, dataRoot);
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    console.log('removed: ' + DATA_DIR);
  }
  console.log('agent-mesh bridge uninstalled. If Antigravity is still running it will stop the sidecar shortly.');
  process.exit(0);
}

// ---------- install ----------
const cfg = readConfig();
const backup = backupConfig();
fs.mkdirSync(TARGET_DIR, { recursive: true });
fs.copyFileSync(path.join(SRC_DIR, 'bridge.mjs'), path.join(TARGET_DIR, 'bridge.mjs'));

const sidecarJson = {
  description:
    'agent-mesh bridge: loopback HTTP bridge so agent-mesh can create/reuse Antigravity desktop conversations and send user messages',
  command: process.execPath,
  args: [path.join(TARGET_DIR, 'bridge.mjs')],
  restart_policy: 'always',
  display_name: 'agent-mesh bridge',
};
fs.writeFileSync(path.join(TARGET_DIR, 'sidecar.json'), JSON.stringify(sidecarJson, null, 2) + '\n', 'utf8');

cfg.sidecars = cfg.sidecars || {};
cfg.sidecars[SIDECAR_ID] = { ...(cfg.sidecars[SIDECAR_ID] || {}), enabled: true };
writeConfigAtomic(cfg);

console.log('installed sidecar files: ' + TARGET_DIR);
console.log('config updated (backup: ' + backup + '); sidecars.' + SIDECAR_ID + '.enabled = true');
console.log('Antigravity will pick this up automatically (it restarts sidecars on config changes).');
console.log('Check: Antigravity App -> Automations -> agent-mesh bridge (enabled).');
console.log('Bridge file will appear at: ' + path.join(HOME, '.gemini', 'antigravity', 'sidecar_data', SIDECAR_ID, 'data', 'bridge.json'));
