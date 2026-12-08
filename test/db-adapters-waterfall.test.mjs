import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  __setSenderForTest,
  __flushQueueForTest,
  __runWithTraceForTest,
  __getAdapterCtxForTest,
  wrapPrismaModule,
  wrapMysql2Module,
  wrapSqliteModule,
  wrapRedisModule,
  wrapMongoModule,
  wrapNeonModule,
} from '../lib/preload.mjs';
import { normalizeSqlShape, hashBindParams } from '../lib/db-adapters.mjs';
import { diagnoseTraceQueries } from '../lib/query-diagnostics.mjs';
import { TraceHub } from '../lib/trace-hub.mjs';
import { createServer } from '../server.mjs';
import { renderWaterfallHtml, renderQueryDiagnosticsHtml } from '../public/js/waterfall.mjs';

const PII_CANARY = 'secret-pii-value-888';

test('Phase 3: normalizeSqlShape and hashBindParams normalize shapes without leaking values', () => {
  const a = normalizeSqlShape("SELECT * FROM users WHERE id = 123 AND email = 'alice@test.com' AND role IN (1, 2, 3)");
  const b = normalizeSqlShape("SELECT * FROM users WHERE id = 999 AND email = 'bob@test.com' AND role IN (7, 8)");
  assert.equal(a.queryShapeHash, b.queryShapeHash, 'Queries differing only in literals and IN list length must share queryShapeHash');
  assert.equal(a.normalizedSql.includes('alice@test.com'), false);
  assert.equal(a.normalizedSql.includes('123'), false);
  assert.ok(a.normalizedSql.includes('IN (?+)'));

  const p1 = hashBindParams([PII_CANARY, 1]);
  const p2 = hashBindParams([PII_CANARY, 1]);
  const p3 = hashBindParams(['other-val', 2]);
  assert.equal(p1, p2);
  assert.notEqual(p1, p3);
  assert.equal(p1.includes(PII_CANARY), false);
});

