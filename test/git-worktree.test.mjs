import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createServer } from '../server.mjs';
import { inspectGitWorkspace, inspectGitWorkspaceAsync, parseStatusPorcelain, validateBranchName, resolveVerifiedWorktree } from '../lib/git-worktree.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
const devServer = (label) => `const http = require('http');
http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('branch:${label}'); })
  .listen(Number(process.env.PORT), '127.0.0.1');
`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

let root;
let mainDir;
let altDir;
let outsideDir;

before(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ov-git-')));
  mainDir = path.join(root, 'main');
  altDir = path.join(root, 'alt');
  outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-git-outside-'));
  fs.mkdirSync(mainDir);
  git(mainDir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(mainDir, 'package.json'), JSON.stringify({ name: 'g', private: true, scripts: { dev: 'node server.cjs' } }));
  fs.writeFileSync(path.join(mainDir, 'server.cjs'), devServer('main'));
  git(mainDir, 'add', '-A');
  git(mainDir, 'commit', '-q', '-m', 'main server');
  git(mainDir, 'branch', 'other');
  git(mainDir, 'switch', '-q', '-c', 'feat/alt');
  fs.writeFileSync(path.join(mainDir, 'server.cjs'), devServer('feat/alt'));
  git(mainDir, 'commit', '-q', '-am', 'alt server');
  git(mainDir, 'switch', '-q', 'main');
  git(mainDir, 'worktree', 'add', '-q', altDir, 'feat/alt');
});

