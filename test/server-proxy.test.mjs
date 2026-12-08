import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import vm from 'node:vm';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.mjs';
import { isLoopbackTarget } from '../lib/proxy.mjs';
import { createOpenViewTracer } from '../lib/trace-sdk.mjs';

test('isLoopbackTarget permits only loopback origins and rejects SSRF targets', () => {
  assert.equal(isLoopbackTarget('http://127.0.0.1:3100'), true);
  assert.equal(isLoopbackTarget('http://localhost:3000'), true);
  assert.equal(isLoopbackTarget('http://[::1]:3000'), true);
  assert.equal(isLoopbackTarget('https://example.com'), false);
  assert.equal(isLoopbackTarget('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(isLoopbackTarget('file:///etc/passwd'), false);
});

test('server auth, source security, env masking, reverse proxy bridge, race detection, and SDK ingest work end-to-end', async () => {
  const projDir = await fs.mkdtemp(path.join(os.tmpdir(), 'open-view-e2e-'));
  let ov = null;
  let targetServer = null;

  try {
    await fs.mkdir(path.join(projDir, 'src/app/api/apply'), { recursive: true });
    await fs.writeFile(
      path.join(projDir, '.env.local'),
      `DATABASE_URL="${'postgres://'}${'appuser'}:${'TopSecretPass99'}@127.0.0.1:6043/appdb"\nAUTH_SECRET="ultra-secret-jwt-key"\n`,
    );
    await fs.writeFile(
      path.join(projDir, 'src/app/api/apply/route.ts'),
      `import { db } from '../../db';
export async function POST() {
  const k = process.env.AUTH_SECRET;
  return db.transaction(async (tx) => tx.select().for('update'));
}`,
    );

    await fs.writeFile(path.join(projDir, 'package.json'), JSON.stringify({ scripts: { dev: 'next dev -p 3457' } }));

    // Mock loopback target dev server (returns gzipped HTML with X-Frame-Options: DENY & handles slow concurrent POST)
    targetServer = http.createServer((req, res) => {
      if (req.url === '/' && req.method === 'GET') {
        const html = '<!doctype html><html><head><title>App</title></head><body><button id="btn">Go</button></body></html>';
        const gz = zlib.gzipSync(Buffer.from(html, 'utf8'));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Encoding': 'gzip',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; script-src 'self'",
        });
        res.end(gz);
        return;
      }
      if (req.url === '/api/apply' && req.method === 'POST') {
        setTimeout(() => {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }, 60);
        return;
      }
      if (req.url === '/go') {
        // Next.js answers redirects with the localhost alias even for a 127.0.0.1 target.
        res.writeHead(307, { Location: `http://localhost:${targetServer.address().port}/done?x=1` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    const targetPort = targetServer.address().port;
    const targetUrl = `http://127.0.0.1:${targetPort}`;

    ov = createServer({ project: projDir, port: 0, proxyPort: 0 });
    await new Promise((resolve) => ov.server.listen(0, '127.0.0.1', resolve));
    const ovPort = ov.server.address().port;
    const base = `http://127.0.0.1:${ovPort}`;

    // 1) Unauthenticated check
    const unauth = await fetch(`${base}/api/graph`);
    assert.equal(unauth.status, 401);

    // 2) Authenticate session
    const sessRes = await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ov.token}` },
    });
    assert.equal(sessRes.status, 200);
    const cookie = sessRes.headers.get('set-cookie').split(';')[0];

    // Before any connection the Studio offers the dev server the project's own scripts name.
    const cfg = await (await fetch(`${base}/api/config`, { headers: { Cookie: cookie } })).json();
    assert.equal(cfg.targetUrl, null);
    assert.equal(cfg.projectDevUrl, 'http://127.0.0.1:3457');

    // 3) Cross-site / untrusted host / /.env protection (use node:http so Host header isn't stripped by Fetch)
    const hostBlockedStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port: ovPort, path: '/api/config', method: 'GET', headers: { Host: `attacker.invalid:${ovPort}`, Cookie: cookie } },
        (res) => { res.resume(); resolve(res.statusCode); },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(hostBlockedStatus, 403);

    const envDirect = await fetch(`${base}/.env.local`);
    assert.equal(envDirect.status, 404);

    // 4) Load graph + source reader security
    const graphRes = await fetch(`${base}/api/graph`, { headers: { Cookie: cookie } });
    assert.equal(graphRes.status, 200);
    const graph = await graphRes.json();
    assert(graph.nodes.some((n) => n.kind === 'api' && n.label === '/api/apply'));

    const travRes = await fetch(`${base}/api/source?file=../secret.ts`, { headers: { Cookie: cookie } });
    assert.equal(travRes.status, 403);
    const dotEnvSrcRes = await fetch(`${base}/api/source?file=.env.local`, { headers: { Cookie: cookie } });
    assert.equal(dotEnvSrcRes.status, 403);

    const validSrcRes = await fetch(`${base}/api/source?file=src/app/api/apply/route.ts`, {
      headers: { Cookie: cookie },
    });
    assert.equal(validSrcRes.status, 200);
    const srcJson = await validSrcRes.json();
    assert.equal(srcJson.entries[0].n, 1);

    // 5) Env masking (strict secret exclusion)
    const envRes = await fetch(`${base}/api/env`, { headers: { Cookie: cookie } });
    assert.equal(envRes.status, 200);
    const envText = await envRes.text();
    assert(!envText.includes('TopSecretPass99'));
    assert(!envText.includes('ultra-secret-jwt-key'));
    const envJson = JSON.parse(envText);
    assert(envJson.variables.some((v) => v.key === 'DATABASE_URL' && v.maskedValue.includes('postgres://***@127.0.0.1:6043/appdb')));
    assert(envJson.variables.some((v) => v.key === 'AUTH_SECRET' && v.configured === true));

    // 6) Non-loopback SSRF target rejected
    const badTarget = await fetch(`${base}/api/target`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: 'https://evil.example' }),
    });
    assert.equal(badTarget.status, 400);

    // 7) Start loopback reverse proxy
    const goodTarget = await fetch(`${base}/api/target`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl }),
    });
    assert.equal(goodTarget.status, 200);
    const targetData = await goodTarget.json();
    const proxyUrl = targetData.config.proxyUrl;
    assert(proxyUrl && proxyUrl.startsWith('http://127.0.0.1:'));

    // 8) Verify proxied HTML decompression, frame header stripping, and bridge script validity
    const proxiedPage = await fetch(`${proxyUrl}/`);
    assert.equal(proxiedPage.status, 200);
    assert.equal(proxiedPage.headers.get('x-frame-options'), null);
    assert(!String(proxiedPage.headers.get('content-security-policy') || '').includes('frame-ancestors'));
    const proxiedHtml = await proxiedPage.text();
    assert(proxiedHtml.includes('/__open_view__/bridge.js'));

    const bridgeRes = await fetch(`${proxyUrl}/__open_view__/bridge.js`);
    assert.equal(bridgeRes.status, 200);
    const bridgeCode = await bridgeRes.text();
    assert.doesNotThrow(() => new vm.Script(bridgeCode, { filename: 'bridge.js' }));
    assert(bridgeCode.includes('__ov_standalone_host__'));
    assert(!bridgeCode.includes("getAttribute('data-ov-origin')) || '*'"));

    // Redirects to any loopback alias of the target stay on the proxy origin
    const redirectRes = await fetch(`${proxyUrl}/go`, { redirect: 'manual' });
    assert.equal(redirectRes.status, 307);
    assert.equal(redirectRes.headers.get('location'), `${proxyUrl}/done?x=1`);

    // 9) Concurrent mutating requests through proxy -> automatic race alert + masked HTTP body/header capture
    await Promise.all([
      fetch(`${proxyUrl}/api/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-bearer-1' },
        body: JSON.stringify({ password: 'client-secret-pw', campaignId: 42 }),
      }),
      fetch(`${proxyUrl}/api/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ campaignId: 42 }),
      }),
    ]);

    // 10) Cross-origin WebSocket upgrade must be destroyed/rejected by proxy
    const proxyPortNum = new URL(proxyUrl).port;
    const wsRejected = await new Promise((resolve) => {
      const sockReq = http.request({
        hostname: '127.0.0.1',
        port: Number(proxyPortNum),
        path: '/_next/webpack-hmr',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          Origin: 'https://evil.example',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      });
      sockReq.on('error', () => resolve(true));
      sockReq.on('close', () => resolve(true));
      sockReq.on('response', () => resolve(false));
      sockReq.end();
    });
    assert.equal(wsRejected, true);

    // 11) Trace SDK ingest with transaction spans & sensitive field redaction
    const tracer = createOpenViewTracer({ endpoint: `${base}/api/ingest`, token: ov.token });
    await tracer.traceTransaction(
      {
        txId: 'tx-e2e-1',
        route: '/api/apply',
        lockCausalNote: 'FOR UPDATE serialized request #2',
        beforeRows: { password: 'raw-password-secret', slotsUsed: 3 },
        afterRows: { token: 'raw-jwt-secret', slotsUsed: 4 },
      },
      async (tx) => {
        await tx.recordForUpdate({ sql: 'SELECT * FROM campaigns WHERE id = 42 FOR UPDATE', durationMs: 3.2 });
        await tx.recordSql({ sql: 'INSERT INTO campaign_applications VALUES (42)', durationMs: 2.5 });
      },
    );

    const tracesRes = await fetch(`${base}/api/traces`, { headers: { Cookie: cookie } });
    assert.equal(tracesRes.status, 200);
    const tracesText = await tracesRes.text();
    assert(!tracesText.includes('raw-password-secret'));
    assert(!tracesText.includes('raw-jwt-secret'));
    assert(!tracesText.includes('secret-bearer-1'));
    assert(!tracesText.includes('client-secret-pw'));
    const traces = JSON.parse(tracesText);
    assert(traces.raceAlerts.length >= 1);
    assert.equal(traces.raceAlerts[0].lockStatus, 'static-lock-hint');
    assert.equal(traces.raceAlerts[0].hasStaticLock, true);
    assert.equal(traces.raceAlerts[0].reqIds.length, 2);
    assert(traces.transactions.some((t) => t.txId === 'tx-e2e-1' && t.hasLock === true && t.status === 'committed'));
    assert(traces.requests.some((r) => r.method === 'POST' && r.path === '/api/apply' && r.resBody?.includes('"ok"')));

    // 12) Spans sent with a stale token (app started before an Open View restart) are rejected visibly, not silently
    const staleIngest = () => fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${'0'.repeat(64)}` },
      body: JSON.stringify({ kind: 'db', op: 'SELECT', sql: 'select 1' }),
    });
    assert.equal((await staleIngest()).status, 401);
    assert.equal((await staleIngest()).status, 401);
    const afterStale = await (await fetch(`${base}/api/traces`, { headers: { Cookie: cookie } })).json();
    const warnings = afterStale.events.filter((e) => e.kind === 'console' && e.channel === 'OPEN VIEW');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].level, 'warn');
  } finally {
    if (ov) await ov.close();
    if (targetServer) await new Promise((resolve) => targetServer.close(() => resolve()));
    await fs.rm(projDir, { recursive: true, force: true });
  }
});

