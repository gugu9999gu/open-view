import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const launcher = new URL('../scripts/launch.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const run = (...args) => JSON.parse(execFileSync(process.execPath, [launcher, ...args, '--json'], { encoding: 'utf8' }));

test('plugin launcher starts one Studio per project, reuses it, and stops it', async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-launch-'));
  await fs.writeFile(path.join(project, 'index.js'), 'export const x = 1;\n');
  try {
    // A port nothing else in this suite uses; an unreachable target keeps the test independent of local dev servers.
    const first = run('--project', project, '--port', '4561', '--target', 'http://127.0.0.1:9');
    assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/#token=[0-9a-f]{64}$/);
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
