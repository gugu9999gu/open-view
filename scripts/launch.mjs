#!/usr/bin/env node
// Start (or reuse) an Open View Studio for a project and print its URL.
// Used by the Claude Code / Codex plugin; also runnable by hand:
//   node scripts/launch.mjs [--project <dir>] [--target http://127.0.0.1:3000] [--port 4317] [--stop] [--json]
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (key) => { const i = args.indexOf(key); return i < 0 ? null : args[i + 1]; };
const project = fs.realpathSync(path.resolve(opt('--project') || process.cwd()));
const stateDir = path.join(os.tmpdir(), 'open-view');
const stateFile = path.join(stateDir, `${crypto.createHash('sha1').update(project.toLowerCase()).digest('hex').slice(0, 16)}.json`);

const say = (o) => {
  if (args.includes('--json')) { console.log(JSON.stringify(o)); return; }
  if (o.error) { console.error(`Open View: ${o.error}`); return; }
  if (o.stopped !== undefined) { console.log(o.stopped ? 'Open View stopped.' : 'No Open View was running for this project.'); return; }
  console.log(`Open View Studio ${o.reused ? '(already running)' : 'started'}: ${o.url}`);
  console.log(`Project: ${o.project}`);
  console.log(o.target ? `Live dev server: ${o.target} (proxied at ${o.proxyUrl})` : 'No dev server detected: static analysis only. Start your dev server, then run again or pass --target http://127.0.0.1:<port>.');
  console.log('DB tracing (optional): start your dev server with these environment variables:');
  console.log(`  NODE_OPTIONS=--import ${o.preload}`);
  console.log(`  OPEN_VIEW_INGEST_URL=${o.ingestUrl}`);
  console.log(`  OPEN_VIEW_TOKEN=${o.token}`);
};

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; } };

const portOpen = (port, host) => new Promise((resolve) => {
  const s = net.connect({ port, host });
  const done = (ok) => { s.destroy(); resolve(ok); };
  s.setTimeout(400, () => done(false));
  s.once('connect', () => done(true));
  s.once('error', () => done(false));
});
const portFree = (port) => new Promise((resolve) => {
  const srv = net.createServer();
  srv.once('error', () => resolve(false));
  srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
});

// Ports this project's dev server is likely on, most specific first.
function candidatePorts() {
  const ports = [];
  try {
    const launch = JSON.parse(fs.readFileSync(path.join(project, '.claude', 'launch.json'), 'utf8'));
    for (const c of launch.configurations || []) if (Number.isInteger(c.port)) ports.push(c.port);
  } catch { /* no launch.json */ }
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')); } catch { /* not a node project */ }
  for (const script of [pkg.scripts?.dev, pkg.scripts?.start].filter(Boolean)) {
    const m = String(script).match(/(?:-p|--port)[ =](\d{2,5})/);
    if (m) ports.push(Number(m[1]));
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (deps.vite || deps['@sveltejs/kit']) ports.push(5173);
  if (deps.astro) ports.push(4321);
  if (deps['@angular/core']) ports.push(4200);
  if (deps.next || deps['react-scripts'] || deps.nuxt || deps['@remix-run/dev']) ports.push(3000);
  ports.push(3000, 5173, 3001, 8080, 8000, 4200);
  return [...new Set(ports)];
}

async function detectTarget() {
  if (opt('--target')) return opt('--target');
  for (const port of candidatePorts()) {
    if (await portOpen(port, '127.0.0.1')) return `http://127.0.0.1:${port}`;
    if (await portOpen(port, '::1')) return `http://localhost:${port}`;
  }
  return null;
}

function ensureDependencies() {
  if (fs.existsSync(path.join(root, 'node_modules', 'typescript', 'package.json'))) return;
  // npm's own output goes to stderr so --json stays parseable; a fixed command string needs no argument escaping.
  const r = spawnSync('npm ci --omit=dev --no-audit --no-fund', { cwd: root, stdio: ['ignore', 2, 2], shell: true });
  if (r.status !== 0) throw new Error('Installing Open View dependencies failed (npm ci --omit=dev).');
}

async function waitForUrl(logFile, ms, expectProxy) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const text = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const url = text.match(/http:\/\/127\.0\.0\.1:(\d+)\/#token=([0-9a-f]+)/);
    if (url && (!expectProxy || /Proxy bridged|Failed to start target proxy/.test(text))) {
      const proxy = text.match(/Proxy bridged: (\S+) -> (\S+)/);
      return { url: url[0], port: Number(url[1]), token: url[2], proxyUrl: proxy?.[1] || null };
    }
    if (/Error|EADDRINUSE/.test(text) && !url) throw new Error(text.trim().split('\n').pop());
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Open View did not start within ${ms / 1000}s; see ${logFile}`);
}

async function main() {
  const prev = readState();
  if (args.includes('--stop')) {
    const running = prev && alive(prev.pid);
    if (running) process.kill(prev.pid);
    fs.rmSync(stateFile, { force: true });
    // Windows keeps the log locked for a moment after the kill.
    for (let i = 0; i < 20; i++) {
      try { fs.rmSync(stateFile.replace(/\.json$/, '.log'), { force: true }); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    return say({ stopped: Boolean(running) });
  }
  const running = Boolean(prev && alive(prev.pid) && (await portOpen(prev.port, '127.0.0.1')));
  if (args.includes('--status')) {
    // Read-only check for the Claude Code band: never starts anything.
    const webProject = fs.existsSync(path.join(project, 'package.json'));
    return console.log(JSON.stringify(running ? { ...prev, running, webProject } : { running, webProject, project }));
  }
  if (running) return say({ ...prev, reused: true });

  ensureDependencies();
  const target = await detectTarget();
  let port = Number(opt('--port')) || 4317;
  while (!(await portFree(port)) && port < 4417) port += 1;

  fs.mkdirSync(stateDir, { recursive: true });
  const logFile = stateFile.replace(/\.json$/, '.log');
  const out = fs.openSync(logFile, 'w');
  const serverArgs = [path.join(root, 'server.mjs'), '--project', project, '--port', String(port)];
  if (target) serverArgs.push('--target', target, '--proxy-port', '0');
  const child = spawn(process.execPath, serverArgs, { cwd: root, detached: true, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();

  const started = await waitForUrl(logFile, 20000, Boolean(target));
  const state = {
    pid: child.pid, project, target, ...started,
    preload: pathToFileURL(path.join(root, 'lib', 'preload.mjs')).href,
    ingestUrl: `http://127.0.0.1:${started.port}/api/ingest`,
  };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  say({ ...state, reused: false });
}

main().catch((e) => { say({ error: e.message }); process.exitCode = 1; });
