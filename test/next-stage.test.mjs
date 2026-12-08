import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import {
  decodeMappings,
  normalizeSourcePath,
  resolveOriginalPosition,
  resolveStackFrames,
} from '../lib/sourcemap.mjs';
import { injectJsxSourceAttributes } from '../lib/source-loader.mjs';
import { createHtmlBridgeInjectorStream } from '../lib/proxy.mjs';
import { scanProject, scanSingleFileUpdate } from '../lib/scanner.mjs';
import { createServer } from '../server.mjs';
import { TraceHub } from '../lib/trace-hub.mjs';

test('out-of-order spans keep execution order and lost spans are reported once', () => {
  const hub = new TraceHub();
  hub.ingestServerSpan({ kind: 'db', traceId: 'r', txId: 't', op: 'FOR UPDATE', sql: 'select 1 for update', seq: 2 });
  hub.ingestServerSpan({ kind: 'db', traceId: 'r', txId: 't', op: 'BEGIN', seq: 1, dropped: 2 });
  hub.ingestServerSpan({ kind: 'db', traceId: 'r', txId: 't', op: 'COMMIT', seq: 3, dropped: 2 });
  assert.deepEqual(hub.transactions[0].spans.map((s) => s.op), ['BEGIN', 'FOR UPDATE', 'COMMIT']);
  const warnings = hub.events.filter((e) => e.channel === 'OPEN VIEW');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /2건/);
});

test('autocommit query groups are not left as active transactions', () => {
  const hub = new TraceHub();
  hub.ingestServerSpan({ kind: 'db', traceId: 'req-1', op: 'SELECT', sql: 'select 1' });
  hub.ingestServerSpan({ kind: 'db', traceId: 'req-2', txId: 'tx-1', op: 'BEGIN' });
  const byId = (id) => hub.transactions.find((t) => t.txId === id);
  assert.equal(byId('req-1').status, 'autocommit');
  assert.equal(byId('tx-1').status, 'active');
  hub.ingestServerSpan({ kind: 'db', traceId: 'req-2', txId: 'tx-1', op: 'COMMIT' });
  assert.equal(byId('tx-1').status, 'committed');
});

test('sourcemap VLQ decoder resolves original file, line, column, and name', () => {
  // Single line generated mapping: genCol 0 -> src 0, line 4 (0-based 3), col 2, name 0
  // VLQ: 0->A, 0->A, +3->G, +2->E, 0->A => "AAGEA"
  // Second segment on same line: genCol +4 -> src 0, line +1 (4), col +0 -> "IACA"
  const rawMap = {
    version: 3,
    sources: ['webpack://_N_E/./src/app/campaign/page.tsx'],
    names: ['ApplyButton'],
    mappings: ';AAGEA,IACA',
  };

  const decoded = decodeMappings(rawMap.mappings);
  assert.equal(decoded.length, 2);
  assert.equal(decoded[1].length, 2);

  const pos1 = resolveOriginalPosition(rawMap, 2, 1);
  assert.equal(pos1.file, 'src/app/campaign/page.tsx');
  assert.equal(pos1.line, 4);
  assert.equal(pos1.column, 3);
  assert.equal(pos1.name, 'ApplyButton');

  const pos2 = resolveOriginalPosition(rawMap, 2, 5);
  assert.equal(pos2.line, 5);

  assert.equal(normalizeSourcePath('turbopack://[project]/./src/components/Btn.tsx'), 'src/components/Btn.tsx');
  assert.equal(normalizeSourcePath('file:///C:/repo/src/lib/db.ts'), 'src/lib/db.ts');
});

