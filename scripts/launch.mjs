#!/usr/bin/env node
// Start (or reuse) an Open View Studio for a project and print its URLs.
// When the project's dev server is not running, Open View starts it: the app moves to the next free port and the
// proxy takes the app's own port, so OAuth redirect URLs registered for that port keep working.
// Used by the Claude Code / Codex plugin; also runnable by hand:
//   node scripts/launch.mjs [--project <dir>] [--target http://127.0.0.1:3001] [--proxy-port 3000] [--port 4317] [--no-dev] [--dev-only] [--stop] [--status] [--json]
// --no-dev starts only the Studio; --dev-only starts only the dev server (attached to the Studio when one is running).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { candidatePorts } from '../lib/dev-ports.mjs';
import { detectMobileProject } from '../lib/mobile-detector.mjs';
import { locateTool } from '../lib/mobile-devices.mjs';
import { startMcpStdioServer } from '../lib/mcp-stdio.mjs';
import { runInspectCli } from '../lib/inspect-cli.mjs';

const VALID_DEVICE_ID_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12})$/;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (key) => { const i = args.indexOf(key); return i < 0 ? null : args[i + 1]; };
const project = fs.realpathSync(path.resolve(opt('--project') || process.cwd()));
const stateDir = path.join(os.tmpdir(), 'open-view');
const stateFile = path.join(stateDir, `${crypto.createHash('sha1').update(project.toLowerCase()).digest('hex').slice(0, 16)}.json`);
const logFile = stateFile.replace(/\.json$/, '.log');
const devLogFile = stateFile.replace(/\.json$/, '.dev.log');
const preloadUrl = pathToFileURL(path.join(root, 'lib', 'preload.mjs')).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The Studio and the proxied app share one host so the app's cookies reach the preview; localhost is what OAuth consoles usually list.
const asLocalhost = (u) => (u ? u.replace('://127.0.0.1:', '://localhost:') : u);
const portOf = (u) => { try { return Number(new URL(u).port) || null; } catch { return null; } };

const say = (o) => {
  if (args.includes('--json')) { console.log(JSON.stringify(o)); return; }
  if (o.error) { console.error(`Open View: ${o.error}`); return; }
  if (o.stopped !== undefined) {
    console.log(o.stopped ? `Open View stopped${o.devStopped ? ', with the dev server it started' : ''}.`
      : o.devStopped ? 'Stopped the dev server Open View started.' : 'No Open View was running for this project.');
    return;
  }
  if (o.devOnly) {
    console.log(`Dev server ${o.reused ? '(already running)' : 'started'}: ${o.target}${o.devLog ? ` (log: ${o.devLog})` : ''}`);
    return;
  }
  console.log(`Open View Studio ${o.reused ? '(already running)' : 'started'}: ${o.url}`);
  console.log(`Project: ${o.project}`);
  if (o.mobile?.detected) {
    console.log(`Mobile stack: ${o.mobile.primary}${o.mobile.webPreview ? ' (web preview supported)' : ' (device/static mode)'}`);
  }
  if (o.deviceId) {
    console.log(`Selected mobile device: ${o.deviceId}`);
  }
  if (o.metroUrl) {
    console.log(`Metro bundler: ${o.metroUrl}`);
  }
  if (o.target) {
    console.log(`App through Open View (proxy): ${o.proxyUrl}`);
    console.log(`Dev server: ${o.target}${o.devPid ? ` (started by Open View; log: ${o.devLog})` : ''}`);
    if (o.authUrl) console.log(`AUTH_URL / NEXTAUTH_URL for this dev server: ${o.authUrl} (OAuth returns to the proxy)`);
    if (o.oauthHint) console.log(o.oauthHint);
  } else {
    console.log('No dev server found or started: static analysis only. Start your dev server and run again, or pass --target http://127.0.0.1:<port>.');
  }
  if (o.devPid && !o.devAlone) {
    console.log('DB tracing: on (Open View started the dev server with its preload).');
  } else {
    console.log('DB tracing (optional): start your dev server with these environment variables:');
    console.log(`  NODE_OPTIONS=--import ${o.preload}`);
    console.log(`  OPEN_VIEW_INGEST_URL=${o.ingestUrl}`);
    console.log(`  OPEN_VIEW_TOKEN=${o.token}`);
  }
};

