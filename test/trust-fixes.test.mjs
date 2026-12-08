import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import http from 'node:http';
import { scanProject } from '../lib/scanner.mjs';
import { inspectEnvMetadata } from '../lib/source-reader.mjs';
import { TraceHub, isLikelyReadOnlyPost } from '../lib/trace-hub.mjs';
import { buildBridgeScript, createTargetProxy } from '../lib/proxy.mjs';

test('scanProject skips build/deploy artifacts and prioritizes src over functions/scripts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-scan-prio-'));
  try {
    await fs.mkdir(path.join(dir, 'src', 'app', 'dashboard'), { recursive: true });
    await fs.mkdir(path.join(dir, 'functions', 'src'), { recursive: true });
    await fs.mkdir(path.join(dir, 'functions', 'lib'), { recursive: true });
    await fs.mkdir(path.join(dir, '_migration-evidence'), { recursive: true });
    await fs.mkdir(path.join(dir, 'out'), { recursive: true });
    await fs.mkdir(path.join(dir, '_deploy'), { recursive: true });
    await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });

    await fs.writeFile(
      path.join(dir, 'src', 'app', 'dashboard', 'page.tsx'),
      `import { getFirestore } from 'firebase/firestore';
import { getAuth } from 'firebase/auth';
export default function DashboardPage() { return <main><h1>대시보드</h1></main>; }`
    );
    await fs.writeFile(path.join(dir, 'functions', 'src', 'index.ts'), `export const ok = 1;`);
    await fs.writeFile(path.join(dir, 'functions', 'lib', 'index.js'), `exports.staleCompiled = 1;`);
    await fs.writeFile(path.join(dir, '_migration-evidence', 'legacy.js'), `console.log('ignore me');`);
    await fs.writeFile(path.join(dir, 'out', 'index.js'), `console.log('ignore out');`);
    await fs.writeFile(path.join(dir, '_deploy', 'bundle.js'), `console.log('ignore deploy');`);
    await fs.writeFile(path.join(dir, 'scripts', 'seed-1.ts'), `export const a = 1;`);
    await fs.writeFile(path.join(dir, 'scripts', 'seed-2.ts'), `export const b = 2;`);

    const graph = await scanProject(dir, { maxFiles: 2 });
    const fileIds = graph.nodes.filter((n) => n.kind === 'file').map((n) => n.path);
    const resources = graph.nodes.filter((n) => n.kind === 'resource').map((n) => n.label);

    assert.equal(graph.coverage.truncated, true);
    assert.ok(fileIds.includes('src/app/dashboard/page.tsx'), 'src/ must be scanned before scripts/functions');
    assert.ok(!fileIds.some((p) => p.includes('_migration-evidence') || p.startsWith('out/') || p.startsWith('_deploy/') || p.includes('functions/lib')));
    assert.ok(resources.includes('Firestore'));
    assert.ok(resources.includes('Firebase'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('inspectEnvMetadata distinguishes Session vs Transaction Pooler and adds Firebase card', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-env-pool-'));
  try {
    const fakePw = ['demo', 'pass', 'word'].join('-');
    const fakeKey = ['demo', 'api', 'key', 'value'].join('_');
    await fs.writeFile(
      path.join(dir, '.env.local'),
      [
        `SUPABASE_DB_URL=postgres://user:${fakePw}@aws-0-ap-northeast-2.pooler.supabase.com:5432/postgres`,
        `TX_DB_URL=postgres://user:${fakePw}@aws-0-ap-northeast-2.pooler.supabase.com:6543/postgres?pgbouncer=true`,
        `DIRECT_DB_URL=postgres://user:${fakePw}@db.example.supabase.co:5432/postgres`,
        'NEXT_PUBLIC_FIREBASE_PROJECT_ID=demo-proj-id',
        `NEXT_PUBLIC_FIREBASE_API_KEY=${fakeKey}`,
      ].join('\n')
    );

    const meta = await inspectEnvMetadata(dir);
    const byId = new Map(meta.dbConnections.map((c) => [c.id, c]));

    assert.equal(byId.get('env-db:SUPABASE_DB_URL')?.poolerMode, 'Session Pooler');
    assert.equal(byId.get('env-db:TX_DB_URL')?.poolerMode, 'Transaction Pooler');
    assert.equal(byId.get('env-db:DIRECT_DB_URL')?.poolerMode, 'Direct');

    const fbCards = meta.dbConnections.filter((c) => c.id === 'env-db:firebase');
    assert.equal(fbCards.length, 1);
    assert.equal(fbCards[0].provider, 'Firebase / Firestore');
    assert.equal(fbCards[0].status, 'configured-remote');

    const serialized = JSON.stringify(meta);
    assert.ok(!serialized.includes(fakePw));
    assert.ok(!serialized.includes(fakeKey));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('TraceHub filters read-only POSTs, revokes 404 races, tracks remote DB ops & runtime issues', () => {
  assert.equal(isLikelyReadOnlyPost('/mcp/ads-snapshot-reader/page'), true);
  assert.equal(isLikelyReadOnlyPost('/mcp/finance/me'), true);
  assert.equal(isLikelyReadOnlyPost('/v1/accounts:lookup'), true);
  assert.equal(isLikelyReadOnlyPost('/mcp/customers/update-memo'), false);

  const hub = new TraceHub();
  const eventsSeen = [];
  hub.subscribers.add({ write: (chunk) => eventsSeen.push(chunk) });

  // Read-only POST overlap must not create false-positive raceAlert
  const r1 = hub.startProxyRequest({ traceId: 'ro-1', method: 'POST', path: '/mcp/ads-snapshot-reader/page' });
  const r2 = hub.startProxyRequest({ traceId: 'ro-2', method: 'POST', path: '/mcp/ads-snapshot-reader/page' });
  assert.equal(r1.raceAlert, null);
  assert.equal(r2.raceAlert, null);

  // Mutating POST that 404s must revoke its tentative raceAlert
  hub.startProxyRequest({ traceId: 'mut-1', method: 'POST', path: '/api/missing-endpoint' });
  const mut2 = hub.startProxyRequest({ traceId: 'mut-2', method: 'POST', path: '/api/missing-endpoint' });
  assert.ok(mut2.raceAlert);
  assert.equal(hub.raceAlerts.length, 1);
  hub.finishProxyRequest('mut-1', { status: 404 });
  assert.equal(hub.raceAlerts.length, 0);
  assert.ok(eventsSeen.some((s) => s.includes('"race-revoked"')));

  // Read-only POST RPCs with route='/' must still inspect url and not emit false remote races
  hub.recordEvent({
    kind: 'network',
    method: 'POST',
    url: '/mcp/order-reader/summary',
    host: 'app.web.app',
    provider: 'Firebase',
    tableHint: 'order-reader',
    status: 200,
    durationMs: 250,
    route: '/',
  });
  hub.recordEvent({
    kind: 'network',
    method: 'POST',
    url: '/mcp/order-reader/summary',
    host: 'app.web.app',
    provider: 'Firebase',
    tableHint: 'order-reader',
    status: 200,
    durationMs: 210,
    route: '/',
  });
  const readOps = hub.remoteDbOps.filter((op) => op.url === '/mcp/order-reader/summary');
  assert.equal(readOps.length, 2);
  assert.equal(readOps.every((op) => op.mutating === false), true);
  assert.equal(hub.raceAlerts.length, 0);

  // Overlapping Remote DB ops (same host+url+queryHash) trigger alert; sequential / distinct filter do not
  hub.recordEvent({
    kind: 'network',
    method: 'PATCH',
    url: '/rest/v1/customers',
    host: 'abc.supabase.co',
    provider: 'Supabase',
    tableHint: 'customers',
    queryHash: 'id_1',
    clientStartMs: 100,
    clientEndMs: 180,
    status: 200,
    durationMs: 80,
    route: '/customers',
  });
  hub.recordEvent({
    kind: 'network',
    method: 'PATCH',
    url: '/rest/v1/customers',
    host: 'abc.supabase.co',
    provider: 'Supabase',
    tableHint: 'customers',
    queryHash: 'id_1',
    clientStartMs: 120,
    clientEndMs: 185,
    status: 200,
    durationMs: 65,
    route: '/customers',
  });
  // Sequential non-overlapping on same row must NOT alert
  hub.recordEvent({
    kind: 'network',
    method: 'PATCH',
    url: '/rest/v1/customers',
    host: 'abc.supabase.co',
    provider: 'Supabase',
    tableHint: 'customers',
    queryHash: 'id_1',
    clientStartMs: 200,
    clientEndMs: 250,
    status: 200,
    durationMs: 50,
    route: '/customers',
  });
  // Overlapping on DIFFERENT queryHash row must NOT alert
  hub.recordEvent({
    kind: 'network',
    method: 'PATCH',
    url: '/rest/v1/customers',
    host: 'abc.supabase.co',
    provider: 'Supabase',
    tableHint: 'customers',
    queryHash: 'id_2',
    clientStartMs: 110,
    clientEndMs: 170,
    status: 200,
    durationMs: 60,
    route: '/customers',
  });

  const snap = hub.getSnapshot();
  assert.equal(snap.remoteDbOps.length, 6);
  assert.equal(snap.raceAlerts.length, 1);
  assert.equal(snap.raceAlerts[0].source, 'browser-remote');

  // Next.js runtime issue deduplication + HTTP 5xx promotion
  hub.recordEvent({
    kind: 'runtime-issue',
    source: 'nextjs-overlay',
    severity: 'error',
    fingerprint: 'nextjs-overlay:/',
    title: 'Next.js Dev Overlay: 1 Issue',
    issueCount: 1,
    url: '/',
  });
  hub.recordEvent({
    kind: 'network',
    method: 'GET',
    url: '/api/fail',
    host: '127.0.0.1:3000',
    status: 500,
    durationMs: 12,
  });

  const snap2 = hub.getSnapshot();
  assert.equal(snap2.runtimeIssues.length, 2);
});

test('bridge script compiles cleanly and standalone /__open_view__/events enforces nonce', async () => {
  new vm.Script(buildBridgeScript(), { filename: 'bridge.js' });

  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body><h1>Hi</h1></body></html>');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = upstream.address().port;

  const hub = new TraceHub();
  const proxy = createTargetProxy({
    targetUrl: `http://127.0.0.1:${upPort}`,
    uiOrigin: 'http://127.0.0.1:4317',
    bridgeNonce: 'nonce-123',
    traceHub: hub,
  });

  try {
    const info = await proxy.listen(0);
    const badRes = await fetch(`${info.proxyUrl}/__open_view__/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-open-view-nonce': 'wrong' },
      body: JSON.stringify({ type: 'network', payload: { method: 'GET', url: '/ok', status: 200 } }),
    });
    assert.equal(badRes.status, 403);

    const okRes = await fetch(`${info.proxyUrl}/__open_view__/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-open-view-nonce': 'nonce-123' },
      body: JSON.stringify({
        type: 'runtime-issue',
        payload: { source: 'nextjs-overlay', title: 'Next.js Dev Overlay: 1 Issue', issueCount: 1, url: '/' },
      }),
    });
    assert.equal(okRes.status, 204);
    assert.equal(hub.getSnapshot().runtimeIssues.length, 1);
  } finally {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('public/index.html modular UI compiles cleanly without external CDNs and keeps design & trust elements', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  const bridge = await fs.readFile(path.resolve('public/bridge.js'), 'utf8');
  new vm.Script(bridge, { filename: 'public/bridge.js' });

  // Only local /js/app.mjs script and local /styles.css stylesheet; zero external CDN references
  assert.equal(/<(?:script|link)[^>]+(?:src|href)=["'](?:https?:)?\/\//i.test(html), false);
  assert.equal(/@import\s+url\(["']?(?:https?:)?\/\//i.test(css), false);
  assert.ok(html.includes('<script type="module" src="/js/app.mjs"></script>'));
  assert.ok(html.includes('<link rel="stylesheet" href="/styles.css" />'));
  assert.equal(/\bDEMO\b/i.test(html), false);
  assert.ok(html.includes('id="runtime-issue-banner"'));
  assert.ok(html.includes('id="coverage-trunc-warn"'));
  assert.ok(html.includes('id="remote-db-badge"'));
  assert.ok(html.includes('id="db-remote-list"'));
});