test('resolveStackFrames fetches loopback .map files and resolves frames', async () => {
  const mapObj = {
    version: 3,
    sources: ['webpack://_N_E/./src/app/apply/ApplyForm.tsx'],
    names: ['submitApplication'],
    mappings: 'AAGEA',
  };
  const srv = http.createServer((req, res) => {
    if (req.url === '/_next/static/chunks/app.js.map') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mapObj));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const origin = `http://127.0.0.1:${port}`;
  try {
    const stack = [
      `Error: boom`,
      `    at submit (${origin}/_next/static/chunks/app.js:1:1)`,
      `    at external (https://cdn.example.com/evil.js:1:1)`,
    ].join('\n');
    const frames = await resolveStackFrames(stack, { proxyOrigin: origin });
    assert.equal(frames.length, 3);
    assert.equal(frames[1].resolved, true);
    assert.equal(frames[1].file, 'src/app/apply/ApplyForm.tsx');
    assert.equal(frames[1].line, 4);
    assert.equal(frames[1].name, 'submitApplication');
    assert.equal(frames[2].resolved, false);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('preload wrapPostgresSqlInstance preserves PendingQuery .values(), transactions, and post-commit spans', async () => {
  // Spin up mock ingest collector before importing preload.mjs dynamically
  const received = [];
  const ingestSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed && Array.isArray(parsed.spans)) received.push(...parsed.spans);
        else received.push(parsed);
      } catch {
        // ignore
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((resolve) => ingestSrv.listen(0, '127.0.0.1', resolve));
  const { port } = ingestSrv.address();

  const prevUrl = process.env.OPEN_VIEW_INGEST_URL;
  const prevTok = process.env.OPEN_VIEW_TOKEN;
  process.env.OPEN_VIEW_INGEST_URL = `http://127.0.0.1:${port}/api/ingest`;
  process.env.OPEN_VIEW_TOKEN = 'test-preload-tok';

  try {
    const preloadMod = await import(`../lib/preload.mjs?v=${Date.now()}`);
    const makePending = (rows) => {
      const p = Promise.resolve(rows);
      return {
        values() {
          return this;
        },
        then(onF, onR) {
          return p.then(onF, onR);
        },
      };
    };

    const fakeSql = Object.assign(
      function sqlTag() {
        return makePending([{ ok: true }]);
      },
      {
        unsafe(q) {
          return makePending([{ q }]);
        },
        async begin(cb) {
          const tx = Object.assign(
            function txTag() {
              return makePending([]);
            },
            {
              unsafe(q) {
                return makePending([{ q, tx: true }]);
              },
            },
          );
          return cb(tx);
        },
      },
    );

    const wrapped = preloadMod.wrapPostgresSqlInstance(fakeSql);

    await preloadMod.__runWithTraceForTest({ traceId: 'tr-123', route: '/api/apply', lastCommittedTxId: null }, async () => {
      await wrapped.begin(async (tx) => {
        const res = await tx.unsafe('SELECT * FROM campaigns WHERE id = $1 FOR UPDATE').values();
        assert.equal(res[0].tx, true);
        await tx.unsafe('INSERT INTO applications (campaign_id) VALUES ($1)');
      });
      // Post-commit query should be flagged isOutsideTx with same txId
      await wrapped.unsafe('UPDATE metrics SET count = count + 1').values();
    });

    // Wait briefly for loopback HTTP ingest requests to settle
    await new Promise((r) => setTimeout(r, 150));

    const ops = received.map((s) => s.op);
    assert.ok(ops.includes('BEGIN'), `Expected BEGIN in ${ops.join(',')}`);
    assert.ok(ops.includes('FOR UPDATE'), `Expected FOR UPDATE in ${ops.join(',')}`);
    assert.ok(ops.includes('INSERT'), `Expected INSERT in ${ops.join(',')}`);
    assert.ok(ops.includes('COMMIT'), `Expected COMMIT in ${ops.join(',')}`);
    assert.ok(ops.includes('UPDATE'), `Expected UPDATE in ${ops.join(',')}`);

    // seq follows execution order even though each span travels on its own connection.
    assert.ok(received.every((s) => Number.isInteger(s.seq) && s.dropped === 0), 'every span carries seq and dropped');
    const bySeq = [...received].sort((a, b) => a.seq - b.seq).map((s) => s.op);
    assert.deepEqual(bySeq, ['BEGIN', 'FOR UPDATE', 'INSERT', 'COMMIT', 'UPDATE']);

    const lockSpan = received.find((s) => s.op === 'FOR UPDATE');
    assert.equal(lockSpan.hasLock, true);
    assert.equal(lockSpan.traceId, 'tr-123');
    assert.equal(lockSpan.table, 'campaigns');

    const postCommitSpan = received.find((s) => s.op === 'UPDATE');
    assert.equal(postCommitSpan.isOutsideTx, true);
    assert.equal(postCommitSpan.txId, lockSpan.txId);

    // Verify Next.js webpack vendor-chunk postgres interception
    const chunkMod = {
      id: 'vendor-chunks/postgres',
      modules: {
        '(rsc)/./node_modules/postgres/src/index.js': (_m, exportsObj, wpRequire) => {
          wpRequire.r(exportsObj);
          wpRequire.d(exportsObj, { default: () => () => fakeSql });
        },
      },
    };
    preloadMod.wrapWebpackPostgresChunk(chunkMod);
    assert.equal(chunkMod.__ovChunkWrapped, true);
    const wpExports = {};
    const wpDefs = {};
    const fakeWpRequire = Object.assign(() => ({}), {
      r: () => {},
      d: (_target, defs) => Object.assign(wpDefs, defs),
    });
    chunkMod.modules['(rsc)/./node_modules/postgres/src/index.js']({ exports: wpExports }, wpExports, fakeWpRequire);
    const wrappedFactory = wpDefs.default();
    assert.equal(wrappedFactory.__ovModuleWrapped, true);
    const client = wrappedFactory();
    assert.equal(client.__ovWrapped, true);
  } finally {
    if (prevUrl === undefined) delete process.env.OPEN_VIEW_INGEST_URL;
    else process.env.OPEN_VIEW_INGEST_URL = prevUrl;
    if (prevTok === undefined) delete process.env.OPEN_VIEW_TOKEN;
    else process.env.OPEN_VIEW_TOKEN = prevTok;
    await new Promise((resolve) => ingestSrv.close(resolve));
  }
});

test('injectJsxSourceAttributes injects data-ov-src without touching Fragment', () => {
  const code = `export function Card() {\n  return (<><div className="box"><Button /></div></>); }\n`;
  const out = injectJsxSourceAttributes(code, '/repo/src/components/Card.tsx', '/repo');
  assert.match(out, /<div data-ov-src="src\/components\/Card\.tsx:2" className="box">/);
  assert.match(out, /<Button data-ov-src="src\/components\/Card\.tsx:2" \/>/);
  assert.ok(!out.includes('<>data-ov-src'));
});

test('createHtmlBridgeInjectorStream injects bridge across split </body> chunks', async () => {
  const injector = createHtmlBridgeInjectorStream('http://127.0.0.1:4317', 'nonce123');
  const chunks = ['<html><body><h1>Hi</h1></bo', 'dy></html>'];
  const src = Readable.from(chunks);
  let out = '';
  for await (const piece of src.pipe(injector)) {
    out += piece.toString('utf8');
  }
  assert.ok(out.includes('src="/__open_view__/bridge.js"'));
  assert.ok(out.includes('data-ov-nonce="nonce123"'));
  assert.ok(out.includes('</body></html>'));
});

test('scanSingleFileUpdate incrementally updates graph for changed file', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-inc-'));
  try {
    const compDir = path.join(tmpDir, 'src', 'components');
    await fs.mkdir(compDir, { recursive: true });
    const filePath = path.join(compDir, 'Hero.tsx');
    await fs.writeFile(filePath, `export function Hero() { return <button>FirstLabel</button>; }\n`, 'utf8');

    const initial = await scanProject(tmpDir);
    const prevUi = initial.uiElements['src/components/Hero.tsx'] || [];
    assert.ok(prevUi.some((el) => el.text === 'FirstLabel'));

    await fs.writeFile(filePath, `export function Hero() { return <button>UpdatedLabel</button>; }\n`, 'utf8');
    const updated = await scanSingleFileUpdate(initial, tmpDir, 'src/components/Hero.tsx');
    const nextUi = updated.uiElements['src/components/Hero.tsx'] || [];
    assert.ok(nextUi.some((el) => el.text === 'UpdatedLabel'));
    assert.ok(!nextUi.some((el) => el.text === 'FirstLabel'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('server Replay endpoint requires confirmed:true on POST, runs concurrent replay, and exposes sourcemap & incremental scan', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-srv-'));
  let targetCalls = 0;
  const targetSrv = http.createServer((req, res) => {
    if (req.url === '/page') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><button>Go</button></body></html>');
      return;
    }
    if (req.url === '/api/apply' && req.method === 'POST') {
      targetCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, n: targetCalls }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => targetSrv.listen(0, '127.0.0.1', resolve));
  const targetPort = targetSrv.address().port;

  let studio = null;
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src', 'app.tsx'), 'export function App() { return <div>Initial</div>; }\n');

    studio = createServer({
      project: tmpDir,
      port: 0,
      proxyPort: 0,
      targetUrl: `http://127.0.0.1:${targetPort}`,
    });
    await new Promise((resolve) => studio.server.listen(0, '127.0.0.1', resolve));
    const uiPort = studio.server.address().port;
    const uiOrigin = `http://127.0.0.1:${uiPort}`;
    const proxyInfo = await studio.configureTarget(`http://127.0.0.1:${targetPort}`, `127.0.0.1:${uiPort}`);

    // Authenticate session cookie via POST /api/session just like Studio does
    const authRes = await fetch(`${uiOrigin}/api/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${studio.token}`, Origin: uiOrigin },
    });
    assert.equal(authRes.status, 200);
    const cookie = (authRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie, 'Expected session cookie from /api/auth');

    const headers = {
      'Content-Type': 'application/json',
      Origin: uiOrigin,
      Cookie: cookie,
    };

    // Perform proxied POST so it enters replayCache + traceHub.requests
    const postRes = await fetch(`${proxyInfo.proxyUrl}/api/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ campaignId: 99 }),
    });
    assert.equal(postRes.status, 200);

    const tracesRes = await fetch(`${uiOrigin}/api/traces`, { headers: { Cookie: cookie } });
    assert.equal(tracesRes.status, 200);
    const tracesJson = await tracesRes.json();
    const trace = (tracesJson.requests || []).find((t) => t.path === '/api/apply' && t.method === 'POST');
    assert.ok(trace, 'Expected POST /api/apply trace in /api/traces');

    // Unconfirmed mutating replay must fail with 400
    const unconfRes = await fetch(`${uiOrigin}/api/replay`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ traceId: trace.traceId, count: 2, confirmed: false }),
    });
    assert.equal(unconfRes.status, 400);

    // Confirmed concurrent 2x replay must succeed
    const confRes = await fetch(`${uiOrigin}/api/replay`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ traceId: trace.traceId, count: 2, confirmed: true }),
    });
    assert.equal(confRes.status, 200);
    const confJson = await confRes.json();
    assert.equal(confJson.ok, true);
    assert.equal(confJson.count, 2);
    assert.equal(confJson.results.length, 2);
    assert.equal(targetCalls, 3); // 1 initial + 2 replays

    // Incremental refresh-file API
    await fs.writeFile(path.join(tmpDir, 'src', 'app.tsx'), 'export function App() { return <div>AfterEdit</div>; }\n');
    const refRes = await fetch(`${uiOrigin}/api/graph/refresh-file`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ file: 'src/app.tsx' }),
    });
    assert.equal(refRes.status, 200);
    const refJson = await refRes.json();
    assert.ok((refJson.graph.uiElements['src/app.tsx'] || []).some((el) => el.text === 'AfterEdit'));

    // Source map API returns parsed frames array cleanly
    const smRes = await fetch(`${uiOrigin}/api/sourcemap/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ stack: 'Error: test\n  at fn (http://127.0.0.1:9/no.js:1:1)' }),
    });
    assert.equal(smRes.status, 200);
    const smJson = await smRes.json();
    assert.ok(Array.isArray(smJson.frames));
  } finally {
    if (studio) await studio.close();
    await new Promise((resolve) => targetSrv.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