const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const isSafeStatePath = (p) => {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return true;
  }
};
const ensurePrivateStateDir = () => {
  if (fs.existsSync(stateDir)) {
    const st = fs.lstatSync(stateDir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('Unsafe state directory (symlink or non-directory).');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error('State directory not owned by current user.');
    try { fs.chmodSync(stateDir, 0o700); } catch {}
  } else {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }
};
const openLog = (file) => {
  if (!isSafeStatePath(file)) throw new Error('Refusing symlinked log file path.');
  return fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
};
const tail = (file, n = 12) => {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-n).join('\n'); } catch { return ''; }
};
const readState = () => {
  try {
    if (!isSafeStatePath(stateFile)) return null;
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    // A Studio's state, or one for a dev server started alone (no Studio pid yet).
    if (!(Number.isInteger(raw.pid) && Number.isInteger(raw.port)) && !Number.isInteger(raw.devPid)) return null;
    if (raw.url && !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/#token=[0-9a-f]+$/i.test(raw.url)) return null;
    return raw;
  } catch { return null; }
};
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(path.join(project, file), 'utf8')); } catch { return null; } };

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
// The dev server's URL if something answers on this port (Vite may bind ::1 only).
async function answering(port) {
  if (!port) return null;
  if (await portOpen(port, '127.0.0.1')) return `http://127.0.0.1:${port}`;
  if (await portOpen(port, '::1')) return `http://localhost:${port}`;
  return null;
}
const isOpenViewPort = async (port) => {
  if (!(await portOpen(port, '127.0.0.1'))) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/config`, { signal: AbortSignal.timeout(800) });
    return res.status === 401 || res.status === 200;
  } catch {
    return false;
  }
};

async function detectTarget() {
  if (opt('--target')) return opt('--target');
  for (const port of candidatePorts(project)) {
    const url = await answering(port);
    if (url) return url;
  }
  return null;
}

// Pure mobile dev plan helper for Expo / Flutter / Ionic / React Native (tested directly in launch.test.mjs).
export function mobileDevPlan(detection, { mobileFlag = false, flutterAvailable = true } = {}) {
  if (!detection?.detected) return null;
  const planId = detection.webPreview?.plan?.id || null;
  if (planId === 'expo-web' && (mobileFlag || detection.webPreview?.available)) {
    return { script: 'npx expo start --web', kind: 'web', injectPreload: false };
  }
  if (planId === 'flutter-web') {
    if (!flutterAvailable) return null;
    return { script: 'flutter run -d web-server --web-hostname 127.0.0.1', kind: 'web', injectPreload: false };
  }
  if (planId === 'ionic-serve') {
    return { script: 'npx ionic serve', kind: 'web', injectPreload: false };
  }
  if (detection.metro?.expected) {
    const isExpo = (detection.stacks || []).some((s) => s.id === 'expo');
    return {
      script: isExpo ? 'npx expo start' : 'npx react-native start',
      kind: 'metro',
      injectPreload: false,
    };
  }
  return null;
}

// How to start the dev server: the launch.json configuration, else package.json dev/start, else mobile plan.
function devPlan(mobileDetection = detectMobileProject(project), mobileFlag = args.includes('--mobile')) {
  const pkg = readJson('package.json') || {};
  const cfg = (readJson('.claude/launch.json')?.configurations || []).find((c) => c && c.runtimeExecutable);
  if (cfg) {
    const exe = String(cfg.runtimeExecutable);
    const a = (cfg.runtimeArgs || []).map(String);
    const name = /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?$/i.test(path.basename(exe)) ? (a[0] === 'run' ? a[1] : a[0]) : null;
    if (name && pkg.scripts?.[name]) return { script: pkg.scripts[name] };
    return { cmd: [exe, ...a].map((s) => (/\s/.test(s) ? `"${s}"` : s)).join(' ') };
  }
  if (mobileFlag && mobileDetection?.detected) {
    const mPlan = mobileDevPlan(mobileDetection, { mobileFlag: true, flutterAvailable: Boolean(locateTool('flutter')) });
    if (mPlan) return mPlan;
  }
  const script = pkg.scripts?.dev || pkg.scripts?.start;
  if (script) {
    if (mobileDetection?.detected && /^(?:npx\s+)?(?:expo\s+start|react-native\s+start)\b/.test(String(script).trim())) {
      const hasWebFlag = /\s--web\b/.test(script);
      return {
        script,
        kind: hasWebFlag || (mobileFlag && mobileDetection.webPreview?.kind === 'expo-web') ? 'web' : 'metro',
        injectPreload: false,
      };
    }
    return { script };
  }
  return mobileDevPlan(mobileDetection, { mobileFlag, flutterAvailable: Boolean(locateTool('flutter')) });
}

// The command with its port moved to `port`; `movable` is false when only the PORT variable can move it.
export function commandForPort(plan, port, { mobileFlag = false, expoWeb = false } = {}) {
  if (plan.cmd) return { command: plan.cmd, movable: false };
  const s = String(plan.script).trim();
  if (/[&|;]/.test(s)) return { command: s, movable: false };
  if (/^flutter\s+run\b/.test(s)) {
    const cleanPort = Number.isInteger(Number(port)) ? Number(port) : 8080;
    if (/--web-port[ =]\d+/.test(s)) {
      return { command: s.replace(/(--web-port[ =])\d+/, `$1${cleanPort}`), movable: true };
    }
    return { command: `${s} --web-port ${cleanPort}`, movable: true };
  }
  const flag = /((?:^|\s)(?:-p|--port)[ =])\d{2,5}\b/;
  if (flag.test(s)) return { command: s.replace(flag, `$1${port}`), movable: true };
  const stripped = s
    .replace(/^(?:cross-env(?:\s+[A-Za-z_][A-Za-z0-9_]*=\S+)+\s+)/, '')
    .replace(/^(?:npx|pnpx|bunx|pnpm\s+exec|yarn\s+run|bun\s+--bun)\s+/, '');
  if (/^expo\s+start\b/.test(stripped)) {
    const addWeb = (mobileFlag || expoWeb) && !/\s--web\b/.test(s) ? ' --web' : '';
    return { command: `${s}${addWeb} --port ${port}`, movable: true };
  }
  if (/^(?:ionic\s+serve|react-native\s+start)\b/.test(stripped)) {
    return { command: `${s} --port ${port}`, movable: true };
  }
  if (/^(?:next\s+dev|storybook\s+dev)\b/.test(stripped)) return { command: `${s} -p ${port}`, movable: true };
  if (/^(?:vite(?:\s+dev)?|react-router\s+dev|remix\s+vite:dev|astro\s+dev|nuxt\s+dev|nuxi\s+dev|ng\s+serve|wrangler(?:\s+pages)?\s+dev|svelte-kit\s+dev)\b/.test(stripped)) {
    return { command: `${s} --port ${port}`, movable: true };
  }
  if (/^pnpm\s+(?:--filter|-F)\s+\S+\s+(?:run\s+)?dev\b/.test(s)) {
    return { command: `${s} --port ${port}`, movable: true };
  }
  if (/^npm\s+(?:-w|--workspace)\s+\S+\s+run\s+dev\b/.test(s)) {
    return { command: `${s} -- --port ${port}`, movable: true };
  }
  if (/^yarn\s+workspace\s+\S+\s+dev\b/.test(s)) {
    return { command: `${s} --port ${port}`, movable: true };
  }
  return { command: s, movable: false };
}

// NextAuth builds OAuth redirect URLs from AUTH_URL / NEXTAUTH_URL; point them at the proxy so the login lands where the preview reads cookies.
function authUrlOverride(proxyOrigin) {
  let found = false;
  for (const f of ['.env', '.env.local', '.env.development', '.env.development.local']) {
    let text = '';
    try { text = fs.readFileSync(path.join(project, f), 'utf8'); } catch { continue; }
    for (const m of text.matchAll(/^\s*(?:export\s+)?(AUTH_URL|NEXTAUTH_URL)\s*=\s*["']?([^"'\s#]*)/gm)) {
      if (!m[2]) continue;
      found = true;
      try { if (new URL(m[2]).origin === proxyOrigin) return null; } catch {}
    }
  }
  return found ? proxyOrigin : null;
}

function startDev(command, devPort, extraEnv) {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  env[pathKey] = `${path.join(project, 'node_modules', '.bin')}${path.delimiter}${env[pathKey] || ''}`;
  Object.assign(env, { PORT: String(devPort), BROWSER: 'none' }, extraEnv);
  const out = openLog(devLogFile);
  // The script runs as written (with its port moved), through the shell npm would use.
  const child = spawn(command, { cwd: project, shell: true, detached: true, stdio: ['ignore', out, out], windowsHide: true, env });
  child.unref();
  return child;
}

async function waitForDev(child, ports, ms) {
  let exited = null;
  child.once('exit', (code) => { exited = code ?? 'signal'; });
  const end = Date.now() + ms;
  while (Date.now() < end) {
    for (const p of ports) {
      const url = await answering(p);
      if (url) return url;
    }
    if (exited !== null) {
      throw new Error(`The dev server exited (code ${exited}) before opening a port. Last lines of ${devLogFile}:\n${tail(devLogFile)}`);
    }
    await sleep(500);
  }
  throw new Error(`The dev server did not open port ${ports.join(' or ')} within ${ms / 1000}s. Last lines of ${devLogFile}:\n${tail(devLogFile)}`);
}

// Ends a process and everything it spawned (npm, the framework, its workers).
function killTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { process.kill(-pid); } catch { try { process.kill(pid); } catch {} }
  }
}

// The port check keeps a recycled pid from being killed.
async function stopDev(state) {
  if (!state?.devPid || !alive(state.devPid) || !(await answering(state.devPort))) return false;
  killTree(state.devPid);
  return true;
}

async function stopAll(prev) {
  const running = Boolean(prev && alive(prev.pid) && (await isOpenViewPort(prev.port)));
  if (running) process.kill(prev.pid);
  const devStopped = await stopDev(prev);
  if (isSafeStatePath(stateFile)) fs.rmSync(stateFile, { force: true });
  // Windows keeps the logs locked for a moment after the kill.
  for (const p of [logFile, devLogFile]) {
    for (let i = 0; i < 20; i++) {
      try { if (isSafeStatePath(p)) fs.rmSync(p, { force: true }); break; } catch { await sleep(100); }
    }
  }
  return { stopped: running, devStopped };
}

// The dev server alone, on the project's own port as the project runs it; a Studio started later attaches to it.
async function startDevAlone() {
  const existing = await detectTarget();
  if (existing) return { devOnly: true, reused: true, target: existing };
  const plan = devPlan();
  if (!plan) throw new Error('No dev script found (package.json dev/start or .claude/launch.json).');
  ensurePrivateStateDir();
  const devPort = candidatePorts(project)[0];
  const { command } = commandForPort(plan, devPort);
  const child = startDev(command, devPort, {});
  let target;
  try {
    target = await waitForDev(child, [devPort], 90000);
  } catch (e) {
    if (alive(child.pid)) killTree(child.pid);
    throw e;
  }
  const state = { project, target, devPid: child.pid, devPort, devCommand: command, devLog: devLogFile, devAlone: true };
  if (!isSafeStatePath(stateFile)) throw new Error('Refusing symlinked state file path.');
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  return { ...state, devOnly: true, reused: false };
}

function ensureDependencies() {
  if (fs.existsSync(path.join(root, 'node_modules', 'typescript', 'package.json'))) return;
  // npm's own output goes to stderr so --json stays parseable; a fixed command string needs no argument escaping.
  const r = spawnSync('npm ci --omit=dev --no-audit --no-fund', { cwd: root, stdio: ['ignore', 2, 2], shell: true });
  if (r.status !== 0) throw new Error('Installing Open View dependencies failed (npm ci --omit=dev).');
}

async function waitForUrl(file, ms, expectProxy) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const url = text.match(/http:\/\/127\.0\.0\.1:(\d+)\/#token=([0-9a-f]+)/);
    if (url && (!expectProxy || /Proxy bridged|Failed to start target proxy/.test(text))) {
      const proxy = text.match(/Proxy bridged: (\S+) -> (\S+)/);
      return { url: asLocalhost(url[0]), port: Number(url[1]), token: url[2], proxyUrl: asLocalhost(proxy?.[1] || null) };
    }
    if (/Error|EADDRINUSE/.test(text) && !url) throw new Error(text.trim().split('\n').pop());
    await sleep(200);
  }
  throw new Error(`Open View did not start within ${ms / 1000}s; see ${file}`);
}

async function main() {
  if (args.includes('--mcp')) {
    startMcpStdioServer({ projectRoot: project });
    return;
  }
  if (args.includes('--inspect')) {
    const rawTopic = opt('--inspect');
    const topic = rawTopic && !rawTopic.startsWith('--') ? rawTopic : 'status';
    const inspectArgs = {};
    for (const [flag, key] of [['--lens', 'lens'], ['--route', 'page'], ['--name', 'name']]) {
      const v = opt(flag);
      if (v && !v.startsWith('--')) inspectArgs[key] = v;
    }
    const out = await runInspectCli({ projectRoot: project, topic, asJson: args.includes('--json'), args: inspectArgs });
    console.log(out);
    return;
  }
  let prev = readState();
  if (args.includes('--stop')) return say(await stopAll(prev));

  const mobileDetection = detectMobileProject(project);
  const mobileFlag = args.includes('--mobile');
  const rawDeviceId = opt('--device');
  const deviceId = rawDeviceId && VALID_DEVICE_ID_RE.test(rawDeviceId) ? rawDeviceId : null;
  if (rawDeviceId && !deviceId) {
    throw new Error('Invalid --device identifier.');
  }

  const running = Boolean(prev && alive(prev.pid) && (await isOpenViewPort(prev.port)));
  if (args.includes('--status')) {
    // Read-only check for the Claude Code band: never starts anything.
    const webProject = fs.existsSync(path.join(project, 'package.json')) || mobileDetection.detected;
    const target = running
      ? (prev.target && (await answering(portOf(prev.target))) ? prev.target : null)
      : await detectTarget();
    const devPid = prev?.devPid && alive(prev.devPid) ? prev.devPid : undefined;
    const canStartDev = !target && Boolean(devPlan(mobileDetection, mobileFlag));
    const mobile = {
      detected: mobileDetection.detected,
      primary: mobileDetection.primary,
      webPreview: Boolean(mobileDetection.webPreview?.available),
    };
    return console.log(JSON.stringify({ ...(running ? prev : { project }), running, webProject, target, devPid, canStartDev, mobile }));
  }
  if (args.includes('--dev-only') && !running) return say(await startDevAlone());
  let keep = null;
  if (running) {
    // A Studio whose dev server is gone (or never was) is restarted below, so the next run attaches instead of staying static.
    const targetAlive = Boolean(prev.target && (await answering(portOf(prev.target))));
    const canAttach = Boolean(opt('--target')) || Boolean(await detectTarget()) || (!args.includes('--no-dev') && devPlan(mobileDetection, mobileFlag));
    if (targetAlive || !canAttach) return say({ ...prev, reused: true });
    await stopAll(prev);
    // The restarted Studio keeps its port and token, so Studio tabs already open keep working.
    keep = prev;
    prev = null;
  }

  ensureDependencies();
  ensurePrivateStateDir();
  let port = Number(opt('--port')) || keep?.port || 4317;
  for (let i = 0; keep && i < 30 && !(await portFree(port)); i++) await sleep(100);
  while (!(await portFree(port)) && port < 4417) port += 1;
  const token = /^[0-9a-f]{64}$/.test(keep?.token || '') ? keep.token : crypto.randomBytes(32).toString('hex');
  const ingestToken = /^[0-9a-f]{64}$/.test(keep?.ingestToken || '') ? keep.ingestToken : crypto.randomBytes(32).toString('hex');
  const ingestUrl = `http://127.0.0.1:${port}/api/ingest`;

  let target = await detectTarget();
  let metroUrl = null;
  let proxyPort = opt('--proxy-port') ?? '0';
  let dev = null;
  let oauthHint = null;
  const canonical = candidatePorts(project)[0];
  const plan = !target && !args.includes('--no-dev') ? devPlan(mobileDetection, mobileFlag) : null;

  if (plan) {
    const isMetro = plan.kind === 'metro';
    const wanted = Number(opt('--proxy-port')) || (isMetro ? (mobileDetection.metro?.port || 8081) : canonical);
    let devPort = isMetro ? wanted : canonical + 1;
    while ((!isMetro && devPort === wanted) || !(await portFree(devPort))) {
      devPort += 1;
      if (devPort > wanted + 100) break;
    }
    const { command } = commandForPort(plan, devPort, {
      mobileFlag,
      expoWeb: mobileDetection.webPreview?.kind === 'expo-web',
    });
    const proxyFree = !isMetro && (await portFree(wanted));
    const authUrl = proxyFree ? authUrlOverride(`http://localhost:${wanted}`) : null;
    const injectPreload = plan.injectPreload !== false;
    const nodeOptions = `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--import ${preloadUrl}`;
    const extraEnv = injectPreload
      ? {
          NODE_OPTIONS: nodeOptions,
          OPEN_VIEW_INGEST_URL: ingestUrl,
          OPEN_VIEW_TOKEN: token,
          ...(authUrl ? { AUTH_URL: authUrl, NEXTAUTH_URL: authUrl } : {}),
        }
      : {
          OPEN_VIEW_INGEST_URL: ingestUrl,
          OPEN_VIEW_INGEST_TOKEN: ingestToken,
        };
    const child = startDev(command, devPort, extraEnv);
    dev = { devPid: child.pid, devPort, devCommand: command, devLog: devLogFile, authUrl };
    try {
      const startedUrl = await waitForDev(child, [...new Set([devPort, wanted])], 90000);
      if (isMetro) {
        metroUrl = startedUrl;
      } else {
        target = startedUrl;
      }
    } catch (e) {
      if (alive(child.pid)) killTree(child.pid);
      throw e;
    }
    dev.devPort = portOf(target || metroUrl);
    // Only when the app left its own port can the proxy take it.
    if (!isMetro && dev.devPort !== wanted && (await portFree(wanted))) proxyPort = String(wanted);
  } else if (target && portOf(target) === canonical && !opt('--proxy-port')) {
    oauthHint = `OAuth login (Google etc.) needs the app's own port :${canonical}, which your dev server holds. To log in through Open View, stop that dev server and run Open View again: it starts the app on another port and serves it on :${canonical}.`;
  }

  const out = openLog(logFile);
  const serverArgs = [path.join(root, 'server.mjs'), '--project', project, '--port', String(port)];
  if (target) serverArgs.push('--target', target, '--proxy-port', String(proxyPort));
  if (deviceId) serverArgs.push('--device', deviceId);
  if (metroUrl) serverArgs.push('--metro', metroUrl);
  if (dev?.devLog) serverArgs.push('--dev-log', dev.devLog);
  const child = spawn(process.execPath, serverArgs, {
    cwd: root, detached: true, stdio: ['ignore', out, out], windowsHide: true,
    env: { ...process.env, OPEN_VIEW_STUDIO_TOKEN: token, OPEN_VIEW_INGEST_TOKEN: ingestToken },
  });
  child.unref();

  const started = await waitForUrl(logFile, 20000, Boolean(target));
  // A dev server Open View started alone stays Open View's to stop.
  const owned = prev?.devPid && alive(prev.devPid)
    ? { devPid: prev.devPid, devPort: prev.devPort, devCommand: prev.devCommand, devLog: prev.devLog, devAlone: true } : null;
  const state = {
    pid: child.pid, project, target, metroUrl, deviceId, ...started, ...(dev || owned || {}), oauthHint,
    preload: preloadUrl,
    ingestUrl,
    ingestToken,
    mobile: {
      detected: mobileDetection.detected,
      primary: mobileDetection.primary,
      webPreview: Boolean(mobileDetection.webPreview?.available),
    },
  };
  if (!isSafeStatePath(stateFile)) throw new Error('Refusing symlinked state file path.');
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  say({ ...state, reused: false });
}

const isMain = (() => {
  try { return fs.realpathSync(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase(); } catch { return false; }
})();
if (isMain) {
  main().catch((e) => { say({ error: e.message }); process.exitCode = 1; });
}
