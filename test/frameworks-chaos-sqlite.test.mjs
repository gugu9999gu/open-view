import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { scanProject } from '../lib/scanner.mjs';
import { readProjectSource, inspectEnvMetadata } from '../lib/source-reader.mjs';
import { createServer } from '../server.mjs';
import { buildBridgeScript } from '../lib/proxy.mjs';

async function openSession(baseUrl, token) {
  const res = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

test('Phase 4: Server Actions, React Router v7/Remix, TanStack Router, Express/Hono, and .vue/.svelte/.astro', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-p4-fw-'));
  try {
    await fs.mkdir(path.join(dir, 'app', 'routes'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src', 'routes'), { recursive: true });
    await fs.mkdir(path.join(dir, 'server'), { recursive: true });
    await fs.mkdir(path.join(dir, 'components'), { recursive: true });
    await fs.mkdir(path.join(dir, '.next', 'server'), { recursive: true });

    // Next.js 'use server' module + page invoking it
    await fs.writeFile(
      path.join(dir, 'app', 'actions.ts'),
      `'use server';
export async function createOrder(formData: FormData) {
  return { ok: true };
}
`,
    );
    await fs.writeFile(
      path.join(dir, 'app', 'page.tsx'),
      `'use client';
import { useActionState } from 'react';
import { createOrder } from './actions';
export default function Page() {
  const [state, act] = useActionState(createOrder, null);
  return <form action={createOrder}><button type="submit">Go</button></form>;
}
`,
    );

    // Next.js server-reference-manifest.json
    await fs.writeFile(
      path.join(dir, '.next', 'server', 'server-reference-manifest.json'),
      JSON.stringify({
        node: {
          'action-hash-123': { exportedName: 'createOrder', filename: 'app/actions.ts' },
        },
      }),
    );

    // React Router v7 routes.ts + Remix file route
    await fs.writeFile(
      path.join(dir, 'app', 'routes.ts'),
      `import { route, index, prefix } from '@react-router/dev/routes';
export default [
  index('home.tsx'),
  ...prefix('/admin', [route('/users/:id', 'admin-user.tsx')]),
];
`,
    );
    await fs.writeFile(path.join(dir, 'app', 'routes', 'orders.$orderId.tsx'), 'export default function Order() { return <div />; }\n');

    // TanStack Router
    await fs.writeFile(
      path.join(dir, 'src', 'routes', 'items.tsx'),
      `import { createFileRoute } from '@tanstack/react-router';
export const Route = createFileRoute('/items/$itemId')({ component: () => null });
`,
    );

    // Express/Hono API routes with 1-level mount
    await fs.writeFile(
      path.join(dir, 'server', 'api.ts'),
      `const app: any = {};
const usersRouter: any = {};
usersRouter.get('/profile', getProfile);
usersRouter.post('/update', updateProfile);
app.use('/api/v1', usersRouter);
function getProfile() {}
function updateProfile() {}
`,
    );

    // Vue / Svelte / Astro source files
    await fs.writeFile(path.join(dir, 'components', 'Card.vue'), '<template><div>Vue</div></template>\n');
    await fs.writeFile(path.join(dir, 'components', 'Badge.svelte'), '<script>let x = 1;</script><span>{x}</span>\n');
    await fs.writeFile(path.join(dir, 'components', 'Hero.astro'), '---\nconst title = "Hi";\n---\n<h1>{title}</h1>\n');

    const graph = await scanProject(dir);
    const actions = graph.nodes.filter((n) => n.kind === 'server-action');
    assert.ok(actions.some((a) => a.label === 'createOrder' && a.path === 'app/actions.ts'));
    assert.ok(graph.edges.some((e) => e.kind === 'invokes-action'));

    const routes = graph.nodes.filter((n) => n.kind === 'route').map((n) => n.label);
    assert.ok(routes.includes('/admin/users/:id'), `Expected /admin/users/:id in ${JSON.stringify(routes)}`);
    assert.ok(routes.includes('/orders/:orderId'), `Expected /orders/:orderId in ${JSON.stringify(routes)}`);
    assert.ok(routes.includes('/items/:itemId'), `Expected /items/:itemId in ${JSON.stringify(routes)}`);

    const apis = graph.nodes.filter((n) => n.kind === 'api').map((n) => n.label);
    assert.ok(apis.includes('/api/v1/profile'), `Expected mounted /api/v1/profile in ${JSON.stringify(apis)}`);
    assert.ok(apis.includes('/api/v1/update'));

    // Source reader allows .vue, .svelte, .astro
    const vueDoc = await readProjectSource(dir, 'components/Card.vue');
    assert.equal(vueDoc.file, 'components/Card.vue');
    const svelteDoc = await readProjectSource(dir, 'components/Badge.svelte');
    assert.equal(svelteDoc.file, 'components/Badge.svelte');
    const astroDoc = await readProjectSource(dir, 'components/Hero.astro');
    assert.equal(astroDoc.file, 'components/Hero.astro');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Phase 4: Bridge extracts Vue/Svelte/Astro sources, redacts React Fiber props/hooks, and captures WebSocket frames', () => {
  const script = buildBridgeScript();
  const posted = [];
  const listeners = new Map();

  class FakeWs {
    constructor(url) {
      this.url = url;
      this._handlers = {};
    }
    send(data) { this._lastSent = data; }
    addEventListener(ev, fn) {
      if (!this._handlers[ev]) this._handlers[ev] = [];
      this._handlers[ev].push(fn);
    }
    emitMessage(data) {
      for (const fn of this._handlers.message || []) fn({ data });
    }
  }
  FakeWs.CONNECTING = 0; FakeWs.OPEN = 1; FakeWs.CLOSING = 2; FakeWs.CLOSED = 3;

  const docEl = { addEventListener: () => {} };
  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:4318', host: '127.0.0.1:4318', pathname: '/demo', href: 'http://127.0.0.1:4318/demo' },
    parent: { postMessage: (msg, origin) => { if (!origin || origin === 'http://127.0.0.1:4317') posted.push(msg); } },
    document: {
      currentScript: { getAttribute: (k) => (k === 'data-ov-origin' ? 'http://127.0.0.1:4317' : 'nonce-p4') },
      referrer: 'http://127.0.0.1:4317/',
      documentElement: docEl,
      body: { appendChild: () => {} },
      createElement: () => ({ setAttribute: () => {}, style: {}, appendChild: () => {} }),
      addEventListener: (ev, fn) => { listeners.set(ev, fn); },
    },
    history: { pushState: () => {}, replaceState: () => {} },
    addEventListener: () => {},
    performance: { now: () => 100 },
    console: { error: () => {}, warn: () => {} },
    WebSocket: FakeWs,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
  };
  fakeWindow.window = fakeWindow;

  vm.runInNewContext(script, {
    ...fakeWindow,
    document: fakeWindow.document,
    location: fakeWindow.location,
    history: fakeWindow.history,
    performance: fakeWindow.performance,
    console: fakeWindow.console,
    setTimeout: fakeWindow.setTimeout,
    clearTimeout: fakeWindow.clearTimeout,
    URL,
    Headers,
    WeakMap,
    Set,
    Map,
  });

  // 1. Alt+Click on Astro, Svelte, Vue, and React Fiber elements
  const clickFn = listeners.get('click');
  assert.equal(typeof clickFn, 'function');

  const astroEl = {
    tagName: 'H1', textContent: 'Hero',
    getAttribute: (k) => (k === 'data-astro-source-file' ? 'src/Hero.astro' : k === 'data-astro-source-loc' ? '14:2' : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }),
  };
  clickFn({ altKey: true, target: astroEl, preventDefault: () => {}, stopPropagation: () => {} });

  const svelteEl = {
    tagName: 'SPAN', textContent: 'Badge',
    __svelte_meta: { loc: { file: 'src/Badge.svelte', line: 8 } },
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 50, height: 20 }),
  };
  clickFn({ altKey: true, target: svelteEl, preventDefault: () => {}, stopPropagation: () => {} });

  const vueEl = {
    tagName: 'DIV', textContent: 'Card',
    __vueParentComponent: { type: { name: 'OrderCard', __file: 'src/OrderCard.vue' } },
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 50, height: 20 }),
  };
  clickFn({ altKey: true, target: vueEl, preventDefault: () => {}, stopPropagation: () => {} });

  function ProfilePanel() {}
  const reactEl = {
    tagName: 'BUTTON', textContent: 'Save',
    '__reactFiber$abc': {
      type: ProfilePanel,
      _debugSource: { fileName: 'src/ProfilePanel.tsx', lineNumber: 22 },
      memoizedProps: { title: 'Profile', apiToken: 'super-secret-999', userEmail: 'a@b.com', children: 'ignored' },
      memoizedState: { memoizedState: 'alice@corp.com', queue: {}, next: { memoizedState: 42, queue: {}, next: null } },
    },
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 80, height: 30 }),
  };
  clickFn({ altKey: true, target: reactEl, preventDefault: () => {}, stopPropagation: () => {} });

  const pins = posted.filter((m) => m.type === 'pin-hover').map((m) => m.payload);
  assert.equal(pins.length, 4);
  assert.equal(pins[0].debugSource.fileName, 'src/Hero.astro');
  assert.equal(pins[0].debugSource.lineNumber, 14);
  assert.equal(pins[1].debugSource.fileName, 'src/Badge.svelte');
  assert.equal(pins[1].debugSource.lineNumber, 9);
  assert.equal(pins[2].debugSource.fileName, 'src/OrderCard.vue');
  assert.equal(pins[3].props.title, 'Profile');
  assert.equal(pins[3].props.apiToken, '[REDACTED]');
  assert.equal(pins[3].props.userEmail, '[REDACTED]');
  assert.equal(pins[3].props.children, undefined);
  assert.equal(JSON.stringify(pins[3]).includes('super-secret-999'), false);
  assert.equal(JSON.stringify(pins[3]).includes('alice@corp.com'), false);

  // 2. WebSocket capture: HMR ignored, app WS captured with secret redaction
  const hmrWs = new fakeWindow.WebSocket('ws://127.0.0.1:3000/_next/webpack-hmr');
  hmrWs.send('ping');
  hmrWs.emitMessage('pong');
  assert.equal(posted.filter((m) => m.type === 'ws-frame').length, 0);

  const appWs = new fakeWindow.WebSocket('ws://127.0.0.1:3000/ws/chat?token=hide');
  appWs.send('{"text":"hi","token":"ws-secret-123"}');
  appWs.emitMessage('{"reply":"hello","email":"bob@secret.io"}');
  const wsFrames = posted.filter((m) => m.type === 'ws-frame').map((m) => m.payload);
  assert.equal(wsFrames.length, 2);
  assert.equal(wsFrames[0].direction, 'out');
  assert.equal(wsFrames[0].url, 'ws://127.0.0.1:3000/ws/chat');
  assert.equal(wsFrames[0].data.includes('ws-secret-123'), false);
  assert.equal(wsFrames[1].direction, 'in');
  assert.equal(wsFrames[1].data.includes('bob@secret.io'), false);
});