test('concurrent /api/graph?refresh=1, /api/flow, and /api/config coalesce cleanly off-thread without losing cached graph', async () => {
  const demo = path.resolve('examples/demo-project');
  const ov = createServer({ project: demo, port: 0, watch: false });
  await new Promise((resolve) => ov.server.listen(0, '127.0.0.1', resolve));
  try {
    const port = ov.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: `Bearer ${ov.token}` };
    const [cfgRes, g1Res, g2Res, flowRes] = await Promise.all([
      fetch(`${base}/api/config`, { headers }),
      fetch(`${base}/api/graph`, { headers }),
      fetch(`${base}/api/graph?refresh=1`, { headers }),
      fetch(`${base}/api/flow`, { headers }),
    ]);
    assert.equal(cfgRes.status, 200);
    assert.equal(g1Res.status, 200);
    assert.equal(g2Res.status, 200);
    assert.equal(flowRes.status, 200);
    const g1 = await g1Res.json();
    const g2 = await g2Res.json();
    const fl = await flowRes.json();
    assert.ok(g1.coverage.files > 0);
    assert.equal(g2.coverage.files, g1.coverage.files);
    assert.ok(Array.isArray(fl.pages));
    // Follow-up /api/flow must reuse cached graph immediately.
    const t0 = performance.now();
    const warmFlow = await fetch(`${base}/api/flow`, { headers });
    assert.equal(warmFlow.status, 200);
    assert.ok(performance.now() - t0 < 2000, 'warm /api/flow must not trigger a fresh full scan');
  } finally {
    await ov.close();
  }
});
