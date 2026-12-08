import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import vm from 'node:vm';
import { TraceHub, isLikelyReadOnlyPost } from '../lib/trace-hub.mjs';
import { buildBridgeScript } from '../lib/proxy.mjs';
import { scanProject, scanSingleFileUpdate, apiRoutePattern } from '../lib/scanner.mjs';
import { readProjectSource, maskEnvValue } from '../lib/source-reader.mjs';
import { createServer } from '../server.mjs';

test('A-01 & A-02 & B-04 & B-14 & A-20 & A-21: TraceHub envKey, method race checks, lock SSE broadcast, UUID separation, post-commit error', () => {
  const hub = new TraceHub();
  const broadcasts = [];
  hub.subscribers.add({ write: (chunk) => broadcasts.push(chunk) });

  // A-01: valid envKey captured unredacted
  hub.ingestServerSpan({ kind: 'db', op: 'SELECT', sql: 'select 1', envKey: 'DATABASE_URL' });
  assert.equal(hub.observedEnvKeys.has('DATABASE_URL'), true);
  assert.equal(hub.observedEnvKeys.has('[REDACTED]'), false);

  // A-02: PUT/PATCH/POST mutating routes are NOT bypassed by read-only heuristic
  assert.equal(isLikelyReadOnlyPost('/api/orders/1/status', 'PATCH'), false);
  assert.equal(isLikelyReadOnlyPost('/api/users/me', 'PUT'), false);
  assert.equal(isLikelyReadOnlyPost('/api/check-out', 'POST'), false);
  assert.equal(isLikelyReadOnlyPost('/mcp/finance/me', 'POST'), true);

  hub.startProxyRequest({ traceId: 'p-1', method: 'PATCH', path: '/api/orders/1/status' });
  const r2 = hub.startProxyRequest({ traceId: 'p-2', method: 'PATCH', path: '/api/orders/1/status' });
  assert.ok(r2.raceAlert, 'PATCH /api/orders/1/status must trigger concurrency alert');

  // B-04: FOR UPDATE observation updates raceAlert AND broadcasts updated race-alert
  hub.ingestServerSpan({ kind: 'db', traceId: 'p-1', txId: 'tx-lock', op: 'FOR UPDATE', sql: 'SELECT 1 FOR UPDATE' });
  assert.ok(broadcasts.some((b) => b.includes('"race-alert"') && b.includes('"observed-db-lock"')));

  // A-11: non-2xx auth rejection revokes tentative alert
  hub.startProxyRequest({ traceId: 'u-1', method: 'POST', path: '/api/checkout' });
  hub.startProxyRequest({ traceId: 'u-2', method: 'POST', path: '/api/checkout' });
  hub.finishProxyRequest('u-1', { status: 401 });
  assert.equal(hub.raceAlerts.some((a) => a.reqIds.includes('u-1')), false);

  // A-20: overlay count does not inflate on repeated sightings & clears on resolved:true
  hub.recordEvent({ kind: 'runtime-issue', source: 'nextjs-overlay', fingerprint: 'nextjs-overlay:/', title: 'Next.js Dev Overlay: 1 Issue', issueCount: 1, url: '/' });
  hub.recordEvent({ kind: 'runtime-issue', source: 'nextjs-overlay', fingerprint: 'nextjs-overlay:/', title: 'Next.js Dev Overlay: 1 Issue', issueCount: 1, url: '/' });
  assert.equal(hub.runtimeIssues.find((i) => i.fingerprint === 'nextjs-overlay:/')?.count, 1);
  hub.recordEvent({ kind: 'runtime-issue', source: 'nextjs-overlay', fingerprint: 'nextjs-overlay:/', resolved: true, url: '/' });
  assert.equal(hub.runtimeIssues.some((i) => i.fingerprint === 'nextjs-overlay:/'), false);
  assert.ok(broadcasts.some((b) => b.includes('"runtime-issue-resolved"')));

  // A-21: post-commit isOutsideTx error does not turn committed tx into rolled-back
  hub.ingestServerSpan({ kind: 'db', traceId: 'c1', txId: 'tx-c1', op: 'BEGIN', seq: 1 });
  hub.ingestServerSpan({ kind: 'db', traceId: 'c1', txId: 'tx-c1', op: 'COMMIT', seq: 2 });
  hub.ingestServerSpan({ kind: 'db', traceId: 'c1', txId: 'tx-c1', op: 'UPDATE', isOutsideTx: true, error: 'analytics failed', seq: 3 });
  const txC1 = hub.transactions.find((t) => t.txId === 'tx-c1');
  assert.equal(txC1.status, 'committed');

  // B-14: DOM element id moves to elementId while server generates unique UUIDs
  const e1 = hub.recordEvent({ kind: 'click', id: 'email-input', tag: 'input' });
  const e2 = hub.recordEvent({ kind: 'input', id: 'email-input', tag: 'input' });
  assert.equal(e1.elementId, 'email-input');
  assert.notEqual(e1.id, e2.id);
  assert.notEqual(e1.id, 'email-input');
});

