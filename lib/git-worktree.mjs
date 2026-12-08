// Read-only git workspace inspection (branch, worktrees, dirty counts) plus the guarded switch and
// managed dev-server helpers used by POST /api/git/switch. Git always runs through execFile (no shell).
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { isLoopbackTarget } from './proxy.mjs';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 8000;
const GIT_STATUS_TIMEOUT_MS = 10000;
const GIT_SIBLING_TIMEOUT_MS = 3500;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_SIBLING_STATUS = 6;
const MAX_BRANCHES = 300;

const emptyWorkspace = () => ({ isGitRepo: false, repoRoot: null, commonDir: null, current: null, worktrees: [], branches: [] });

function git(cwd, args, timeout = GIT_TIMEOUT_MS) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}
function tryGit(cwd, args, timeout = GIT_TIMEOUT_MS) {
  try { return git(cwd, args, timeout); } catch { return null; }
}
async function tryGitAsync(cwd, args, timeout = GIT_TIMEOUT_MS) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return null;
  }
}

// Canonical path for comparisons; native realpath expands Windows 8.3 short names.
function canonical(p) {
  try { return fs.realpathSync.native(path.resolve(p)); } catch { return path.resolve(p); }
}
export function pathKey(p) {
  const c = canonical(p);
  return process.platform === 'win32' ? c.toLowerCase() : c;
}

export function parseStatusPorcelain(text) {
  const out = { total: 0, staged: 0, modified: 0, untracked: 0 };
  for (const line of String(text || '').split('\n')) {
    if (line.length < 3) continue;
    out.total += 1;
    const x = line[0];
    const y = line[1];
    if (x === '?' && y === '?') { out.untracked += 1; continue; }
    if (x !== ' ' && x !== '!') out.staged += 1;
    if (y !== ' ' && y !== '!') out.modified += 1;
  }
  return out;
}

export function parseWorktreePorcelain(text) {
  const list = [];
  let cur = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line) { if (cur) list.push(cur); cur = null; continue; }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const val = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') { if (cur) list.push(cur); cur = { path: val, head: null, branch: null, detached: false, bare: false, locked: false, prunable: false }; continue; }
    if (!cur) continue;
    if (key === 'HEAD') cur.head = val;
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '');
    else if (key === 'detached') cur.detached = true;
    else if (key === 'bare') cur.bare = true;
    else if (key === 'locked') cur.locked = true;
    else if (key === 'prunable') cur.prunable = true;
  }
  if (cur) list.push(cur);
  return list;
}

const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

// Same state-file naming as scripts/launch.mjs (sha1 of the lower-cased real path).
function readSiblingState(realPath) {
  const stateDir = path.join(os.tmpdir(), 'open-view');
  let jsPath = realPath;
  try { jsPath = fs.realpathSync(realPath); } catch {}
  for (const candidate of new Set([jsPath, realPath])) {
    const file = path.join(stateDir, `${crypto.createHash('sha1').update(candidate.toLowerCase()).digest('hex').slice(0, 16)}.json`);
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object') continue;
      const pid = alive(raw.pid) ? raw.pid : alive(raw.devPid) ? raw.devPid : null;
      if (!pid) continue;
      const targetUrl = typeof raw.target === 'string' && isLoopbackTarget(raw.target) ? raw.target : null;
      const proxyUrl = typeof raw.proxyUrl === 'string' && isLoopbackTarget(raw.proxyUrl) ? raw.proxyUrl : null;
      // The Studio URL carries its token in the hash; only the origin is exposed.
      const studioUrl = Number.isInteger(raw.port) && alive(raw.pid) ? `http://localhost:${raw.port}` : null;
      if (!targetUrl && !proxyUrl && !studioUrl) continue;
      return { targetUrl, proxyUrl, studioUrl, pid };
    } catch {}
  }
  return null;
}

