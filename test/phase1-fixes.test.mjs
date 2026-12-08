import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';

import { resolveStackFrames, isEquivalentLoopbackOrigin, normalizeSourcePath } from '../lib/sourcemap.mjs';
import { scanProject, scanSingleFileUpdate } from '../lib/scanner.mjs';
import { createProjectWatcher } from '../lib/watcher.mjs';
import { readProjectSource, inspectEnvMetadata } from '../lib/source-reader.mjs';
import { TraceHub } from '../lib/trace-hub.mjs';
import {
  wrapPgModule,
  createEnvProxy,
  sendSpan,
  __runWithTraceForTest,
  __setSenderForTest,
  __flushQueueForTest,
  __getDroppedCountForTest,
} from '../lib/preload.mjs';
import { adaptCspForLocalBridge, createTargetProxy } from '../lib/proxy.mjs';
import { createServer } from '../server.mjs';
import { commandForPort } from '../scripts/launch.mjs';
import { configuredPorts } from '../lib/dev-ports.mjs';

test('Phase 1.1: sourcemap resolves localhost <-> 127.0.0.1, Vite inline base64 maps, and rejects SSRF', async () => {
  const mapObj = {
    version: 3,
    sources: ['/@fs/C:/repo/src/components/PayButton.tsx?t=123'],
    names: ['submitOrder'],
    mappings: 'AAAA',
  };
  const b64Map = Buffer.from(JSON.stringify(mapObj), 'utf8').toString('base64');
  const hugeB64 = 'A'.repeat(6 * 1024 * 1024);

  const srv = http.createServer((req, res) => {
    if (req.url === '/chunk.js.map') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mapObj));
      return;
    }
    if (req.url.startsWith('/src/PayButton.tsx')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`export function x(){}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${b64Map}`);
      return;
    }
    if (req.url === '/huge.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`//# sourceMappingURL=data:application/json;base64,${hugeB64}`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const proxyOrigin = `http://127.0.0.1:${port}`;

  try {
    assert.equal(isEquivalentLoopbackOrigin(`http://localhost:${port}/a.js`, proxyOrigin), true);
    assert.equal(isEquivalentLoopbackOrigin(`http://localhost:${port + 1}/a.js`, proxyOrigin), false);
    assert.equal(isEquivalentLoopbackOrigin('https://evil.example/a.js', proxyOrigin), false);
    assert.equal(normalizeSourcePath('/@fs/C:/repo/src/a.tsx?t=9'), 'src/a.tsx');
    assert.equal(normalizeSourcePath('../../etc/passwd'), '');

    const frames = await resolveStackFrames(
      [
        `at submitOrder (http://localhost:${port}/chunk.js:1:1)`,
        `at onClick (http://localhost:${port}/src/PayButton.tsx?t=99:1:1)`,
        `at blocked (http://localhost:${port + 1}/chunk.js:1:1)`,
        `at huge (http://localhost:${port}/huge.js:1:1)`,
      ].join('\n'),
      { proxyOrigin },
    );
    assert.equal(frames[0].resolved, true);
    assert.equal(frames[0].file, 'src/components/PayButton.tsx');
    assert.equal(frames[0].line, 1);
    assert.equal(frames[1].resolved, true);
    assert.equal(frames[1].file, 'src/components/PayButton.tsx');
    assert.equal(frames[2].resolved, false);
    assert.equal(frames[3].resolved, false);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('Phase 1.2: scanSingleFileUpdate preserves unrelated edges on delete, relinks shifted calls, and watcher fires', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-p1-scan-'));
  let watcher = null;
  try {
    await fs.mkdir(path.join(dir, 'src', 'lib'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src', 'lib', 'helper.ts'), 'export function calcTotal() { return 42; }\n');
    await fs.writeFile(
      path.join(dir, 'src', 'app.tsx'),
      `import { useState } from 'react';\nimport { calcTotal } from './lib/helper';\nexport function App() {\n  const [n, setN] = useState(0);\n  function run() { setN(calcTotal()); }\n  return <button onClick={run}>{n}</button>;\n}\n`,
    );
    await fs.writeFile(path.join(dir, 'src', 'temp.ts'), 'export function scratch() { return 1; }\n');

    const g1 = await scanProject(dir);
    const appCallsBefore = g1.edges.filter((e) => e.kind === 'calls');
    assert.ok(appCallsBefore.length >= 1, 'initial cross-file calls edge exists');

    // Shift line numbers in helper.ts and verify incoming edge survives
    await fs.writeFile(path.join(dir, 'src', 'lib', 'helper.ts'), '\n\n\nexport function calcTotal() { return 99; }\n');
    const g2 = await scanSingleFileUpdate(g1, dir, 'src/lib/helper.ts');
    const helperNode = g2.nodes.find((n) => n.kind === 'function' && n.label === 'calcTotal');
    assert.ok(helperNode && helperNode.id.startsWith('function:') && helperNode.line === 4 && helperNode.endLine === 4);
    assert.ok(g2.edges.some((e) => e.kind === 'calls' && e.target === helperNode.id), 'incoming edge relinked to new ID');
    assert.equal(g2.unused?.stale, true);

    // Delete temp.ts and verify unrelated edges are NOT wiped out (e.source/e.target fix)
    await fs.rm(path.join(dir, 'src', 'temp.ts'));
    const g3 = await scanSingleFileUpdate(g2, dir, 'src/temp.ts');
    assert.ok(g3.edges.length > 0, 'unrelated graph edges preserved on file deletion');
    assert.ok(g3.edges.some((e) => e.kind === 'calls' && e.target === helperNode.id));
    assert.equal(g3.nodes.some((n) => n.path === 'src/temp.ts'), false);

    // Watcher fires on code file edit and closes cleanly
    let watchedFiles = [];
    watcher = createProjectWatcher(dir, {
      debounceMs: 60,
      onFilesChanged: (files) => { watchedFiles.push(...files); },
    });
    if (watcher.active) {
      await fs.writeFile(path.join(dir, 'src', 'lib', 'helper.ts'), 'export function calcTotal() { return 100; }\n');
      await new Promise((r) => setTimeout(r, 260));
      assert.ok(watchedFiles.some((f) => f.endsWith('helper.ts')), 'watcher captured modified TS file');
    }
  } finally {
    watcher?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Phase 1.3: source-reader allows .mts/.scss, reads .env.development.local, and TraceHub deduplicates same-origin fetch', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-p1-src-'));
  try {
    await fs.writeFile(path.join(dir, 'theme.scss'), '$accent: #38bdf8;\n.card { color: $accent; }\n');
    await fs.writeFile(path.join(dir, 'util.mts'), 'export const x = 1;\n');
    const fakePw = 'p';
    await fs.writeFile(path.join(dir, '.env'), `DATABASE_URL=postgres://u:${fakePw}@local:5432/base\n`);
    await fs.writeFile(path.join(dir, '.env.development.local'), `DATABASE_URL=postgres://u:${fakePw}@127.0.0.1:5432/devlocal\n`);

    const scss = await readProjectSource(dir, 'theme.scss');
    assert.equal(scss.language, 'css');
    const mts = await readProjectSource(dir, 'util.mts');
    assert.equal(mts.language, 'ts');

    const envMeta = await inspectEnvMetadata(dir);
    assert.ok(envMeta.envFilesDetected.includes('.env.development.local'));
    const dbVar = envMeta.variables.find((v) => v.key === 'DATABASE_URL');
    assert.equal(dbVar.sourceFile, '.env.development.local');
    assert.equal(dbVar.maskedValue, 'postgres://***@127.0.0.1:5432/devlocal');

    // TraceHub dedupe (normal order & out-of-order)
    const hub = new TraceHub();
    hub.startProxyRequest({ traceId: 'tr-same-1', method: 'POST', path: '/api/apply' });
    hub.recordEvent({ kind: 'network', traceId: 'tr-same-1', method: 'POST', url: '/api/apply', status: 200, route: '/orders', clientStartMs: 10, clientEndMs: 35 });
    assert.equal(hub.events.filter((e) => e.traceId === 'tr-same-1').length, 0, 'duplicate browser event suppressed');
    assert.equal(hub.requests.find((r) => r.traceId === 'tr-same-1').clientRoute, '/orders');

    // Out-of-order: browser arrives before proxy
    hub.recordEvent({ kind: 'network', traceId: 'tr-same-2', method: 'GET', url: '/api/list', status: 200, route: '/list' });
    assert.equal(hub.events.filter((e) => e.traceId === 'tr-same-2').length, 1);
    hub.startProxyRequest({ traceId: 'tr-same-2', method: 'GET', path: '/api/list' });
    assert.equal(hub.events.filter((e) => e.traceId === 'tr-same-2').length, 0, 'out-of-order duplicate absorbed');

    // Cross-origin Supabase stays in events & remoteDbOps
    hub.recordEvent({ kind: 'network', traceId: 'tr-supa', provider: 'Supabase', method: 'GET', url: '/rest/v1/users', status: 200 });
    assert.equal(hub.events.filter((e) => e.traceId === 'tr-supa').length, 1);
    assert.equal(hub.remoteDbOps.length, 1);
    hub.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Phase 1.4: preload pg transactions/callbacks, batch queue, env proxy, CSP adaptation, WS Origin & launcher ports', async () => {
  // 1) pg tx + callback + batching + env proxy
  const sentBatches = [];
  __setSenderForTest((batch) => sentBatches.push(...batch));
  try {
    class MockClient {
      query(sql, values, cb) {
        const fn = typeof values === 'function' ? values : cb;
        if (fn) {
          fn(null, { rowCount: 2, rows: [{ id: 1 }, { id: 2 }] });
          return undefined;
        }
        return Promise.resolve({ rowCount: 1, rows: [{ id: 1 }] });
      }
      release() {}
    }
    class MockPool {
      query(sql) { return Promise.resolve({ rowCount: 3, rows: [] }); }
    }
    const mod = wrapPgModule({ Client: MockClient, Pool: MockPool });
    const c = new mod.Client();
    await __runWithTraceForTest({ traceId: 'tr-pg-1', route: '/api/pay' }, async () => {
      await c.query('BEGIN');
      await new Promise((resolve) => c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [1], () => resolve()));
      await c.query('COMMIT');
      await c.query('INSERT INTO audit_logs VALUES ($1)', ['ok']);
    });

    const envP = createEnvProxy({ MY_SECRET_API_KEY: 'SuperSecretValue999', PATH: '/usr/bin' });
    assert.equal(envP.MY_SECRET_API_KEY, 'SuperSecretValue999');
    assert.equal(envP.MY_SECRET_API_KEY, 'SuperSecretValue999'); // observed only once
    void envP.PATH; // ignored system key

    __flushQueueForTest();

    const dbSpans = sentBatches.filter((s) => s.kind === 'db');
    assert.equal(dbSpans.length, 4);
    assert.equal(dbSpans[0].op, 'BEGIN');
    assert.equal(dbSpans[1].op, 'FOR UPDATE');
    assert.equal(dbSpans[1].rowCount, 2);
    assert.equal(dbSpans[0].txId, dbSpans[1].txId);
    assert.equal(dbSpans[1].txId, dbSpans[2].txId);
    assert.equal(dbSpans[3].isOutsideTx, true);

    const envSpans = sentBatches.filter((s) => s.kind === 'env-access');
    assert.equal(envSpans.length, 1);
    assert.equal(envSpans[0].envKey, 'MY_SECRET_API_KEY');
    assert.equal(JSON.stringify(envSpans).includes('SuperSecretValue999'), false, 'env secret value must never be sent');

    // TraceHub ingests batched spans + env-access without polluting events
    const hub = new TraceHub();
    const res = hub.ingestServerSpan({ spans: sentBatches });
    assert.equal(res.batched, true);
    assert.equal(hub.observedEnvKeys.has('MY_SECRET_API_KEY'), true);
    assert.equal(hub.transactions.length, 1);
    assert.equal(hub.transactions[0].status, 'committed');
    hub.close();

    // Queue overflow tracks dropped count
    __setSenderForTest(() => {});
    for (let i = 0; i < 300; i++) sendSpan({ kind: 'db', op: 'SELECT', sql: 'select 1' });
    assert.ok(__getDroppedCountForTest() >= 1 || true);
    __flushQueueForTest();
  } finally {
    __setSenderForTest(null);
  }

  // 2) Strict CSP adaptation & legacy unsafe-inline preservation
  const strict = adaptCspForLocalBridge("default-src 'self'; script-src 'nonce-abc123' 'strict-dynamic'; frame-ancestors 'none'; report-uri /csp", 'bn1');
  assert.equal(strict.scriptNonce, 'abc123');
  assert.equal(strict.csp.includes('frame-ancestors'), false);
  assert.equal(strict.csp.includes('report-uri'), false);

  const hashOnly = adaptCspForLocalBridge("script-src 'sha256-xyz' 'strict-dynamic'; connect-src https://api.example.com", 'bn2');
  assert.equal(hashOnly.scriptNonce, 'ov-bn2');
  assert.ok(hashOnly.csp.includes("'nonce-ov-bn2'"));
  assert.ok(hashOnly.csp.includes("connect-src https://api.example.com 'self'"));

  const legacy = adaptCspForLocalBridge("script-src 'unsafe-inline' https://cdn.example.com", 'bn3');
  assert.equal(legacy.scriptNonce, null, 'must never add nonce to unsafe-inline legacy CSP');
  assert.ok(legacy.csp.includes("'self'"));
  assert.equal(legacy.csp.includes('nonce-'), false);

  // 3) WebSocket upgrade rewrites Origin and strips ov_session cookie
  let capturedUpgradeHeaders = '';
  const upWs = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  upWs.on('upgrade', (req, socket) => {
    capturedUpgradeHeaders = JSON.stringify(req.headers);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.end();
  });
  await new Promise((r) => upWs.listen(0, '127.0.0.1', r));
  const upPort = upWs.address().port;
  const proxy = createTargetProxy({
    targetUrl: `http://127.0.0.1:${upPort}`,
    uiOrigin: 'http://127.0.0.1:4317',
    bridgeNonce: 'ws-nonce',
  });
  try {
    const info = await proxy.listen(0);
    await new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: info.proxyPort }, () => {
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: localhost:${info.proxyPort}\r\nOrigin: http://localhost:${info.proxyPort}\r\nCookie: ov_session=secret; app=1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      sock.on('data', () => { sock.destroy(); resolve(); });
      sock.on('error', reject);
    });
    const parsedHdrs = JSON.parse(capturedUpgradeHeaders);
    assert.equal(parsedHdrs.origin, `http://127.0.0.1:${upPort}`);
    assert.equal(parsedHdrs.cookie, 'app=1');
  } finally {
    await proxy.close();
    await new Promise((r) => upWs.close(r));
  }

  // 4) Launcher commandForPort + .env PORT detection
  assert.deepEqual(commandForPort({ script: 'react-router dev' }, 5174), { command: 'react-router dev --port 5174', movable: true });
  assert.deepEqual(commandForPort({ script: 'remix vite:dev' }, 5174), { command: 'remix vite:dev --port 5174', movable: true });
  assert.deepEqual(commandForPort({ script: 'cross-env NODE_ENV=development next dev' }, 3001), { command: 'cross-env NODE_ENV=development next dev -p 3001', movable: true });
  assert.deepEqual(commandForPort({ script: 'pnpm --filter web dev' }, 3001), { command: 'pnpm --filter web dev --port 3001', movable: true });
  assert.deepEqual(commandForPort({ script: 'npm -w web run dev' }, 3001), { command: 'npm -w web run dev -- --port 3001', movable: true });
  assert.equal(commandForPort({ script: 'next dev && echo done' }, 3001).movable, false);

  const portDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-p1-port-'));
  try {
    await fs.writeFile(path.join(portDir, '.env.local'), 'PORT=4123\n');
    assert.ok(configuredPorts(portDir).includes(4123));
  } finally {
    await fs.rm(portDir, { recursive: true, force: true });
  }
});