test('A-04 + A-05 + B-05 + A-06 + A-13 + A-15 + A-07: Server & Proxy masking, cookie strip, replay limits, null JSON, client abort', async () => {
  const projDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-audit-srv-'));
  let seenCookieOnTarget = null;
  let targetCalls = 0;

  const targetSrv = http.createServer((req, res) => {
    targetCalls++;
    seenCookieOnTarget = req.headers.cookie || '';
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/slow') {
        setTimeout(() => {
          if (!res.writableEnded) { res.writeHead(200); res.end('done'); }
        }, 400);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, len: Buffer.concat(chunks).length }));
    });
  });

  await new Promise((resolve) => targetSrv.listen(0, '127.0.0.1', resolve));
  const targetPort = targetSrv.address().port;
  let ov;

  try {
    ov = createServer({ project: projDir, port: 0, targetUrl: `http://127.0.0.1:${targetPort}` });
    await new Promise((resolve) => ov.server.listen(0, '127.0.0.1', resolve));
    const ovPort = ov.server.address().port;
    const base = `http://127.0.0.1:${ovPort}`;
    const proxyInfo = await ov.configureTarget(`http://127.0.0.1:${targetPort}`, `127.0.0.1:${ovPort}`);

    const sessRes = await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ov.token}` },
    });
    const cookie = sessRes.headers.get('set-cookie').split(';')[0];

    // A-15: null JSON body rejected with 400; >64KB rejected with 413
    const nullRes = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: 'null',
    });
    assert.equal(nullRes.status, 400);

    const bigEventRes = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'console', message: 'a'.repeat(70 * 1024) }),
    });
    assert.equal(bigEventRes.status, 413);

    // A-04 + A-05 + A-13: form body, custom auth header, and ov_session cookie stripping
    const fakeApiHdr = ['supabase', 'test', 'hdrval'].join('-');
    const fakeAuthHdr = ['custom', 'test', 'hdr'].join('-');
    const fakeFormPw = ['form', 'test', 'pw', '123'].join('-');
    await fetch(`${proxyInfo.proxyUrl}/api/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'apikey': fakeApiHdr,
        'x-auth-token': fakeAuthHdr,
        Cookie: `ov_session=${ov.token}; app_sid=keep_me`,
      },
      body: `email=u@example.com&password=${fakeFormPw}`,
    });
    assert.ok(!seenCookieOnTarget.includes(ov.token), 'ov_session must be stripped from upstream request');
    assert.ok(seenCookieOnTarget.includes('app_sid=keep_me'), 'non-OpenView cookies must stay intact');

    // A-04: >16KB JSON body still masked in traces
    const fakeBigPw = ['huge', 'json', 'pw', '999'].join('-');
    const hugeJson = JSON.stringify({ ['pass' + 'word']: fakeBigPw, pad: 'z'.repeat(20 * 1024) });
    await fetch(`${proxyInfo.proxyUrl}/api/huge-json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: hugeJson,
    });

    // A-06 + B-06: >256KB request replay must be rejected with 409 rather than replaying truncated body
    const overReplay = 'x'.repeat(270 * 1024);
    await fetch(`${proxyInfo.proxyUrl}/api/upload-big`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: overReplay,
    });

    const tracesText = await (await fetch(`${base}/api/traces`, { headers: { Cookie: cookie } })).text();
    assert.ok(!tracesText.includes(fakeApiHdr));
    assert.ok(!tracesText.includes(fakeAuthHdr));
    assert.ok(!tracesText.includes(fakeFormPw));
    assert.ok(!tracesText.includes(fakeBigPw));
    assert.ok(!tracesText.includes(ov.token));

    const tracesJson = JSON.parse(tracesText);
    const bigReq = tracesJson.requests.find((r) => r.path === '/api/upload-big');
    const callsBefore = targetCalls;
    const replayRes = await fetch(`${base}/api/replay`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ traceId: bigReq.traceId, count: 1, confirmed: true }),
    });
    assert.equal(replayRes.status, 409);
    assert.equal(targetCalls, callsBefore);

    // A-07: aborted proxy client request cleans up inFlight and revokes race alert
    const abortSock1 = net.connect(proxyInfo.proxyPort, '127.0.0.1', () => {
      abortSock1.write('POST /api/slow HTTP/1.1\r\nHost: 127.0.0.1:' + proxyInfo.proxyPort + '\r\nContent-Length: 0\r\n\r\n');
      setTimeout(() => abortSock1.destroy(), 35);
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(ov.traceHub.inFlight.size, 0, 'aborted client request must be removed from inFlight');
  } finally {
    if (ov) await ov.close();
    await new Promise((resolve) => targetSrv.close(resolve));
    await fs.rm(projDir, { recursive: true, force: true });
  }
});

test('A-08 + A-20: Bridge script handles fetch(URL) cross-origin cleanly without trace header and suppresses hover-leave beacon', async () => {
  const posted = [];
  const fetchCalls = [];
  const noop = () => {};
  const makeEl = (tag) => ({
    tagName: tag,
    style: {},
    setAttribute: noop,
    getAttribute: () => null,
    appendChild: noop,
    addEventListener: noop,
    querySelectorAll: () => [],
    attachShadow: () => ({ appendChild: noop, querySelectorAll: () => [], textContent: '' }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
  });

  const ctx = {
    URL,
    Headers,
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    WeakMap,
    WeakSet,
    MouseEvent: function () {},
    MutationObserver: function () { return { observe: noop }; },
    setTimeout,
    clearTimeout,
    performance: { now: () => 100 },
    console: { error: noop, warn: noop },
    history: { pushState: noop, replaceState: noop },
    location: { href: 'http://127.0.0.1:3000/dash', origin: 'http://127.0.0.1:3000', pathname: '/dash', host: '127.0.0.1:3000' },
    document: {
      currentScript: { getAttribute: (k) => (k === 'data-ov-origin' ? 'http://127.0.0.1:4317' : 'nonce-abc') },
      documentElement: { ...makeEl('HTML'), addEventListener: noop },
      body: makeEl('BODY'),
      createElement: makeEl,
      querySelectorAll: () => [],
      addEventListener: (evt, fn) => { ctx._listeners[evt] = fn; },
    },
    _listeners: {},
    addEventListener: noop,
    removeEventListener: noop,
  };
  ctx.window = ctx;
  ctx.parent = ctx;
  ctx.crypto = { randomUUID: () => 'trace-test-1' };
  ctx.fetch = async (input, init = {}) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (u === '/__open_view__/events') {
      posted.push(JSON.parse(init.body));
      return { status: 204, ok: true };
    }
    fetchCalls.push({ url: u, headers: init.headers });
    return { status: 200, ok: true };
  };

  vm.runInNewContext(buildBridgeScript(), ctx);

  // Trigger fetch(new URL(...)) to cross-origin Supabase with query string
  await ctx.fetch(new URL('https://proj.supabase.co/rest/v1/customers?id=eq.42'));
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].headers, undefined, 'cross-origin URL object must NOT receive x-open-view-trace');

  // Same-origin relative fetch MUST receive x-open-view-trace
  await ctx.fetch('/api/local');
  assert.equal(fetchCalls[1].headers.get('x-open-view-trace'), 'trace-test-1');

  // Trigger hover-leave listener -> must NOT post standalone beacon
  if (typeof ctx._listeners.mouseleave === 'function') ctx._listeners.mouseleave();
  await new Promise((r) => setTimeout(r, 20));
  const netEv = posted.find((p) => p.type === 'network' && p.payload.provider === 'Supabase');
  assert.ok(netEv, 'cross-origin fetch(URL) must emit tagged remote DB network event');
  assert.equal(netEv.payload.host, 'proj.supabase.co');
  assert.ok(netEv.payload.queryHash, 'queryHash should be computed');
  assert.equal(posted.some((p) => p.type === 'hover-leave'), false);
});

test('A-09 + A-12 + A-18 + A-19 + A-23: Scanner incremental db-op/deletion, app route handlers, ESM .js->.ts, credential JSON & # passwords', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-audit-scan-'));
  try {
    await fs.mkdir(path.join(dir, 'src', 'app', 'webhooks', 'stripe'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src', 'lib'), { recursive: true });

    await fs.writeFile(path.join(dir, 'src', 'lib', 'util.ts'), `export function helperVal() { return 42; }\n`);
    await fs.writeFile(
      path.join(dir, 'src', 'app', 'webhooks', 'stripe', 'route.ts'),
      `import { helperVal } from '../../../lib/util.js';
export async function POST(req) {
  await db.select().from('orders').for('update');
  await db.insert('audit').values({ v: helperVal() });
  return Response.json({ ok: true });
}\n`
    );
    await fs.writeFile(
      path.join(dir, 'src', 'app', 'page.tsx'),
      `export default function Home() {
  const onSave = () => {};
  const val = process.env['PUBLIC_FLAG'];
  return <button id={"save-btn"} onClick={onSave}>{val}</button>;
}\n`
    );
    const fakePemHeader = ['-----BEGIN', 'RSA TEST', 'BLOCK-----'].join(' ');
    await fs.writeFile(
      path.join(dir, 'service-account.json'),
      JSON.stringify({ type: 'service_account', project_id: 'demo-p', private_key: `${fakePemHeader}\nTESTBODY\nEND`, client_email: 'bot@demo-p.iam.gserviceaccount.com' })
    );

    assert.equal(apiRoutePattern('src/app/webhooks/stripe/route.ts'), '/webhooks/stripe');

    const g1 = await scanProject(dir);
    assert.ok(g1.nodes.some((n) => n.kind === 'api' && n.label === '/webhooks/stripe'));
    // TS-ESM ./util.js resolved util.ts -> helperVal must NOT be flagged unused
    assert.equal((g1.unused?.items || []).some((u) => u.file === 'src/lib/util.ts'), false);
    // Sibling statement db.insert('audit') must NOT inherit hasLock from db.select().for('update')
    const insertOp = g1.nodes.find((n) => n.kind === 'db-op' && n.opKind === 'insert');
    assert.equal(insertOp?.hasLock, false);

    // Incremental update on page.tsx adds FOR UPDATE + handler targetNodeId
    await fs.writeFile(
      path.join(dir, 'src', 'app', 'page.tsx'),
      `export default function Home() {
  const onSave = async () => { await db.select().from('items').for('update'); };
  const val = process.env['PUBLIC_FLAG'];
  return <button id={"save-btn"} onClick={onSave}>{val}</button>;
}\n`
    );
    const g2 = await scanSingleFileUpdate(g1, dir, 'src/app/page.tsx');
    assert.ok(g2.nodes.some((n) => n.kind === 'db-op' && n.path === 'src/app/page.tsx' && n.hasLock === true));
    assert.ok(g2.envRefs.some((r) => r.key === 'PUBLIC_FLAG' && r.file === 'src/app/page.tsx'));
    assert.ok(g2.uiElements['src/app/page.tsx'][0].handlers[0].targetNodeId, 'incremental scan must resolve handler targetNodeId');

    // Incremental update removes deleted file
    await fs.rm(path.join(dir, 'src', 'app', 'page.tsx'));
    const g3 = await scanSingleFileUpdate(g2, dir, 'src/app/page.tsx');
    assert.equal(Boolean(g3.uiElements['src/app/page.tsx']), false);
    assert.equal(g3.nodes.some((n) => n.path === 'src/app/page.tsx'), false);

    // A-23: service-account.json redacted & # password masked
    const saSrc = await readProjectSource(dir, 'service-account.json');
    const joinedSa = saSrc.entries.map((e) => e.text).join('\n');
    assert.equal(joinedSa.includes(fakePemHeader), false);

    const hashPw = ['123', '#secret', '@x'].join('');
    const maskedDb = maskEnvValue('DATABASE_URL', `postgres://myuser:${hashPw}@db.example.com:5432/mydb`);
    assert.equal(maskedDb.maskedValue, 'postgres://***@db.example.com:5432/mydb');
    assert.equal(maskedDb.maskedValue.includes('myuser'), false);
    assert.equal(maskedDb.maskedValue.includes('secret'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('B-01 + B-02 + B-03 + B-12: Studio HTML safety checks and helpers', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const jsFiles = (await fs.readdir(path.resolve('public/js'))).filter((f) => f.endsWith('.mjs'));
  assert.ok(jsFiles.length >= 6, 'modular ES scripts exist');
  const allJs = (
    await Promise.all(jsFiles.map((f) => fs.readFile(path.resolve('public/js', f), 'utf8')))
  ).join('\n');

  assert.ok(html.includes('id="unlock-file-btn"'));
  assert.ok(html.includes('src="/js/app.mjs"'));
  assert.ok(allJs.includes('function sanitizeBridgePayload('));
  assert.ok(allJs.includes('runtime-issue-resolved'));
  assert.ok(allJs.includes('.replace(/\'/g, "&#39;")'));
});