export function inspectGitWorkspace(projectDir, { includeSiblingStates = true } = {}) {
  if (!projectDir) return emptyWorkspace();
  const cwd = path.resolve(projectDir);
  const top = tryGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) return emptyWorkspace();
  const repoRoot = canonical(top.trim());
  let commonRaw = tryGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!commonRaw || commonRaw.startsWith('--path-format')) {
    const rel = tryGit(cwd, ['rev-parse', '--git-common-dir']);
    commonRaw = rel ? path.resolve(cwd, rel.trim()) : null;
  }
  const commonDir = commonRaw ? canonical(commonRaw.trim()) : null;
  const curKey = pathKey(repoRoot);

  const worktrees = parseWorktreePorcelain(tryGit(cwd, ['worktree', 'list', '--porcelain']) || '').map((w, i) => {
    const realPath = w.prunable ? path.resolve(w.path) : canonical(w.path);
    return {
      path: path.resolve(w.path),
      realPath,
      name: path.basename(realPath),
      branch: w.branch,
      head: w.head,
      shortHead: w.head ? w.head.slice(0, 7) : null,
      detached: w.detached,
      locked: w.locked,
      prunable: w.prunable,
      bare: w.bare,
      isCurrent: pathKey(realPath) === curKey,
      isMain: i === 0,
      dirtyCount: null,
      dirty: null,
      runningDev: null,
    };
  });

  let siblingBudget = MAX_SIBLING_STATUS;
  for (const w of worktrees) {
    if (w.bare || w.prunable) continue;
    if (w.isCurrent) {
      const st = tryGit(w.realPath, ['status', '--porcelain=v1'], GIT_STATUS_TIMEOUT_MS);
      if (st !== null) { w.dirty = parseStatusPorcelain(st); w.dirtyCount = w.dirty.total; }
      else { w.dirtyUnknown = true; }
    } else if (includeSiblingStates && siblingBudget-- > 0) {
      const st = tryGit(w.realPath, ['status', '--porcelain=v1'], GIT_SIBLING_TIMEOUT_MS);
      if (st !== null) { w.dirty = parseStatusPorcelain(st); w.dirtyCount = w.dirty.total; }
    }
    if (includeSiblingStates) w.runningDev = readSiblingState(w.realPath);
  }

  const byBranch = new Map(worktrees.filter((w) => w.branch).map((w) => [w.branch, w.realPath]));
  const refs = tryGit(cwd, ['for-each-ref', '--format=%(refname:short)%09%(objectname:short)%09%(HEAD)%09%(subject)', 'refs/heads']) || '';
  const branches = refs.split('\n').filter(Boolean).slice(0, MAX_BRANCHES).map((line) => {
    const [name, shortHead, head, ...subject] = line.replace(/\r$/, '').split('\t');
    return { name, shortHead, subject: subject.join('\t').slice(0, 200), isCurrent: head === '*', worktreePath: byBranch.get(name) || null };
  });

  const curWt = worktrees.find((w) => w.isCurrent) || null;
  const headSha = curWt?.head || tryGit(cwd, ['rev-parse', 'HEAD'])?.trim() || null;
  const branchName = curWt ? (curWt.detached ? null : (curWt.branch || null)) : (tryGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])?.trim() || null);
  let dirty = curWt?.dirty ?? null;
  if (dirty === null && !curWt?.dirtyUnknown) {
    const st = tryGit(cwd, ['status', '--porcelain=v1'], GIT_STATUS_TIMEOUT_MS);
    if (st !== null) dirty = parseStatusPorcelain(st);
  }
  const dirtyUnknown = dirty === null;
  const current = {
    branch: branchName,
    head: headSha,
    shortHead: headSha ? headSha.slice(0, 7) : null,
    detached: !branchName,
    worktreePath: repoRoot,
    worktreeName: path.basename(repoRoot),
    isMainWorktree: Boolean(curWt?.isMain),
    dirty,
    dirtyCount: dirtyUnknown ? null : dirty.total,
    dirtyUnknown,
  };
  return { isGitRepo: true, repoRoot, commonDir, current, worktrees, branches };
}