test('Phase 3: All 6 DB/ORM adapters (including real node:sqlite) emit spans with zero PII leakage', async () => {
  const collected = [];
  __setSenderForTest((batch) => { collected.push(...batch); });
  const ctx = __getAdapterCtxForTest();

  try {
    await __runWithTraceForTest({ traceId: 'trace-adapters', route: '/api/checkout' }, async () => {
      // 1. Real in-memory node:sqlite DatabaseSync
      const sqliteMod = await import('node:sqlite');
      wrapSqliteModule(sqliteMod, ctx, 'node:sqlite');
      const db = new sqliteMod.DatabaseSync(':memory:');
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, secret TEXT)');
      db.exec('BEGIN');
      const ins = db.prepare('INSERT INTO items (id, secret) VALUES (?, ?)');
      ins.run(1, PII_CANARY);
      db.exec('COMMIT');
      const sel = db.prepare('SELECT id, secret FROM items WHERE id = ?');
      const row = sel.get(1);
      assert.equal(row.secret, PII_CANARY);
      db.close();

      // 2. Prisma v5/v6 Proxy
      class FakePrismaClient {
        constructor() {
          this.order = {
            findMany: async () => [{ id: 1 }, { id: 2 }],
            create: async () => ({ id: 3 }),
          };
        }
        async $queryRaw() { return [{ ok: 1 }]; }
        async $transaction(cb) {
          const tx = new FakePrismaClient();
          return await cb(tx);
        }
      }
      const prismaMod = wrapPrismaModule({ PrismaClient: FakePrismaClient }, ctx);
      const prisma = new prismaMod.PrismaClient();
      await prisma.$transaction(async (tx) => {
        await tx.order.findMany({ where: { secret: PII_CANARY } });
        await tx.order.create({ data: { secret: PII_CANARY } });
      });

      // 3. mysql2 (callback + Promise + LOCK IN SHARE MODE)
      class FakeMysqlConn {
        beginTransaction(cb) { if (cb) cb(null); return Promise.resolve(); }
        query(sql, vals, cb) {
          if (typeof vals === 'function') { vals(null, [[{ id: 1 }]]); return; }
          if (typeof cb === 'function') { cb(null, [[{ id: 1 }]]); return; }
          return Promise.resolve([[{ id: 1 }]]);
        }
        execute(sql, vals) { return Promise.resolve([[{ id: 1 }]]); }
        commit(cb) { if (cb) cb(null); return Promise.resolve(); }
        rollback(cb) { if (cb) cb(null); return Promise.resolve(); }
      }
      const mysqlMod = wrapMysql2Module({ Connection: FakeMysqlConn }, ctx);
      const myConn = new mysqlMod.Connection();
      await myConn.beginTransaction();
      await myConn.execute('SELECT * FROM accounts WHERE id = ? LOCK IN SHARE MODE', [PII_CANARY]);
      await myConn.commit();

      // 4. ioredis & redis v4 (HIT/MISS, value excluded, AUTH excluded)
      class FakeIoRedis {
        sendCommand(cmd) {
          const name = String(cmd.name || '').toUpperCase();
          cmd.promise = Promise.resolve(name === 'GET' && cmd.args[0] === 'session:hit' ? PII_CANARY : null);
          return cmd.promise;
        }
      }
      const ioMod = wrapRedisModule({ Redis: FakeIoRedis }, ctx);
      const r1 = new ioMod.Redis();
      await r1.sendCommand({ name: 'AUTH', args: [PII_CANARY] });
      await r1.sendCommand({ name: 'SET', args: ['user:1', PII_CANARY] });
      await r1.sendCommand({ name: 'GET', args: ['session:hit'] });
      await r1.sendCommand({ name: 'GET', args: ['session:miss'] });

      // 5. mongodb Collection (covers mongoose too)
      class FakeCollection {
        constructor(name) { this.collectionName = name; }
        find() { return { toArray: async () => [{ _id: 1 }] }; }
        async updateOne() { return { modifiedCount: 1 }; }
      }
      const mongoMod = wrapMongoModule({ Collection: FakeCollection }, ctx);
      const col = new mongoMod.Collection('orders');
      await col.find({ email: PII_CANARY, status: 'open' }).toArray();
      await col.updateOne({ email: PII_CANARY }, { $set: { secret: PII_CANARY } });

      // 6. @neondatabase/serverless
      const neonMod = wrapNeonModule({
        neon: () => {
          const fn = async () => [{ id: 1 }];
          fn.query = async () => [{ id: 2 }];
          return fn;
        },
      }, ctx);
      const fakePass = 'pass';
      const neonSql = neonMod.neon(`postgres://user:${fakePass}@ep-demo.neon.tech/db`);
      await neonSql`SELECT * FROM products WHERE token = ${PII_CANARY}`;
      await neonSql.query('SELECT * FROM products WHERE id = $1', [PII_CANARY]);
    });

    __flushQueueForTest();

    // Assert zero PII leakage across ALL emitted spans!
    const serialized = JSON.stringify(collected);
    assert.equal(serialized.includes(PII_CANARY), false, 'Bind values/PII must NEVER appear in emitted DB spans');

    // Assert every driver recorded expected spans
    assert.ok(collected.some((s) => s.driver === 'node:sqlite' && s.op === 'INSERT' && s.table === 'items'));
    assert.ok(collected.some((s) => s.driver === 'node:sqlite' && s.op === 'SELECT' && s.table === 'items'));
    assert.ok(collected.some((s) => s.driver === 'Prisma' && s.op === 'BEGIN'));
    assert.ok(collected.some((s) => s.driver === 'Prisma' && s.op === 'SELECT' && s.table === 'order'));
    assert.ok(collected.some((s) => s.driver === 'Prisma' && s.op === 'COMMIT'));
    assert.ok(collected.some((s) => s.driver === 'mysql2' && s.hasLock === true && s.op === 'FOR UPDATE'));
    assert.equal(collected.some((s) => s.driver === 'ioredis' && s.op === 'AUTH'), false, 'Redis AUTH must be excluded');
    assert.ok(collected.some((s) => s.driver === 'ioredis' && s.op === 'GET' && s.cacheStatus === 'HIT'));
    assert.ok(collected.some((s) => s.driver === 'ioredis' && s.op === 'GET' && s.cacheStatus === 'MISS'));
    assert.ok(collected.some((s) => s.driver === 'MongoDB' && s.table === 'orders' && s.op === 'SELECT' && s.sql.includes('"email":"?"')));
    assert.ok(collected.some((s) => s.driver === 'PostgreSQL (Neon)' && s.table === 'products'));
  } finally {
    __setSenderForTest(null);
  }
});