after(() => {
  try { git(mainDir, 'worktree', 'remove', '--force', altDir); } catch {}
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function startStudio(project) {
  const inst = createServer({ project, port: 0, watch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${inst.server.address().port}`;
  const sess = await fetch(`${base}/api/session`, { method: 'POST', headers: { Authorization: `Bearer ${inst.token}` } });
  const cookie = sess.headers.get('set-cookie').split(';')[0];
  const get = async (p) => (await fetch(`${base}${p}`, { headers: { Cookie: cookie } })).json();
  const post = async (p, body) => {
    const r = await fetch(`${base}${p}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { inst, base, get, post };
}

test('validateBranchName rejects unsafe names', () => {
  for (const ok of ['main', 'feat/alt', 'release-1.2', 'user_x/fix']) assert.equal(validateBranchName(ok), true, ok);
  for (const bad of ['', '-x', '../x', 'a..b', 'a b', 'x@{1}', 'a\u0001b', 'a~1', 'x.lock', '/x', 'x/', '.hidden', 42]) {
    assert.equal(validateBranchName(bad), false, String(bad));
  }
});

test('inspectGitWorkspace lists worktrees, branches, HEAD SHAs and dirty counts', () => {
  fs.writeFileSync(path.join(altDir, 'scratch.txt'), 'x');
  try {
    const g = inspectGitWorkspace(mainDir);
    assert.equal(g.isGitRepo, true);
    assert.equal(g.current.branch, 'main');
    assert.equal(g.current.dirtyCount, 0);
    assert.equal(g.worktrees.length, 2);
    const main = g.worktrees.find((w) => w.isCurrent);
    const alt = g.worktrees.find((w) => !w.isCurrent);
    assert.equal(main.branch, 'main');
    assert.equal(main.isMain, true);
    assert.equal(alt.branch, 'feat/alt');
    assert.equal(alt.dirtyCount, 1);
    assert.equal(alt.dirty.untracked, 1);
    assert.equal(main.head, git(mainDir, 'rev-parse', 'main').trim());
    assert.equal(alt.head, git(mainDir, 'rev-parse', 'feat/alt').trim());
    assert.deepEqual(g.branches.map((b) => b.name).sort(), ['feat/alt', 'main', 'other']);
    const altBranch = g.branches.find((b) => b.name === 'feat/alt');
    assert.equal(altBranch.subject, 'alt server');
    assert.equal(altBranch.worktreePath.toLowerCase(), alt.realPath.toLowerCase());
    assert.equal(g.branches.find((b) => b.name === 'main').isCurrent, true);
    assert.ok(resolveVerifiedWorktree(mainDir, altDir));
    assert.equal(resolveVerifiedWorktree(mainDir, outsideDir), null);
    assert.equal(inspectGitWorkspace(outsideDir).isGitRepo, false);
  } finally {
    fs.rmSync(path.join(altDir, 'scratch.txt'), { force: true });
  }
});

test('GET /api/config has a git summary and GET /api/git returns worktrees and branches', async () => {
  const s = await startStudio(mainDir);
  try {
    const cfg = await s.get('/api/config');
    assert.equal(cfg.git.isGitRepo, true);
    assert.equal(cfg.git.branch, 'main');
    assert.equal(cfg.git.worktreeCount, 2);
    assert.equal(cfg.git.branchCount, 3);
    assert.equal(cfg.git.dirtyCount, 0);
    const g = await s.get('/api/git');
    assert.equal(g.worktrees.length, 2);
    assert.equal(g.branches.length, 3);
    assert.equal(g.managedDev.running, false);
  } finally {
    await s.inst.close();
  }
});

test('POST /api/git/switch rejects unverified paths and invalid branch names', async () => {
  const s = await startStudio(mainDir);
  try {
    for (const p of [outsideDir, path.join(mainDir, '.git'), path.join(root, 'missing'), root]) {
      const r = await s.post('/api/git/switch', { mode: 'worktree', worktreePath: p });
      assert.ok([400, 403].includes(r.status), `${p} -> ${r.status}`);
    }
    for (const b of ['../main', '-f', 'a b', 'x@{0}']) {
      const r = await s.post('/api/git/switch', { mode: 'checkout', branch: b });
      assert.equal(r.status, 400, b);
    }
    assert.equal((await s.post('/api/git/switch', { mode: 'checkout', branch: 'nope' })).status, 400);
    assert.equal((await s.post('/api/git/switch', { mode: 'rm' })).status, 400);
    assert.equal((await s.get('/api/config')).project, mainDir);
  } finally {
    await s.inst.close();
  }
});

test('checkout on a dirty worktree returns 409 DIRTY_WORKTREE and leaves files alone', async () => {
  const s = await startStudio(mainDir);
  const scratch = path.join(mainDir, 'wip.txt');
  fs.writeFileSync(scratch, 'unsaved work');
  try {
    const r = await s.post('/api/git/switch', { mode: 'checkout', branch: 'other' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'DIRTY_WORKTREE');
    assert.equal(fs.readFileSync(scratch, 'utf8'), 'unsaved work');
    assert.equal(git(mainDir, 'branch', '--show-current').trim(), 'main');
  } finally {
    fs.rmSync(scratch, { force: true });
    await s.inst.close();
  }
});

test('clean checkout switch and branch-in-other-worktree handling', async () => {
  const s = await startStudio(mainDir);
  try {
    const r = await s.post('/api/git/switch', { mode: 'checkout', branch: 'other' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.git.current.branch, 'other');
    assert.equal(r.body.config.git.branch, 'other');
    assert.equal(git(mainDir, 'branch', '--show-current').trim(), 'other');
    const refused = await s.post('/api/git/switch', { mode: 'checkout', branch: 'feat/alt', preferWorktree: false });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'BRANCH_IN_OTHER_WORKTREE');
    const back = await s.post('/api/git/switch', { mode: 'checkout', branch: 'main' });
    assert.equal(back.status, 200);
    assert.equal(git(mainDir, 'branch', '--show-current').trim(), 'main');
  } finally {
    try { git(mainDir, 'switch', '--', 'main'); } catch {}
    await s.inst.close();
  }
});

test('worktree switch starts that worktree\'s dev server, proxies it, and close() stops it', async () => {
  const s = await startStudio(mainDir);
  let pid = null;
  try {
    const r = await s.post('/api/git/switch', { mode: 'worktree', worktreePath: altDir, restartDev: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.devNote, 'started');
    assert.equal(r.body.switchedToWorktree, true);
    assert.equal(r.body.config.project.toLowerCase(), altDir.toLowerCase());
    assert.equal(r.body.config.git.branch, 'feat/alt');
    assert.equal(r.body.managedDev.running, true);
    pid = r.body.managedDev.pid;
    assert.ok(r.body.config.proxyUrl);
    const text = await (await fetch(r.body.config.proxyUrl)).text();
    assert.equal(text, 'branch:feat/alt');
    // Branch name as the selector moves back to the main worktree (no dev restart requested here).
    const back = await s.post('/api/git/switch', { mode: 'checkout', branch: 'main' });
    assert.equal(back.status, 200);
    assert.equal(back.body.switchedToWorktree, true);
    assert.equal(back.body.config.project.toLowerCase(), mainDir.toLowerCase());
  } finally {
    await s.inst.close();
  }
  assert.ok(pid);
  const end = Date.now() + 5000;
  while (alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(pid), false, 'managed dev server must be stopped on close');
  assert.equal(s.inst.managedDev.getStatus().running, false);
});

test('inspectGitWorkspaceAsync matches sync results and parseStatusPorcelain handles >20k dirty lines', async () => {
  const bigStatus = Array.from({ length: 20500 }, (_, i) => (i % 3 === 0 ? `?? file-${i}.txt` : ` M src/file-${i}.ts`)).join('\n');
  const parsed = parseStatusPorcelain(bigStatus);
  assert.equal(parsed.total, 20500);
  assert.equal(parsed.untracked, 6834);
  assert.equal(parsed.modified, 13666);

  const info = await inspectGitWorkspaceAsync(mainDir);
  assert.equal(info.isGitRepo, true);
  assert.equal(info.current.branch, 'main');
  assert.equal(info.current.dirtyUnknown, false);
  assert.equal(typeof info.current.dirtyCount, 'number');
  assert.equal(info.worktrees.length, 2);
});