test('Phase 4: Chaos injection auto-expires, SSE streams without buffering, and Next-Action maps manifest', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-p4-proxy-'));
  await fs.mkdir(path.join(dir, '.next', 'server'), { recursive: true });
  await fs.writeFile(
    path.join(dir, '.next', 'server', 'server-reference-manifest.json'),
    JSON.stringify({ node: { 'act-42': { exportedName: 'submitOrder', filename: 'app/actions.ts' } } }),
  );

  let releaseSecondSseChunk = null;
  const upstream = http.createServer((req, res) => {
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.write('data: {"token":"first-chunk","secret":"hide-me-1"}\n\n');
      releaseSecondSseChunk = () => {
        res.write('data: {"token":"second-chunk"}\n\n');
        res.end();
      };
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ action: true }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const inst = createServer({ project: dir, port: 0, watch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const studioPort = inst.server.address().port;
  const baseUrl = `http://127.0.0.1:${studioPort}`;

  try {
    const cookie = await openSession(baseUrl, inst.token);
    const proxyInfo = await inst.configureTarget(`http://127.0.0.1:${upPort}`, `127.0.0.1:${studioPort}`);

    // 1. Add Chaos rule (delay 40ms, status 503, maxHits 1)
    const addChaos = await fetch(`${baseUrl}/api/chaos`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'GET', pathPattern: '/api/ping', delayMs: 40, status: 503, maxHits: 1 }),
    });
    assert.equal(addChaos.status, 200);

    // 1st hit -> 503 CHAOS injected after >= 30ms
    const t0 = performance.now();
    const hit1 = await fetch(`${proxyInfo.proxyUrl}/api/ping`);
    const elapsed = performance.now() - t0;
    assert.equal(hit1.status, 503);
    assert.equal(hit1.headers.get('x-open-view-chaos'), '1');
    assert.ok(elapsed >= 25, `Expected delay >= 25ms, got ${elapsed}ms`);

    // 2nd hit -> rule auto-expired -> normal 200
    const hit2 = await fetch(`${proxyInfo.proxyUrl}/api/ping`);
    assert.equal(hit2.status, 200);

    // 2. Non-buffering SSE: chunk 1 arrives BEFORE releaseSecondSseChunk() is called!
    const sseRes = await fetch(`${proxyInfo.proxyUrl}/api/stream`);
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const firstRead = await reader.read();
    assert.equal(firstRead.done, false);
    const firstChunkText = decoder.decode(firstRead.value);
    assert.ok(firstChunkText.includes('first-chunk'), 'First SSE chunk must arrive immediately without buffering');
    assert.equal(typeof releaseSecondSseChunk, 'function');
    releaseSecondSseChunk();
    while (!(await reader.read()).done) {}

    // 3. Next-Action header maps to server-reference-manifest.json
    const actRes = await fetch(`${proxyInfo.proxyUrl}/orders`, {
      method: 'POST',
      headers: { 'Next-Action': 'act-42', 'Content-Type': 'text/plain' },
      body: '[]',
    });
    assert.equal(actRes.status, 200);

    const snap = inst.traceHub.getSnapshot();
    assert.ok(snap.requests.some((r) => r.path === '/api/ping' && r.chaosInjected === true && r.status === 503));
    assert.ok(snap.requests.some((r) => r.isServerAction === true && r.serverActionName === 'submitOrder' && r.matchedFile === 'app/actions.ts'));
    const sseFrames = snap.streamFrames.filter((f) => f.kind === 'sse');
    assert.equal(sseFrames.length, 2);
    assert.equal(JSON.stringify(sseFrames).includes('hide-me-1'), false, 'SSE frame secrets must be redacted');
  } finally {
    await inst.close();
    upstream.closeAllConnections?.();
    await new Promise((r) => upstream.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Phase 4: Opt-in node:sqlite session persistence, .gitignore protection, diff, and Env security diagnostics', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-p4-store-'));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(dir, '.env.local'),
    [
      'NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY=eyJ-super-secret',
      'NEXT_PUBLIC_FIREBASE_API_KEY=AIzaSyPublicKey123',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY=anon-public-key-123',
      'INTERNAL_SECRET=server-only-secret',
    ].join('\n') + '\n',
  );
  await fs.writeFile(
    path.join(dir, 'src', 'ClientWidget.tsx'),
    `'use client';
export function ClientWidget() {
  const leaked = process.env.INTERNAL_SECRET;
  const pub = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
  return <div>{leaked}{pub}</div>;
}
`,
  );
  await fs.writeFile(
    path.join(dir, 'src', 'server-job.ts'),
    `export function runJob() {
  const reqKey = process.env.REQUIRED_WEBHOOK_URL;
  const optKey = process.env.OPTIONAL_FLAG || 'off';
  return reqKey + optKey;
}
`,
  );

  const inst = createServer({ project: dir, port: 0, watch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const port = inst.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cookie = await openSession(baseUrl, inst.token);

    // 1. Verify Env Security Diagnostics (allowlist + client leak + missing required)
    const graph = await scanProject(dir);
    const envMeta = await inspectEnvMetadata(dir, { envRefs: graph.envRefs, resources: [] });
    const diags = envMeta.envDiagnostics;
    assert.ok(diags.some((d) => d.kind === 'public-secret-exposure' && d.key === 'NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY'));
    assert.equal(diags.some((d) => d.key === 'NEXT_PUBLIC_FIREBASE_API_KEY'), false, 'Firebase public API key must not false-positive');
    assert.equal(diags.some((d) => d.key === 'NEXT_PUBLIC_SUPABASE_ANON_KEY'), false, 'Supabase anon key must not false-positive');
    assert.ok(diags.some((d) => d.kind === 'server-env-in-client' && d.key === 'INTERNAL_SECRET'));
    assert.ok(diags.some((d) => d.kind === 'missing-required-env' && d.key === 'REQUIRED_WEBHOOK_URL'));
    assert.equal(diags.some((d) => d.kind === 'missing-required-env' && d.key === 'OPTIONAL_FLAG'), false, 'Fallback || must not trigger missing-required-env');

    // 2. Opt-in invariant: `.open-view/` must NOT exist before manual session save!
    const ovDir = path.join(dir, '.open-view');
    await assert.rejects(() => fs.stat(ovDir), 'Opt-in .open-view directory must not be created automatically');

    // Populate "before" session: 10 SQL queries on GET /api/orders
    inst.traceHub.startProxyRequest({ traceId: 't-before', method: 'GET', path: '/api/orders' });
    for (let i = 0; i < 10; i++) {
      inst.traceHub.ingestServerSpan({
        kind: 'db', traceId: 't-before', txId: 'tx-b', op: 'SELECT', table: 'order_items',
        sql: 'SELECT * FROM order_items WHERE order_id = ?', queryShapeHash: 'sh-oi', queryParamHash: `p-${i}`, durationMs: 5,
      });
    }
    inst.traceHub.finishProxyRequest('t-before', { status: 200, durationMs: 90, resBody: JSON.stringify({ secretBody: 'DO_NOT_SAVE_BODY' }) });

    const save1Res = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Before optimization' }),
    });
    assert.equal(save1Res.status, 200);
    const save1 = await save1Res.json();
    assert.ok(save1.session.id);

    // Verify `.open-view/.gitignore` was created automatically
    const gi = await fs.readFile(path.join(ovDir, '.gitignore'), 'utf8');
    assert.equal(gi.trim(), '*');

    // Populate "after" session (live): reset + 2 SQL queries on GET /api/orders
    inst.traceHub.clear();
    inst.traceHub.startProxyRequest({ traceId: 't-after', method: 'GET', path: '/api/orders' });
    for (let i = 0; i < 2; i++) {
      inst.traceHub.ingestServerSpan({
        kind: 'db', traceId: 't-after', txId: 'tx-a', op: 'SELECT', table: 'order_items',
        sql: 'SELECT * FROM order_items WHERE order_id IN (?+)', queryShapeHash: 'sh-oi-batch', queryParamHash: `b-${i}`, durationMs: 4,
      });
    }
    inst.traceHub.finishProxyRequest('t-after', { status: 200, durationMs: 25 });

    const diffRes = await fetch(`${baseUrl}/api/sessions/diff?base=${encodeURIComponent(save1.session.id)}&target=live`, {
      headers: { Cookie: cookie },
    });
    assert.equal(diffRes.status, 200);
    const diff = await diffRes.json();
    const orderDiff = diff.routeDiffs.find((r) => r.key === 'GET /api/orders');
    assert.ok(orderDiff);
    assert.equal(orderDiff.baseSqlCount, 10);
    assert.equal(orderDiff.targetSqlCount, 2);
    assert.equal(orderDiff.sqlDelta, -8);
    assert.equal(orderDiff.sqlReductionPct, 80);

    // Ensure raw HTTP response body was NEVER written into traces.sqlite
    const rawSqliteBuf = await fs.readFile(path.join(ovDir, 'traces.sqlite'));
    assert.equal(rawSqliteBuf.includes('DO_NOT_SAVE_BODY'), false);
  } finally {
    await inst.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
