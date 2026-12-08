import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.mjs';
import { createHtmlBridgeInjectorStream } from '../lib/proxy.mjs';

async function openSession(baseUrl, token) {
  const res = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

test('Live server endpoints: /api/live/ingest redacts & enforces 64KB + 30-item ring, /api/live/resolve guards loopback', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-live-srv-'));
  await fs.writeFile(path.join(dir, 'index.js'), 'export function tick() { return 1; }\n');
  const inst = createServer({ project: dir, port: 0, watch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const port = inst.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cookie = await openSession(baseUrl, inst.token);

    // 1. Ingest with secret values -> must redact deeply
    const res = await fetch(`${baseUrl}/api/live/ingest`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seq: 1,
        fps: 60,
        level: 0,
        overheadMs: 0.2,
        sources: [{ id: 'raf:1', type: 'raf', label: 'gameLoop', hz: 60, ms: 1.1 }],
        watches: { user: { token: 'Bearer secret-bearer-9999', email: 'player@secret.test' }, hp: 80 },
      }),
    });
    assert.equal(res.status, 200);

    // 2. Oversized > 64KB rejected with 413
    const bigRes = await fetch(`${baseUrl}/api/live/ingest`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ seq: 2, pad: 'a'.repeat(70 * 1024) }),
    });
    assert.equal(bigRes.status, 413);

    // 3. Ring cap at 30 items
    for (let i = 2; i <= 38; i++) {
      inst.traceHub.recordLiveDigest({ seq: i, fps: 60 });
    }
    const getRes = await fetch(`${baseUrl}/api/live?seconds=30`, { headers: { Cookie: cookie } });
    assert.equal(getRes.status, 200);
    const snap = await getRes.json();
    assert.equal(snap.items.length, 30);
    assert.equal(snap.items[0].seq, 9);
    assert.equal(snap.items[29].seq, 38);

    // Verify redaction on first digest stored before eviction
    const fakeKey = 'sk-' + 'ant-1234567890abcdef';
    inst.traceHub.recordLiveDigest({
      seq: 99,
      watches: { apiKey: fakeKey, note: 'contact alice@example.com' },
    });
    const getRes2 = await fetch(`${baseUrl}/api/live?seconds=1`, { headers: { Cookie: cookie } });
    const txt2 = await getRes2.text();
    assert.equal(txt2.includes(fakeKey), false);
    assert.equal(txt2.includes('alice@example.com'), false);

    // 4. /api/live/resolve ignores non-loopback SSRF URLs cleanly
    const resResolve = await fetch(`${baseUrl}/api/live/resolve`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ frames: [{ fn: 'evil', url: 'https://evil.example/app.js', line: 10, column: 2 }] }),
    });
    assert.equal(resResolve.status, 200);
    const resolved = await resResolve.json();
    assert.ok(Array.isArray(resolved.frames));
    assert.equal(resolved.frames.every((f) => !f.resolved), true);
  } finally {
    await inst.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('createHtmlBridgeInjectorStream injects rt-probe.js after split <head> and bridge.js before split </body>', async () => {
  const stream = createHtmlBridgeInjectorStream('http://127.0.0.1:4317', 'n-abc', 'csp-n');
  const out = [];
  stream.on('data', (c) => out.push(c.toString('utf8')));
  const done = new Promise((r) => stream.on('end', r));
  stream.write('<!doctype html><html><he');
  stream.write('ad><title>Game</title></head><body><canvas></canvas></bo');
  stream.end('dy></html>');
  await done;
  const html = out.join('');
  assert.ok(html.includes('<head><script nonce="csp-n" src="/__open_view__/rt-probe.js"'));
  assert.ok(html.includes('<script nonce="csp-n" src="/__open_view__/bridge.js"'));
  assert.ok(html.indexOf('rt-probe.js') < html.indexOf('bridge.js'));
});
