import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server.mjs';
import { buildPageThumbnailSrcdoc } from '../public/js/panel-pageflow.mjs';

async function openSession(baseUrl, token) {
  const res = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

test('Page Flow server API: /api/flow, /api/page-snapshots sanitization + 413 + 60 LRU, persona, and flow logs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-flow-srv-'));
  await fs.mkdir(path.join(dir, 'app', 'admin'), { recursive: true });
  await fs.mkdir(path.join(dir, 'app', 'login'), { recursive: true });
  await fs.writeFile(path.join(dir, 'app', 'page.tsx'), 'export default function Home() { return <Link href="/admin">Admin</Link>; }\n');
  await fs.writeFile(path.join(dir, 'app', 'login', 'page.tsx'), 'export default function Login() { return <form><button>Go</button></form>; }\n');
  await fs.writeFile(path.join(dir, 'app', 'admin', 'page.tsx'), 'export default async function Admin() { const s = await auth(); if (s?.role !== "admin") redirect("/login"); return <div>Admin</div>; }\n');

  const inst = createServer({ project: dir, port: 0, watch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const port = inst.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Reject unauthenticated requests
    const unauth = await fetch(`${baseUrl}/api/flow`);
    assert.equal(unauth.status, 401);

    const cookie = await openSession(baseUrl, inst.token);

    // 1. Set persona label
    const pRes = await fetch(`${baseUrl}/api/flow/persona`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'anon' }),
    });
    assert.equal(pRes.status, 200);
    assert.equal((await pRes.json()).persona, 'anon');

    // 2. Submit snapshot with XSS script, onerror handler, remote img, input value, and email PII
    const dirtyHtml = `
      <div>
        <script>alert("xss")</script>
        <img src="https://evil.example/tracker.png" onerror="alert(1)" />
        <input value="SecretInput999" />
        <p>Contact alice@secret.example 010-1234-5678</p>
      </div>
    `;
    const snapRes = await fetch(`${baseUrl}/api/page-snapshots`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ route: '/', html: dirtyHtml, viewport: { w: 1280, h: 720 } }),
    });
    assert.equal(snapRes.status, 200);

    // 3. Reject oversized payload (> 768KB) with 413
    const huge = 'x'.repeat(800 * 1024);
    const bigRes = await fetch(`${baseUrl}/api/page-snapshots`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ route: '/big', html: huge }),
    });
    assert.equal(bigRes.status, 413);

    // 4. Fetch /api/flow?lens=anon and verify visited/thumbnail + blocked admin page
    const flowRes = await fetch(`${baseUrl}/api/flow?lens=anon`, { headers: { Cookie: cookie } });
    assert.equal(flowRes.status, 200);
    const flow = await flowRes.json();
    const home = flow.pages.find((p) => p.pattern === '/');
    const admin = flow.pages.find((p) => p.pattern === '/admin');
    assert.equal(home.hasThumbnail, true);
    assert.equal(flow.lensStatus[admin.id], 'blocked');

    // 5. Fetch thumbnail and verify full sanitization
    const thRes = await fetch(`${baseUrl}/api/flow/thumbnail?page=${encodeURIComponent(home.id)}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(thRes.status, 200);
    const th = await thRes.json();
    assert.equal(th.html.includes('<script'), false);
    assert.equal(th.html.includes('onerror'), false);
    assert.equal(th.html.includes('evil.example'), false);
    assert.equal(th.html.includes('SecretInput999'), false);
    assert.equal(th.html.includes('alice@secret.example'), false);
    assert.equal(th.html.includes('010-1234-5678'), false);

    // Srcdoc builder enforces strict CSP
    const srcdoc = buildPageThumbnailSrcdoc(th.html, th.viewport);
    assert.ok(srcdoc.includes("default-src 'none'; style-src 'unsafe-inline'; img-src data:;"));

    // 6. Verify 60-entry LRU eviction in TraceHub
    for (let i = 0; i < 65; i++) {
      inst.traceHub.recordPageSnapshot({ route: `/lru-${i}`, html: `<div>page ${i}</div>` });
    }
    assert.equal(inst.traceHub.pageSnapshots.size, 60);
    assert.equal(inst.traceHub.getPageSnapshot('/lru-0'), null);
    assert.ok(inst.traceHub.getPageSnapshot('/lru-64'));

    // 7. Verify flow logs endpoint returns recorded entries
    const logRes = await fetch(`${baseUrl}/api/flow/logs`, { headers: { Cookie: cookie } });
    assert.equal(logRes.status, 200);
    const logs = await logRes.json();
    assert.ok(logs.items.length >= 2);
  } finally {
    await inst.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('examples/realtime-demo: loopback server pages, session cookie, SSE stream, static guard + orphan detection', async () => {
  const { createDemoServer } = await import('../examples/realtime-demo/server.mjs');
  const { callOpenViewTool } = await import('../lib/mcp-stdio.mjs');
  const demoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'realtime-demo');
  const pkg = JSON.parse(await fs.readFile(path.join(demoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.dev, 'node server.mjs');
  assert.equal(pkg.dependencies, undefined);

  const server = createDemoServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const [route, mod] of [['/', 'index'], ['/admin', 'admin'], ['/login', 'login'], ['/settings', 'settings'], ['/orphan-debug', 'orphan-debug']]) {
      const res = await fetch(base + route);
      assert.equal(res.status, 200, route);
      const html = await res.text();
      assert.ok(html.includes(`src="/pages/${mod}.js"`), route);
      assert.equal(/https?:\/\/(?!127\.0\.0\.1)/.test(html), false, 'no external URLs');
      assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
    }
    assert.equal((await fetch(`${base}/client/game.js`)).status, 200);
    assert.equal((await fetch(`${base}/client/%2e%2e/server.mjs`)).status, 404);
    assert.equal((await fetch(`${base}/server.mjs`)).status, 404);

    assert.deepEqual(await (await fetch(`${base}/api/session`)).json(), { signedIn: false, role: 'anon' });
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'admin' }) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.equal(cookie, 'demo_role=admin');
    assert.deepEqual(await (await fetch(`${base}/api/session`, { headers: { Cookie: cookie } })).json(), { signedIn: true, role: 'admin' });

    const ac = new AbortController();
    const sse = await fetch(`${base}/events`, { signal: ac.signal });
    assert.equal(sse.headers.get('content-type'), 'text/event-stream');
    const reader = sse.body.getReader();
    let text = '';
    while (!text.includes('event: task')) text += new TextDecoder().decode((await reader.read()).value);
    assert.match(text, /event: book\ndata: \{"last":/);
    ac.abort();
  } finally {
    await new Promise((r) => server.close(r));
  }

  const flow = await callOpenViewTool('get_page_flow', {}, { projectRoot: demoRoot });
  const byPattern = Object.fromEntries(flow.pages.map((p) => [p.pattern, p]));
  assert.deepEqual(Object.keys(byPattern).sort(), ['/', '/admin', '/login', '/orphan-debug', '/settings']);
  assert.equal(byPattern['/admin'].access.level, 'role');
  assert.deepEqual(byPattern['/admin'].access.roles, ['admin']);
  assert.equal(byPattern['/settings'].access.level, 'auth');
  assert.ok(byPattern['/orphan-debug'].issues.includes('orphan'));
  assert.equal(byPattern['/'].issues.includes('orphan'), false);
});