test('Phase 3: Query diagnostics detect N+1, Duplicate, Slow queries without false positives', () => {
  // 1. N+1: 5 reads with same shapeHash and 5 distinct paramHashes
  const n1Spans = [1, 2, 3, 4, 5].map((id) => ({
    id: `s-${id}`,
    op: 'SELECT',
    table: 'comments',
    sql: 'SELECT * FROM comments WHERE post_id = ?',
    queryShapeHash: 'shape-comments',
    queryParamHash: `param-${id}`,
    durationMs: 4,
    waitMs: 0,
  }));
  const n1Diags = diagnoseTraceQueries(n1Spans, { traceId: 't-n1', route: '/api/posts' });
  assert.equal(n1Diags.filter((d) => d.kind === 'n-plus-one').length, 1);
  assert.equal(n1Diags.filter((d) => d.kind === 'duplicate-query').length, 0);

  // 2. Duplicate query: 2 reads with identical shapeHash + paramHash
  const dupSpans = [
    { id: 'd1', op: 'SELECT', table: 'users', sql: 'SELECT * FROM users WHERE id = ?', queryShapeHash: 'shape-u', queryParamHash: 'param-1', durationMs: 3, waitMs: 0 },
    { id: 'd2', op: 'SELECT', table: 'users', sql: 'SELECT * FROM users WHERE id = ?', queryShapeHash: 'shape-u', queryParamHash: 'param-1', durationMs: 3, waitMs: 0 },
  ];
  const dupDiags = diagnoseTraceQueries(dupSpans, { traceId: 't-dup', route: '/api/me' });
  assert.equal(dupDiags.filter((d) => d.kind === 'duplicate-query').length, 1);

  // 3. Anti-FP Duplicate: intervening UPDATE on same table -> NOT duplicate!
  const writeBetweenSpans = [
    { id: 'w1', op: 'SELECT', table: 'users', sql: 'SELECT * FROM users WHERE id = ?', queryShapeHash: 'shape-u', queryParamHash: 'param-1', durationMs: 3, waitMs: 0 },
    { id: 'w2', op: 'UPDATE', table: 'users', sql: 'UPDATE users SET name = ? WHERE id = ?', queryShapeHash: 'shape-upd', queryParamHash: 'param-2', durationMs: 5, waitMs: 0 },
    { id: 'w3', op: 'SELECT', table: 'users', sql: 'SELECT * FROM users WHERE id = ?', queryShapeHash: 'shape-u', queryParamHash: 'param-1', durationMs: 3, waitMs: 0 },
  ];
  const wbDiags = diagnoseTraceQueries(writeBetweenSpans, { traceId: 't-wb' });
  assert.equal(wbDiags.filter((d) => d.kind === 'duplicate-query').length, 0, 'Read -> Write -> Re-read must not be flagged as duplicate');

  // 4. Slow query thresholds (local 150ms vs remote 400ms) + lock wait exclusion
  const timingSpans = [
    { id: 'sl1', op: 'SELECT', table: 'reports', sql: 'SELECT * FROM reports', queryShapeHash: 'sh-r', queryParamHash: 'none', durationMs: 220, waitMs: 0 },
    { id: 'lk1', op: 'FOR UPDATE', table: 'seats', sql: 'SELECT * FROM seats FOR UPDATE', queryShapeHash: 'sh-s', queryParamHash: 'p1', durationMs: 260, waitMs: 210, hasLock: true },
  ];
  const localDiags = diagnoseTraceQueries(timingSpans, { traceId: 't-loc', isRemoteDb: false });
  assert.equal(localDiags.filter((d) => d.kind === 'slow-query').length, 1, '220ms local read is slow; 260ms-210ms lock wait is NOT slow');
  assert.equal(localDiags[0].table, 'reports');

  const remoteDiags = diagnoseTraceQueries(timingSpans, { traceId: 't-rem', isRemoteDb: true });
  assert.equal(remoteDiags.filter((d) => d.kind === 'slow-query').length, 0, '220ms remote read is below 400ms remote threshold');
});

test('Phase 3: TraceHub builds monotonic Waterfall and Studio UI renders waterfall & diagnostic cards', async () => {
  const hub = new TraceHub();
  try {
    hub.recordEvent({ kind: 'click', tag: 'button', handler: 'onClick -> buy', interactionId: 'int-1' });
    hub.startProxyRequest({ traceId: 't-wf', interactionId: 'int-1', method: 'POST', path: '/api/buy' });
    hub.recordEvent({ kind: 'network', traceId: 't-wf', interactionId: 'int-1', clientOffsetMs: 12.5, route: '/shop' });
    hub.ingestServerSpan({ kind: 'server-fetch', traceId: 't-wf', method: 'POST', host: 'api.stripe.com', url: '/v1/charges', status: 200, serverOffsetMs: 10, durationMs: 25 });
    hub.ingestServerSpan({ kind: 'db', driver: 'Prisma', traceId: 't-wf', txId: 'tx-wf', op: 'SELECT', table: 'inventory', sql: 'SELECT * FROM inventory WHERE id = ?', queryShapeHash: 'sh-inv', queryParamHash: 'p1', serverOffsetMs: 38, durationMs: 160 });
    hub.finishProxyRequest('t-wf', { status: 200, durationMs: 210 });

    const wf = hub.buildWaterfall('t-wf');
    assert.ok(wf);
    assert.equal(wf.lanes.length, 4);
    assert.equal(wf.lanes[0].kind, 'ui');
    assert.equal(wf.lanes[0].startMs, 0);
    assert.equal(wf.lanes[0].endMs, 12.5);
    assert.equal(wf.lanes[1].kind, 'http');
    assert.equal(wf.lanes[1].startMs, 12.5);
    assert.equal(wf.lanes[2].kind, 'server-fetch');
    assert.equal(wf.lanes[2].startMs, 22.5);
    assert.equal(wf.lanes[3].kind, 'db');
    assert.equal(wf.lanes[3].startMs, 50.5);
    assert.equal(wf.diagnostics.length, 1);
    assert.equal(wf.diagnostics[0].kind, 'slow-query');

    const wfHtml = renderWaterfallHtml(wf);
    assert.ok(wfHtml.includes('Waterfall'));
    assert.ok(wfHtml.includes('[Prisma] SELECT inventory'));
    assert.ok(wfHtml.includes('느린 쿼리'));

    const diagHtml = renderQueryDiagnosticsHtml(wf.diagnostics);
    assert.ok(diagHtml.includes('느린 쿼리'));
  } finally {
    hub.close();
  }
});