/** Non-blocking async git workspace inspector for Studio HTTP endpoints. */
export async function inspectGitWorkspaceAsync(projectDir, { includeSiblingStates = true } = {}) {
  if (!projectDir) return emptyWorkspace();
  const cwd = path.resolve(projectDir);
  const top = await tryGitAsync(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) return emptyWorkspace();
  const repoRoot = canonical(top.trim());
  const curKey = pathKey(repoRoot);

  const [commonAbs, wtText, refsRaw, curStatusRaw] = await Promise.all([
    tryGitAsync(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    tryGitAsync(cwd, ['worktree', 'list', '--porcelain']),
    tryGitAsync(cwd, ['for-each-ref', '--format=%(refname:short)%09%(objectname:short)%09%(HEAD)%09%(subject)', 'refs/heads']),
    tryGitAsync(repoRoot, ['status', '--porcelain=v1'], GIT_STATUS_TIMEOUT_MS),
  ]);

  let commonRaw = commonAbs;
  if (!commonRaw || commonRaw.startsWith('--path-format')) {
    const rel = await tryGitAsync(cwd, ['rev-parse', '--git-common-dir']);
    commonRaw = rel ? path.resolve(cwd, rel.trim()) : null;
  }
  const commonDir = commonRaw ? canonical(commonRaw.trim()) : null;

  const worktrees = parseWorktreePorcelain(wtText || '').map((w, i) => {
    const realPath = w.prunable ? path.resolve(w.path) : canonical(w.path);
    return {
      path: path.resolve(w.path),
      realPath,
      name: path.basename(realPath),
      branch: w.branch,
      head: w.head,
      shortHead: w.head ? w.head.slice(0, 7) : null,
      detached: w.detached,
      locked: w.locked,
      prunable: w.prunable,
      bare: w.bare,
      isCurrent: pathKey(realPath) === curKey,
      isMain: i === 0,
      dirtyCount: null,
      dirty: null,
      dirtyUnknown: false,
      runningDev: includeSiblingStates ? readSiblingState(realPath) : null,
    };
  });

  const curDirty = curStatusRaw !== null ? parseStatusPorcelain(curStatusRaw) : null;
  const curWt = worktrees.find((w) => w.isCurrent) || null;
  if (curWt) {
    if (curDirty !== null) { curWt.dirty = curDirty; curWt.dirtyCount = curDirty.total; }
    else { curWt.dirtyUnknown = true; }
  }

  if (includeSiblingStates) {
    const siblings = worktrees.filter((w) => !w.isCurrent && !w.bare && !w.prunable).slice(0, MAX_SIBLING_STATUS);
    const CONCURRENCY = 4;
    for (let i = 0; i < siblings.length; i += CONCURRENCY) {
      await Promise.all(
        siblings.slice(i, i + CONCURRENCY).map(async (w) => {
          const st = await tryGitAsync(w.realPath, ['status', '--porcelain=v1'], GIT_SIBLING_TIMEOUT_MS);
          if (st !== null) { w.dirty = parseStatusPorcelain(st); w.dirtyCount = w.dirty.total; }
        }),
      );
    }
  }

  const byBranch = new Map(worktrees.filter((w) => w.branch).map((w) => [w.branch, w.realPath]));
  const branches = String(refsRaw || '').split('\n').filter(Boolean).slice(0, MAX_BRANCHES).map((line) => {
    const [name, shortHead, head, ...subject] = line.replace(/\r$/, '').split('\t');
    return { name, shortHead, subject: subject.join('\t').slice(0, 200), isCurrent: head === '*', worktreePath: byBranch.get(name) || null };
  });

  const headSha = curWt?.head || (await tryGitAsync(cwd, ['rev-parse', 'HEAD']))?.trim() || null;
  const branchName = curWt
    ? (curWt.detached ? null : (curWt.branch || null))
    : ((await tryGitAsync(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']))?.trim() || null);
  const dirtyUnknown = curDirty === null;
  const current = {
    branch: branchName,
    head: headSha,
    shortHead: headSha ? headSha.slice(0, 7) : null,
    detached: !branchName,
    worktreePath: repoRoot,
    worktreeName: path.basename(repoRoot),
    isMainWorktree: Boolean(curWt?.isMain),
    dirty: curDirty,
    dirtyCount: dirtyUnknown ? null : curDirty.total,
    dirtyUnknown,
  };
  return { isGitRepo: true, repoRoot, commonDir, current, worktrees, branches };
}

export function validateBranchName(branch) {
  if (typeof branch !== 'string' || !branch || branch.length > 200) return false;
  if (branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.') || branch.endsWith('.lock')) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//') || branch === '@') return false;
  // Whitespace, control characters and the characters git forbids in ref names.
  if (/[\s\x00-\x1f\x7f~^:?*[\\]/.test(branch)) return false;
  return !branch.split('/').some((part) => part.startsWith('.'));
}

export function resolveVerifiedWorktree(projectDir, targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || /[\x00-\x1f]/.test(targetPath)) return null;
  let real;
  try { real = fs.realpathSync.native(path.resolve(targetPath)); } catch { return null; }
  const info = inspectGitWorkspace(projectDir, { includeSiblingStates: false });
  if (!info.isGitRepo) return null;
  const key = pathKey(real);
  const wt = info.worktrees.find((w) => !w.bare && !w.prunable && pathKey(w.realPath) === key);
  if (!wt) return null;
  // The target must share this repository's git-common-dir.
  const common = tryGit(wt.realPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    || (() => { const r = tryGit(wt.realPath, ['rev-parse', '--git-common-dir']); return r ? path.resolve(wt.realPath, r.trim()) : null; })();
  if (!common || !info.commonDir || pathKey(common.trim()) !== pathKey(info.commonDir)) return null;
  return wt;
}

const httpError = (status, code, message, extra = {}) => Object.assign(new Error(message), { statusCode: status, code, ...extra });

export function switchGitBranch(projectDir, branch) {
  if (!validateBranchName(branch)) throw httpError(400, 'INVALID_BRANCH', 'Invalid branch name.');
  const info = inspectGitWorkspace(projectDir, { includeSiblingStates: false });
  if (!info.isGitRepo) throw httpError(400, 'NOT_GIT_REPO', 'Project is not inside a git repository.');
  const local = info.branches.find((b) => b.name === branch);
  if (!local) throw httpError(400, 'UNKNOWN_BRANCH', 'Branch not found in local refs/heads.');
  if (info.current?.branch === branch) return { changed: false, branch };
  if (local.worktreePath && pathKey(local.worktreePath) !== pathKey(info.repoRoot)) {
    throw httpError(409, 'BRANCH_IN_OTHER_WORKTREE', 'Branch is checked out in another worktree.', { worktreePath: local.worktreePath });
  }
  let status;
  try {
    status = git(projectDir, ['status', '--porcelain=v1'], GIT_STATUS_TIMEOUT_MS);
  } catch (err) {
    throw httpError(
      409,
      'STATUS_CHECK_FAILED',
      `Could not verify worktree cleanliness before switching branches: ${String(err?.message || err).split('\n')[0].slice(0, 160)}`,
    );
  }
  if (status.trim()) {
    throw httpError(409, 'DIRTY_WORKTREE', 'The worktree has uncommitted changes; commit or stash them before switching branches.');
  }
  try {
    execFileSync('git', ['switch', '--', branch], { cwd: projectDir, timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    throw httpError(409, 'SWITCH_FAILED', `git switch failed: ${String(err?.stderr || err?.message || '').trim().split('\n')[0].slice(0, 200)}`);
  }
  return { changed: true, branch };
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// The command scripts/launch.mjs would run for this directory (launch.json, else package.json dev/start), moved to `port`.
export async function resolveProjectDevCommand(projectDir, port) {
  const pkg = readJsonFile(path.join(projectDir, 'package.json')) || {};
  const cfg = (readJsonFile(path.join(projectDir, '.claude', 'launch.json'))?.configurations || []).find((c) => c && c.runtimeExecutable);
  let plan = null;
  if (cfg) {
    const exe = String(cfg.runtimeExecutable);
    const a = (cfg.runtimeArgs || []).map(String);
    const name = /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?$/i.test(path.basename(exe)) ? (a[0] === 'run' ? a[1] : a[0]) : null;
    plan = name && pkg.scripts?.[name] ? { script: pkg.scripts[name] } : { cmd: [exe, ...a].map((s) => (/\s/.test(s) ? `"${s}"` : s)).join(' ') };
  } else if (pkg.scripts?.dev || pkg.scripts?.start) {
    plan = { script: pkg.scripts.dev || pkg.scripts.start };
  }
  if (!plan) return null;
  let moved;
  try {
    // Loaded lazily: launch.mjs imports mcp-stdio, which imports this module.
    const { commandForPort } = await import('../scripts/launch.mjs');
    moved = commandForPort(plan, port);
  } catch {
    moved = { command: plan.cmd || String(plan.script).trim(), movable: false };
  }
  return { command: moved.command, movable: moved.movable, cwd: projectDir, port };
}

const portOpen = (port, host) => new Promise((resolve) => {
  const s = net.connect({ port, host });
  const done = (ok) => { s.destroy(); resolve(ok); };
  s.setTimeout(400, () => done(false));
  s.once('connect', () => done(true));
  s.once('error', () => done(false));
});
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

export async function loopbackAnswers(url) {
  if (!isLoopbackTarget(url)) return false;
  try {
    await fetch(url, { signal: AbortSignal.timeout(1000), redirect: 'manual' });
    return true;
  } catch { return false; }
}

function killTree(pid) {
  if (!Number.isInteger(pid)) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
  }
}

export function createManagedDevController({ readyTimeoutMs = 12000 } = {}) {
  let cur = null;
  const tail = [];

  function getStatus() {
    if (!cur) return { running: false, pid: null, port: null, targetUrl: null, projectDir: null, command: null, startedAt: null };
    return { running: cur.exited === null, pid: cur.pid, port: cur.port, targetUrl: cur.targetUrl, projectDir: cur.projectDir, command: cur.command, startedAt: cur.startedAt };
  }

  async function stop() {
    const prev = cur;
    cur = null;
    if (!prev || prev.exited !== null) return false;
    killTree(prev.pid);
    const end = Date.now() + 4000;
    while (prev.exited === null && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    return true;
  }

  async function start(projectDir, { port, studioPort, ingestToken, preloadUrl } = {}) {
    await stop();
    const devPort = Number.isInteger(port) && port > 0 ? port : await freePort();
    const plan = await resolveProjectDevCommand(projectDir, devPort);
    if (!plan) return null;
    const env = { ...process.env };
    const pk = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    env[pk] = `${path.join(projectDir, 'node_modules', '.bin')}${path.delimiter}${env[pk] || ''}`;
    Object.assign(env, { PORT: String(devPort), BROWSER: 'none' });
    if (preloadUrl && ingestToken && studioPort) {
      Object.assign(env, {
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--import ${preloadUrl}`,
        OPEN_VIEW_INGEST_URL: `http://127.0.0.1:${studioPort}/api/ingest`,
        OPEN_VIEW_TOKEN: ingestToken,
      });
    }
    tail.length = 0;
    // The project's own dev script, run as `npm run dev` would (same as scripts/launch.mjs); no request data reaches it.
    const child = spawn(plan.command, { cwd: projectDir, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
    const entry = { child, pid: child.pid, port: devPort, targetUrl: null, projectDir, command: plan.command, startedAt: new Date().toISOString(), exited: null };
    const onData = (buf) => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) if (line.trim()) tail.push(line.slice(0, 300));
      if (tail.length > 30) tail.splice(0, tail.length - 30);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => { entry.exited = code ?? 'signal'; });
    child.once('error', () => { entry.exited = 'error'; });
    cur = entry;
    const end = Date.now() + readyTimeoutMs;
    while (Date.now() < end) {
      if (await portOpen(devPort, '127.0.0.1')) { entry.targetUrl = `http://127.0.0.1:${devPort}`; break; }
      if (await portOpen(devPort, '::1')) { entry.targetUrl = `http://localhost:${devPort}`; break; }
      if (entry.exited !== null) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!entry.targetUrl) {
      const reason = entry.exited !== null ? `exited (code ${entry.exited})` : `did not open port ${devPort} within ${readyTimeoutMs / 1000}s`;
      await stop();
      throw new Error(`The dev server ${reason}. ${tail.slice(-5).join(' | ')}`.trim());
    }
    return getStatus();
  }

  return { start, stop, getStatus };
}
