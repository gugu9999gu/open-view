import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from '../server.mjs';
import { createFakeRunner, createFakePng } from './helpers/fake-runner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_ANDROID = path.join(ROOT, 'examples', 'mobile-demo', 'android');

async function startTestServer(opts = {}) {
  const inst = createServer({ project: DEMO_ANDROID, port: 0, watch: false, ...opts });
  await new Promise((resolve) => inst.server.listen(0, '127.0.0.1', resolve));
  const { port } = inst.server.address();
  const base = `http://127.0.0.1:${port}`;
  const sessionRes = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${inst.token}` },
  });
  const cookie = sessionRes.headers.get('set-cookie').split(';')[0];
  return { inst, port, base, cookie };
}

test('Phase M2: server /api/mobile/* handles missing tools cleanly with reason codes and 409 JSON on /screen', async () => {
  const { inst, base, cookie } = await startTestServer({
    mobile: {
      runner: createFakeRunner({}),
      tools: { adb: null, xcrun: null, flutter: null },
    },
  });
  try {
    const stRes = await fetch(`${base}/api/mobile/status`, { headers: { Cookie: cookie } });
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.available, false);
    assert.equal(st.reason, 'ADB_NOT_FOUND');

    const scrRes = await fetch(`${base}/api/mobile/screen?device=emulator-5554`, { headers: { Cookie: cookie } });
    assert.equal(scrRes.status, 409);
    const scrJson = await scrRes.json();
    assert.equal(scrJson.code, 'ADB_NOT_FOUND');
  } finally {
    await inst.close();
  }
});

test('Phase M2 & M3: PNG round-trip + ETag 304, cookie-only screen, CSRF/Origin, input whitelist, and separate ingestToken', async () => {
  const png = createFakePng(1080, 2400);
  const xml = '<hierarchy><node class="android.widget.Button" resource-id="com.example.ovdemo:id/pay_now_btn" text="Pay Now" bounds="[10,20][300,120]" clickable="true"/></hierarchy>';
  const runner = createFakeRunner({
    'adb devices -l': { stdout: 'List of devices attached\nemulator-5554 device model:Pixel_8\n' },
    'adb -s emulator-5554 exec-out screencap -p': { stdout: png },
    'adb -s emulator-5554 shell wm size': { stdout: 'Physical size: 1080x2400\n' },
    'adb -s emulator-5554 shell input tap 120 340': { stdout: '' },
    'adb -s emulator-5554 exec-out uiautomator dump /dev/tty': { stdout: xml },
  });

  const { inst, base, cookie } = await startTestServer({
    mobile: {
      runner,
      tools: { adb: '/fake/adb', xcrun: null, flutter: null },
    },
  });

  try {
    // 1. Bearer token MUST NOT access /api/mobile/screen (cookie-only boundary)
    const bearerScreen = await fetch(`${base}/api/mobile/screen?device=emulator-5554`, {
      headers: { Authorization: `Bearer ${inst.token}` },
    });
    assert.equal(bearerScreen.status, 401);

    // 2. Session cookie gets PNG + ETag, then 304 on If-None-Match
    const s1 = await fetch(`${base}/api/mobile/screen?device=emulator-5554`, { headers: { Cookie: cookie } });
    assert.equal(s1.status, 200);
    assert.equal(s1.headers.get('content-type'), 'image/png');
    const etag = s1.headers.get('etag');
    assert.ok(etag);
    const bytes = Buffer.from(await s1.arrayBuffer());
    assert.equal(bytes.length, png.length);

    const s2 = await fetch(`${base}/api/mobile/screen?device=emulator-5554`, {
      headers: { Cookie: cookie, 'If-None-Match': etag },
    });
    assert.equal(s2.status, 304);

    // 3. /api/mobile/input requires session cookie & same Origin
    const noCookieInput = await fetch(`${base}/api/mobile/input`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${inst.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'emulator-5554', type: 'tap', x: 120, y: 340 }),
    });
    assert.equal(noCookieInput.status, 401);

    const crossOriginInput = await fetch(`${base}/api/mobile/input`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'http://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'emulator-5554', type: 'tap', x: 120, y: 340 }),
    });
    assert.equal(crossOriginInput.status, 403);

    const okInput = await fetch(`${base}/api/mobile/input`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'emulator-5554', type: 'tap', x: 120, y: 340 }),
    });
    assert.equal(okInput.status, 200);
    assert.ok(runner.calls.some((c) => c.args.join(' ') === '-s emulator-5554 shell input tap 120 340'));

    // 4. UI tree returns OBSERVED nodes with STATIC source match
    const treeRes = await fetch(`${base}/api/mobile/ui-tree?device=emulator-5554`, { headers: { Cookie: cookie } });
    assert.equal(treeRes.status, 200);
    const tree = await treeRes.json();
    assert.equal(tree.basis, 'OBSERVED');
    assert.equal(tree.nodes[0].match.confidence, 'id');
    assert.equal(tree.nodes[0].match.file, 'app/src/main/res/layout/activity_main.xml');

    // 5. ingestToken works ONLY on POST /api/ingest (rejected on GET /api/graph)
    const graphWithIngest = await fetch(`${base}/api/graph`, {
      headers: { Authorization: `Bearer ${inst.ingestToken}` },
    });
    assert.equal(graphWithIngest.status, 401);

    const ingestOk = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${inst.ingestToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'mobile-network', method: 'POST', url: '/api/orders', status: 201, durationMs: 42 }),
    });
    assert.equal(ingestOk.status, 200);

    const ingestLogOk = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${inst.ingestToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'mobile-log', level: 'info', tag: 'OrderVM', message: 'Created order #1' }),
    });
    assert.equal(ingestLogOk.status, 200);

    const logsRes = await fetch(`${base}/api/mobile/logs`, { headers: { Cookie: cookie } });
    const logsData = await logsRes.json();
    assert.ok(logsData.items.some((x) => x.message.includes('Created order #1')));
  } finally {
    await inst.close();
  }
});
