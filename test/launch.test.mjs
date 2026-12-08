import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { commandForPort } from '../scripts/launch.mjs';

const launcher = new URL('../scripts/launch.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const run = (...args) => JSON.parse(execFileSync(process.execPath, [launcher, ...args, '--json'], { encoding: 'utf8' }));

test('plugin launcher starts one Studio per project, reuses it, and stops it', async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-launch-'));
  await fs.writeFile(path.join(project, 'index.js'), 'export const x = 1;\n');
  try {
    // A port nothing else in this suite uses; an unreachable target keeps the test independent of local dev servers.
    const first = run('--project', project, '--port', '4561', '--target', 'http://127.0.0.1:9');
    assert.match(first.url, /^http:\/\/localhost:\d+\/#token=[0-9a-f]{64}$/);
    assert.equal(first.reused, false);
    assert.match(first.preload, /^file:\/\/.*\/lib\/preload\.mjs$/);
    assert.equal(first.ingestUrl, `http://127.0.0.1:${first.port}/api/ingest`);

    const home = await fetch(`http://127.0.0.1:${first.port}/`);
    assert.equal(home.status, 200);

    const second = run('--project', project);
    assert.equal(second.reused, true);
    assert.equal(second.url, first.url);

    const status = run('--project', project, '--status');
    assert.equal(status.running, true);
    assert.equal(status.url, first.url);
    assert.equal(status.webProject, false);

    assert.equal(run('--project', project, '--stop').stopped, true);
    await new Promise((r) => setTimeout(r, 500));
    await assert.rejects(fetch(`http://127.0.0.1:${first.port}/`));
    assert.equal(run('--project', project, '--status').running, false);
    // Stopping removes this project's state and log from the shared temp folder.
    const key = crypto.createHash('sha1').update((await fs.realpath(project)).toLowerCase()).digest('hex').slice(0, 16);
    const left = (await fs.readdir(path.join(os.tmpdir(), 'open-view')).catch(() => [])).filter((f) => f.startsWith(key));
    assert.deepEqual(left, []);
  } finally {
    try { run('--project', project, '--stop'); } catch { /* already stopped */ }
    await fs.rm(project, { recursive: true, force: true });
  }
});

test('dev commands move to the given port when the port can be moved', () => {
  assert.deepEqual(commandForPort({ script: 'next dev -p 3100' }, 3101), { command: 'next dev -p 3101', movable: true });
  assert.deepEqual(commandForPort({ script: 'vite --port=5173 --host' }, 5174), { command: 'vite --port=5174 --host', movable: true });
  assert.deepEqual(commandForPort({ script: 'next dev' }, 3001), { command: 'next dev -p 3001', movable: true });
  assert.deepEqual(commandForPort({ script: 'vite' }, 5174), { command: 'vite --port 5174', movable: true });
  // A compound script or an unknown tool keeps its text; only the PORT variable can move it.
  assert.deepEqual(commandForPort({ script: 'npm run css && next dev' }, 3001), { command: 'npm run css && next dev', movable: false });
  assert.deepEqual(commandForPort({ cmd: 'python app.py' }, 8001), { command: 'python app.py', movable: false });
});

test('launcher starts the dev server on the next port, gives the proxy its own port, and stops both', async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-launch-dev-'));
  // A stand-in dev server that reports the environment Open View gave it.
  await fs.writeFile(path.join(project, 'dev.js'), [
    "const http = require('http');",
    "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);",
    "http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ port, auth: process.env.AUTH_URL, token: Boolean(process.env.OPEN_VIEW_TOKEN), preload: /preload\.mjs/.test(process.env.NODE_OPTIONS || '') })); }).listen(port, '127.0.0.1');",
  ].join('\n'));
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'node dev.js --port 4590' } }));
  await fs.writeFile(path.join(project, '.env.local'), 'AUTH_URL=http://203.0.113.7:4590\n');
  try {
    const statik = run('--project', project, '--port', '4562', '--no-dev');
    assert.equal(statik.target, null);

    // --dev-only replaces the static Studio with one attached to a dev server it starts, at the same address.
    const live = run('--project', project, '--dev-only');
    assert.equal(live.reused, false);
    assert.equal(live.url, statik.url);
    assert.equal(live.target, 'http://127.0.0.1:4591');
    assert.equal(live.proxyUrl, 'http://localhost:4590');
    assert.equal(live.authUrl, 'http://localhost:4590');
    assert.ok(Number.isInteger(live.devPid));

    const seen = await (await fetch('http://127.0.0.1:4590/')).json();
    assert.deepEqual(seen, { port: 4591, auth: 'http://localhost:4590', token: true, preload: true });

    assert.equal(run('--project', project, '--status').devPid, live.devPid);
    const stop = run('--project', project, '--stop');
    assert.deepEqual(stop, { stopped: true, devStopped: true });
    await new Promise((r) => setTimeout(r, 500));
    await assert.rejects(fetch('http://127.0.0.1:4591/'));
  } finally {
    try { run('--project', project, '--stop'); } catch { /* already stopped */ }
    await fs.rm(project, { recursive: true, force: true });
  }
});

test('--dev-only starts just the dev server on its own port; a Studio started later attaches and stops it', async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-launch-devonly-'));
  await fs.writeFile(path.join(project, 'dev.js'), [
    "const http = require('http');",
    "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);",
    "http.createServer((req, res) => res.end(JSON.stringify({ port, traced: Boolean(process.env.OPEN_VIEW_TOKEN) }))).listen(port, '127.0.0.1');",
  ].join('\n'));
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'node dev.js --port 4593' } }));
  try {
    assert.equal(run('--project', project, '--status').canStartDev, true);

    const dev = run('--project', project, '--dev-only');
    assert.equal(dev.target, 'http://127.0.0.1:4593');
    assert.ok(Number.isInteger(dev.devPid));
    assert.deepEqual(await (await fetch('http://127.0.0.1:4593/')).json(), { port: 4593, traced: false });

    const idle = run('--project', project, '--status');
    assert.equal(idle.running, false);
    assert.equal(idle.target, 'http://127.0.0.1:4593');
    assert.equal(idle.devPid, dev.devPid);
    assert.equal(idle.canStartDev, false);
    assert.equal(run('--project', project, '--dev-only').reused, true);

    const studio = run('--project', project, '--port', '4563', '--no-dev');
    assert.equal(studio.target, 'http://127.0.0.1:4593');
    assert.equal(studio.devPid, dev.devPid);

    assert.deepEqual(run('--project', project, '--stop'), { stopped: true, devStopped: true });
    await new Promise((r) => setTimeout(r, 500));
    await assert.rejects(fetch('http://127.0.0.1:4593/'));
  } finally {
    try { run('--project', project, '--stop'); } catch { /* already stopped */ }
    await fs.rm(project, { recursive: true, force: true });
  }
});