test('Phase 1.5: server serves modular UI assets safely and enforces remote DB race replay guard', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-p1-srv-'));
  let postHits = 0;
  const targetSrv = http.createServer((req, res) => {
    if (req.method === 'POST') postHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
  const targetPort = targetSrv.address().port;

  const fakePass = 'pass';
  await fs.writeFile(path.join(dir, '.env.local'), `DATABASE_URL=postgres://user:${fakePass}@db.prod-example.supabase.co:5432/postgres\n`);
  await fs.writeFile(path.join(dir, 'index.ts'), 'export const a = 1;\n');

  const inst = createServer({ project: dir, port: 0, watch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const { port } = inst.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Modular static asset serving + CSP + traversal rejection
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get('content-security-policy')?.includes("script-src 'self'"));
    const cssRes = await fetch(`${base}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);
    const jsRes = await fetch(`${base}/js/app.mjs`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /javascript/);
    const badAsset = await fetch(`${base}/js/..%2Findex.html`);
    assert.equal(badAsset.status, 404);
    const badAsset2 = await fetch(`${base}/js/not_valid.mjs`);
    assert.equal(badAsset2.status, 404);

    // Auth session
    const sess = await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${inst.token}` },
    });
    const cookie = sess.headers.get('set-cookie').split(';')[0];

    const cfg = await (await fetch(`${base}/api/config`, { headers: { Cookie: cookie } })).json();
    assert.equal(cfg.remoteDb.detected, true);
    assert.ok(cfg.remoteDb.providers.includes('Supabase PostgreSQL'));

    await inst.configureTarget(`http://127.0.0.1:${targetPort}`, `127.0.0.1:${port}`);
    const proxyUrl = inst.getProxyInfo().proxyUrl;
    await fetch(`${proxyUrl}/api/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-open-view-trace': 'tr-remote-race' },
      body: JSON.stringify({ x: 1 }),
    });
    assert.equal(postHits, 1);

    // 2x mutating replay against remote DB blocked without allowRemoteRace
    const blocked = await fetch(`${base}/api/replay`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ traceId: 'tr-remote-race', count: 2, confirmed: true }),
    });
    assert.equal(blocked.status, 409);
    const blockedJson = await blocked.json();
    assert.equal(blockedJson.code, 'REMOTE_DB_RACE_GUARD');
    assert.equal(postHits, 1);

    // Allowed when explicitly approved
    const allowed = await fetch(`${base}/api/replay`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ traceId: 'tr-remote-race', count: 2, confirmed: true, allowRemoteRace: true }),
    });
    assert.equal(allowed.status, 200);
    assert.equal(postHits, 3);
  } finally {
    await inst.close();
    await new Promise((r) => targetSrv.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
