import crypto from 'node:crypto';

const PRISMA_OP_MAP = {
  findMany: 'SELECT',
  findFirst: 'SELECT',
  findFirstOrThrow: 'SELECT',
  findUnique: 'SELECT',
  findUniqueOrThrow: 'SELECT',
  count: 'SELECT',
  aggregate: 'SELECT',
  groupBy: 'SELECT',
  create: 'INSERT',
  createMany: 'INSERT',
  createManyAndReturn: 'INSERT',
  update: 'UPDATE',
  updateMany: 'UPDATE',
  upsert: 'UPDATE',
  delete: 'DELETE',
  deleteMany: 'DELETE',
};

const MONGO_OP_MAP = {
  find: 'SELECT',
  findOne: 'SELECT',
  countDocuments: 'SELECT',
  aggregate: 'SELECT',
  insertOne: 'INSERT',
  insertMany: 'INSERT',
  updateOne: 'UPDATE',
  updateMany: 'UPDATE',
  replaceOne: 'UPDATE',
  deleteOne: 'DELETE',
  deleteMany: 'DELETE',
};

const REDIS_SECRET_CMDS = new Set(['AUTH', 'ACL', 'HELLO', 'CONFIG']);
const REDIS_READ_CMDS = new Set(['GET', 'HGET', 'HGETALL', 'MGET', 'LRANGE', 'SMEMBERS', 'ZRANGE', 'EXISTS', 'TTL']);

export function normalizeSqlShape(sql) {
  const clean = String(sql || '')
    .replace(/--[^\r\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "'?'")
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\$\d+/g, '?')
    .replace(/\bIN\s*\(\s*(?:\?|'\?')(?:\s*,\s*(?:\?|'\?'))*\s*\)/gi, 'IN (?+)')
    .replace(/\s+/g, ' ')
    .trim();
  const queryShapeHash = crypto.createHash('sha256').update(clean.toLowerCase()).digest('hex').slice(0, 12);
  return { normalizedSql: clean.slice(0, 260), queryShapeHash };
}

function stableSerializeForHash(val, depth = 0) {
  if (val === null) return 'null';
  if (val === undefined) return 'undef';
  const t = typeof val;
  if (t === 'string') return `s:${val.length}:${val}`;
  if (t === 'number' || t === 'boolean' || t === 'bigint') return `${t[0]}:${String(val)}`;
  if (val instanceof Date) return `d:${val.getTime()}`;
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) return `b:${val.length}:${crypto.createHash('sha1').update(val).digest('hex').slice(0, 8)}`;
  if (depth >= 4) return 'deep';
  if (Array.isArray(val)) {
    return `[${val.slice(0, 50).map((x) => stableSerializeForHash(x, depth + 1)).join(',')}]`;
  }
  if (t === 'object') {
    const keys = Object.keys(val).sort().slice(0, 40);
    return `{${keys.map((k) => `${k}=${stableSerializeForHash(val[k], depth + 1)}`).join(',')}}`;
  }
  return t;
}

/**
 * Hashes bind parameters in-memory only; raw parameter values are NEVER serialized or emitted.
 */
export function hashBindParams(params) {
  if (params === null || params === undefined) return 'none';
  if (Array.isArray(params) && params.length === 0) return 'none';
  if (typeof params === 'object' && !Array.isArray(params) && !(params instanceof Date) && !Buffer.isBuffer(params) && Object.keys(params).length === 0) {
    return 'none';
  }
  const repr = stableSerializeForHash(params);
  return crypto.createHash('sha256').update(repr).digest('hex').slice(0, 12);
}

export function maskStructureKeys(obj, depth = 0) {
  if (obj === null || obj === undefined) return {};
  if (Array.isArray(obj)) {
    if (!obj.length) return [];
    return depth >= 2 ? ['?'] : [maskStructureKeys(obj[0], depth + 1)];
  }
  if (typeof obj !== 'object' || obj instanceof Date || Buffer.isBuffer(obj)) return '?';
  if (depth >= 2) return '{...}';
  const out = {};
  let count = 0;
  for (const k of Object.keys(obj).sort()) {
    if (count++ >= 20) break;
    const v = obj[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v)
      ? maskStructureKeys(v, depth + 1)
      : '?';
  }
  return out;
}

function getReqContext(ctx, txMeta = null) {
  const store = ctx.als?.getStore?.() || null;
  const effectiveTxId = txMeta?.txId || (!txMeta && store?.lastCommittedTxId ? store.lastCommittedTxId : null);
  const isOutsideTx = Boolean(!txMeta && store?.lastCommittedTxId);
  const traceId = txMeta?.traceId || store?.traceId || null;
  const route = txMeta?.route || store?.route || null;
  return { store, effectiveTxId, isOutsideTx, traceId, route };
}

function calcServerOffset(store, startMono) {
  return store?.reqStartMono !== undefined
    ? Math.max(0, Math.round((startMono - store.reqStartMono) * 10) / 10)
    : null;
}

function detectMysqlLock(sqlText) {
  return /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(String(sqlText || ''));
}

// ---------------------------------------------------------------------------
// 1. Prisma (@prisma/client) — Proxy on PrismaClient (compatible with v5 & v6)
// ---------------------------------------------------------------------------
function wrapPrismaDelegate(delegate, modelName, ctx, txMeta) {
  if (!delegate || (typeof delegate !== 'object' && typeof delegate !== 'function')) return delegate;
  return new Proxy(delegate, {
    get(target, prop, receiver) {
      const orig = Reflect.get(target, prop, receiver);
      const action = typeof prop === 'string' ? prop : '';
      const op = PRISMA_OP_MAP[action];
      if (!op || typeof orig !== 'function') {
        return typeof orig === 'function' ? orig.bind(target) : orig;
      }
      return function wrappedPrismaAction(...args) {
        const { store, effectiveTxId, isOutsideTx, traceId, route } = getReqContext(ctx, txMeta);
        const start = performance.now();
        const serverOffsetMs = calcServerOffset(store, start);
        const shapeObj = args[0] ? maskStructureKeys(args[0]) : {};
        const shapeSig = `prisma.${modelName}.${action}(${JSON.stringify(shapeObj)})`;
        const queryShapeHash = crypto.createHash('sha256').update(shapeSig).digest('hex').slice(0, 12);
        const queryParamHash = hashBindParams(args);
        const emit = (errMsg = null, res = null) => {
          ctx.sendSpan({
            kind: 'db',
            driver: 'Prisma',
            traceId,
            txId: effectiveTxId,
            route,
            op,
            table: modelName,
            sql: shapeSig.slice(0, 260),
            queryShapeHash,
            queryParamHash,
            hasLock: false,
            isOutsideTx,
            rowCount: ctx.extractRowCount ? ctx.extractRowCount(res) : null,
            serverOffsetMs,
            durationMs: Math.round((performance.now() - start) * 10) / 10,
            error: errMsg,
          });
        };
        try {
          const ret = orig.apply(target, args);
          if (ret && typeof ret.then === 'function') {
            return ret.then(
              (res) => { emit(null, res); return res; },
              (err) => { emit(err?.message || String(err)); throw err; },
            );
          }
          emit(null, ret);
          return ret;
        } catch (err) {
          emit(err?.message || String(err));
          throw err;
        }
      };
    },
  });
}

function wrapPrismaInstance(client, ctx, txMeta = null) {
  if (!client || typeof client !== 'object' || client.__ovPrismaWrapped) return client;
  const delegateCache = new Map();
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === '__ovPrismaWrapped') return true;
      const val = Reflect.get(target, prop, receiver);

      if (prop === '$transaction' && typeof val === 'function') {
        return function wrappedPrismaTransaction(arg, opts) {
          const store = ctx.als?.getStore?.() || null;
          const txId = crypto.randomUUID();
          const meta = { txId, traceId: store?.traceId || null, route: store?.route || null };
          const txStart = performance.now();
          ctx.sendSpan({
            kind: 'db',
            driver: 'Prisma',
            ...meta,
            op: 'BEGIN',
            sql: 'Prisma.$transaction BEGIN',
            serverOffsetMs: calcServerOffset(store, txStart),
            durationMs: 0.2,
          });
          const finish = (err) => {
            ctx.sendSpan({
              kind: 'db',
              driver: 'Prisma',
              ...meta,
              op: err ? 'ROLLBACK' : 'COMMIT',
              sql: err ? 'Prisma.$transaction ROLLBACK' : 'Prisma.$transaction COMMIT',
              error: err ? (err.message || String(err)) : null,
              serverOffsetMs: calcServerOffset(store, performance.now()),
              durationMs: Math.round((performance.now() - txStart) * 10) / 10,
            });
            if (!err && store) store.lastCommittedTxId = txId;
          };
          const nextArg = typeof arg === 'function'
            ? async (txClient) => await arg(wrapPrismaInstance(txClient, ctx, meta))
            : arg;
          const p = opts !== undefined ? val.call(target, nextArg, opts) : val.call(target, nextArg);
          if (p && typeof p.then === 'function') {
            return p.then(
              (res) => { finish(null); return res; },
              (err) => { finish(err); throw err; },
            );
          }
          finish(null);
          return p;
        };
      }

      if ((prop === '$queryRaw' || prop === '$executeRaw' || prop === '$queryRawUnsafe' || prop === '$executeRawUnsafe') && typeof val === 'function') {
        return function wrappedPrismaRaw(...args) {
          const first = args[0];
          const sqlText = Array.isArray(first) && typeof first[0] === 'string'
            ? first.join(' ? ')
            : typeof first === 'string'
              ? first
              : String(prop);
          const bindArgs = Array.isArray(first) ? args.slice(1) : args.slice(1);
          const info = ctx.classifySql(sqlText);
          const { normalizedSql, queryShapeHash } = normalizeSqlShape(sqlText);
          const queryParamHash = hashBindParams(bindArgs);
          const { store, effectiveTxId, isOutsideTx, traceId, route } = getReqContext(ctx, txMeta);
          const start = performance.now();
          const serverOffsetMs = calcServerOffset(store, start);
          const emit = (errMsg = null, res = null) => {
            ctx.sendSpan({
              kind: 'db',
              driver: 'Prisma',
              traceId,
              txId: effectiveTxId,
              route,
              op: info.op,
              sql: normalizedSql || info.sql,
              table: info.table,
              queryShapeHash,
              queryParamHash,
              hasLock: info.hasLock,
              isOutsideTx,
              rowCount: ctx.extractRowCount ? ctx.extractRowCount(res) : null,
              serverOffsetMs,
              durationMs: Math.round((performance.now() - start) * 10) / 10,
              error: errMsg,
            });
          };
          const ret = val.apply(target, args);
          if (ret && typeof ret.then === 'function') {
            return ret.then(
              (res) => { emit(null, res); return res; },
              (err) => { emit(err?.message || String(err)); throw err; },
            );
          }
          emit(null, ret);
          return ret;
        };
      }

      if (typeof prop === 'string' && !prop.startsWith('$') && !prop.startsWith('_') && val && typeof val === 'object') {
        const looksLikeModel = Object.keys(PRISMA_OP_MAP).some((m) => typeof val[m] === 'function');
        if (looksLikeModel) {
          if (!delegateCache.has(prop)) {
            delegateCache.set(prop, wrapPrismaDelegate(val, prop, ctx, txMeta));
          }
          return delegateCache.get(prop);
        }
      }
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

export function wrapPrismaModule(mod, ctx) {
  if (!mod || typeof mod !== 'object' || mod.__ovPrismaModWrapped) return mod;
  if (typeof mod.PrismaClient !== 'function') return mod;
  const OrigPrismaClient = mod.PrismaClient;
  const WrappedPrismaClient = new Proxy(OrigPrismaClient, {
    construct(Target, args, newTarget) {
      const inst = Reflect.construct(Target, args, newTarget);
      return wrapPrismaInstance(inst, ctx, null);
    },
  });
  try {
    const out = Object.assign(Object.create(Object.getPrototypeOf(mod)), mod, {
      PrismaClient: WrappedPrismaClient,
      __ovPrismaModWrapped: true,
    });
    return out;
  } catch {
    return { ...mod, PrismaClient: WrappedPrismaClient, __ovPrismaModWrapped: true };
  }
}

// ---------------------------------------------------------------------------
// 2. mysql2 & mysql2/promise
// ---------------------------------------------------------------------------
const mysqlConnTx = new WeakMap();

function wrapMysqlProto(Ctor, isConn, ctx) {
  if (!Ctor || !Ctor.prototype) return;

  const wrapExecMethod = (methodName) => {
    const orig = Ctor.prototype[methodName];
    if (typeof orig !== 'function' || orig.__ovMysqlWrapped) return;
    function wrappedMysqlExec(sqlOrOpts) {
      const sqlText = typeof sqlOrOpts === 'string' ? sqlOrOpts : (sqlOrOpts?.sql || '');
      const args = Array.from(arguments);
      let bindValues = null;
      if (typeof sqlOrOpts === 'object' && sqlOrOpts && sqlOrOpts.values !== undefined) {
        bindValues = sqlOrOpts.values;
      } else if (args.length >= 2 && typeof args[1] !== 'function') {
        bindValues = args[1];
      }

      const info = ctx.classifySql(sqlText);
      const hasLock = info.hasLock || detectMysqlLock(sqlText);
      const op = hasLock ? 'FOR UPDATE' : info.op;
      const { normalizedSql, queryShapeHash } = normalizeSqlShape(sqlText);
      const queryParamHash = hashBindParams(bindValues);
      const store = ctx.als?.getStore?.() || null;

      let txMeta = isConn ? mysqlConnTx.get(this) || null : null;
      let clearTx = false;
      let committed = false;
      if (isConn && op === 'BEGIN') {
        txMeta = { txId: crypto.randomUUID(), traceId: store?.traceId || null, route: store?.route || null, txStart: performance.now() };
        mysqlConnTx.set(this, txMeta);
      } else if (isConn && txMeta && (op === 'COMMIT' || op === 'ROLLBACK')) {
        clearTx = true;
        committed = op === 'COMMIT';
      }

      const { effectiveTxId, isOutsideTx, traceId, route } = getReqContext(ctx, txMeta);
      const start = performance.now();
      const serverOffsetMs = calcServerOffset(store, start);

      const emit = (err, res) => {
        const dur = clearTx && txMeta
          ? Math.round((performance.now() - txMeta.txStart) * 10) / 10
          : Math.round((performance.now() - start) * 10) / 10;
        const rows = Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res;
        ctx.sendSpan({
          kind: 'db',
          driver: 'mysql2',
          traceId,
          txId: effectiveTxId,
          route,
          op,
          sql: normalizedSql || info.sql,
          table: info.table,
          queryShapeHash,
          queryParamHash,
          hasLock,
          isOutsideTx,
          rowCount: err ? null : (ctx.extractRowCount ? ctx.extractRowCount(rows) : null),
          serverOffsetMs,
          durationMs: dur,
          error: err ? (err.message || String(err)) : null,
          lockCausalNote: hasLock ? 'MySQL 행 잠금 (FOR UPDATE / LOCK IN SHARE MODE) 실행됨' : null,
        });
        if (clearTx) {
          mysqlConnTx.delete(this);
          if (committed && !err && store && txMeta) store.lastCommittedTxId = txMeta.txId;
        }
      };

      const lastIdx = args.length - 1;
      if (lastIdx >= 1 && typeof args[lastIdx] === 'function') {
        const origCb = args[lastIdx];
        args[lastIdx] = function wrappedMysqlCb(err, rows) {
          emit(err, rows);
          return origCb.apply(this, arguments);
        };
        return orig.apply(this, args);
      }

      const ret = orig.apply(this, args);
      if (ret && typeof ret.then === 'function') {
        return ret.then(
          (res) => { emit(null, res); return res; },
          (err) => { emit(err, null); throw err; },
        );
      }
      return ret;
    }
    wrappedMysqlExec.__ovMysqlWrapped = true;
    Ctor.prototype[methodName] = wrappedMysqlExec;
  };

  wrapExecMethod('query');
  wrapExecMethod('execute');

  if (isConn) {
    const wrapTxMethod = (methodName, opName) => {
      const orig = Ctor.prototype[methodName];
      if (typeof orig !== 'function' || orig.__ovMysqlWrapped) return;
      function wrappedMysqlTx() {
        const args = Array.from(arguments);
        const store = ctx.als?.getStore?.() || null;
        let txMeta = mysqlConnTx.get(this) || null;
        if (opName === 'BEGIN') {
          txMeta = { txId: crypto.randomUUID(), traceId: store?.traceId || null, route: store?.route || null, txStart: performance.now() };
          mysqlConnTx.set(this, txMeta);
        }
        const start = performance.now();
        const serverOffsetMs = calcServerOffset(store, start);
        const emit = (err) => {
          ctx.sendSpan({
            kind: 'db',
            driver: 'mysql2',
            traceId: txMeta?.traceId || store?.traceId || null,
            txId: txMeta?.txId || null,
            route: txMeta?.route || store?.route || null,
            op: opName,
            sql: opName,
            serverOffsetMs,
            durationMs: opName !== 'BEGIN' && txMeta
              ? Math.round((performance.now() - txMeta.txStart) * 10) / 10
              : Math.round((performance.now() - start) * 10) / 10,
            error: err ? (err.message || String(err)) : null,
          });
          if (opName === 'COMMIT' || opName === 'ROLLBACK') {
            mysqlConnTx.delete(this);
            if (opName === 'COMMIT' && !err && store && txMeta) store.lastCommittedTxId = txMeta.txId;
          }
        };
        const lastIdx = args.length - 1;
        if (lastIdx >= 0 && typeof args[lastIdx] === 'function') {
          const origCb = args[lastIdx];
          args[lastIdx] = function (err) {
            emit(err);
            return origCb.apply(this, arguments);
          };
          return orig.apply(this, args);
        }
        const ret = orig.apply(this, args);
        if (ret && typeof ret.then === 'function') {
          return ret.then(
            (r) => { emit(null); return r; },
            (e) => { emit(e); throw e; },
          );
        }
        return ret;
      }
      wrappedMysqlTx.__ovMysqlWrapped = true;
      Ctor.prototype[methodName] = wrappedMysqlTx;
    };
    wrapTxMethod('beginTransaction', 'BEGIN');
    wrapTxMethod('commit', 'COMMIT');
    wrapTxMethod('rollback', 'ROLLBACK');
  }
}

export function wrapMysql2Module(mod, ctx) {
  if (!mod || mod.__ovMysqlModWrapped) return mod;
  wrapMysqlProto(mod.Connection, true, ctx);
  wrapMysqlProto(mod.Pool, false, ctx);
  wrapMysqlProto(mod.PromiseConnection, true, ctx);
  wrapMysqlProto(mod.PromisePool, false, ctx);
  if (mod.default && typeof mod.default === 'object') {
    wrapMysqlProto(mod.default.Connection, true, ctx);
    wrapMysqlProto(mod.default.Pool, false, ctx);
  }
  mod.__ovMysqlModWrapped = true;
  return mod;
}

// ---------------------------------------------------------------------------
// 3. better-sqlite3 & node:sqlite (DatabaseSync)
// ---------------------------------------------------------------------------
const sqliteDbTx = new WeakMap();

function wrapSqliteProto(Ctor, driverName, ctx) {
  if (!Ctor || !Ctor.prototype || Ctor.prototype.__ovSqliteWrapped) return;

  if (typeof Ctor.prototype.prepare === 'function') {
    const origPrepare = Ctor.prototype.prepare;
    Ctor.prototype.prepare = function wrappedSqlitePrepare(sqlText) {
      const stmt = origPrepare.apply(this, arguments);
      if (!stmt || typeof stmt !== 'object') return stmt;
      const dbRef = this;
      const info = ctx.classifySql(sqlText);
      const { normalizedSql, queryShapeHash } = normalizeSqlShape(sqlText);

      for (const fnName of ['run', 'get', 'all']) {
        if (typeof stmt[fnName] !== 'function' || stmt[fnName].__ovSqliteStmt) continue;
        const origFn = stmt[fnName];
        const wrappedFn = function (...args) {
          const txMeta = sqliteDbTx.get(dbRef) || null;
          const { store, effectiveTxId, isOutsideTx, traceId, route } = getReqContext(ctx, txMeta);
          const start = performance.now();
          const serverOffsetMs = calcServerOffset(store, start);
          const queryParamHash = hashBindParams(args);
          try {
            const res = origFn.apply(this, args);
            const rowCount = Array.isArray(res) ? res.length : (typeof res?.changes === 'number' ? res.changes : (res ? 1 : 0));
            ctx.sendSpan({
              kind: 'db',
              driver: driverName,
              traceId,
              txId: effectiveTxId,
              route,
              op: info.op,
              sql: normalizedSql || info.sql,
              table: info.table,
              queryShapeHash,
              queryParamHash,
              hasLock: info.hasLock,
              isOutsideTx,
              rowCount,
              serverOffsetMs,
              durationMs: Math.round((performance.now() - start) * 10) / 10,
            });
            return res;
          } catch (err) {
            ctx.sendSpan({
              kind: 'db',
              driver: driverName,
              traceId,
              txId: effectiveTxId,
              route,
              op: info.op,
              sql: normalizedSql || info.sql,
              table: info.table,
              queryShapeHash,
              queryParamHash,
              hasLock: info.hasLock,
              isOutsideTx,
              serverOffsetMs,
              durationMs: Math.round((performance.now() - start) * 10) / 10,
              error: err?.message || String(err),
            });
            throw err;
          }
        };
        wrappedFn.__ovSqliteStmt = true;
        stmt[fnName] = wrappedFn;
      }
      return stmt;
    };
  }

  if (typeof Ctor.prototype.exec === 'function') {
    const origExec = Ctor.prototype.exec;
    Ctor.prototype.exec = function wrappedSqliteExec(sqlText) {
      const info = ctx.classifySql(sqlText);
      const store = ctx.als?.getStore?.() || null;
      let txMeta = sqliteDbTx.get(this) || null;
      let closingTx = false;
      if (info.op === 'BEGIN') {
        txMeta = { txId: crypto.randomUUID(), traceId: store?.traceId || null, route: store?.route || null, txStart: performance.now() };
        sqliteDbTx.set(this, txMeta);
      } else if (txMeta && (info.op === 'COMMIT' || info.op === 'ROLLBACK')) {
        closingTx = true;
      }
      const { effectiveTxId, isOutsideTx, traceId, route } = getReqContext(ctx, txMeta);
      const { normalizedSql, queryShapeHash } = normalizeSqlShape(sqlText);
      const start = performance.now();
      const serverOffsetMs = calcServerOffset(store, start);
      try {
        const res = origExec.apply(this, arguments);
        ctx.sendSpan({
          kind: 'db',
          driver: driverName,
          traceId,
          txId: effectiveTxId,
          route,
          op: info.op,
          sql: normalizedSql || info.sql,
          table: info.table,
          queryShapeHash,
          queryParamHash: 'none',
          hasLock: info.hasLock,
          isOutsideTx,
          serverOffsetMs,
          durationMs: closingTx && txMeta
            ? Math.round((performance.now() - txMeta.txStart) * 10) / 10
            : Math.round((performance.now() - start) * 10) / 10,
        });
        if (closingTx) {
          sqliteDbTx.delete(this);
          if (info.op === 'COMMIT' && store && txMeta) store.lastCommittedTxId = txMeta.txId;
        }
        return res;
      } catch (err) {
        ctx.sendSpan({
          kind: 'db',
          driver: driverName,
          traceId,
          txId: effectiveTxId,
          route,
          op: info.op,
          sql: normalizedSql || info.sql,
          table: info.table,
          queryShapeHash,
          queryParamHash: 'none',
          isOutsideTx,
          serverOffsetMs,
          durationMs: Math.round((performance.now() - start) * 10) / 10,
          error: err?.message || String(err),
        });
        if (closingTx) sqliteDbTx.delete(this);
        throw err;
      }
    };
  }

  if (typeof Ctor.prototype.transaction === 'function') {
    const origTx = Ctor.prototype.transaction;
    Ctor.prototype.transaction = function wrappedSqliteTransaction(fn) {
      const dbRef = this;
      const wrappedBody = function (...args) {
        const store = ctx.als?.getStore?.() || null;
        const meta = { txId: crypto.randomUUID(), traceId: store?.traceId || null, route: store?.route || null, txStart: performance.now() };
        sqliteDbTx.set(dbRef, meta);
        ctx.sendSpan({ kind: 'db', driver: driverName, ...meta, op: 'BEGIN', sql: 'BEGIN', serverOffsetMs: calcServerOffset(store, meta.txStart), durationMs: 0.1 });
        try {
          const out = fn.apply(this, args);
          ctx.sendSpan({ kind: 'db', driver: driverName, ...meta, op: 'COMMIT', sql: 'COMMIT', serverOffsetMs: calcServerOffset(store, performance.now()), durationMs: Math.round((performance.now() - meta.txStart) * 10) / 10 });
          sqliteDbTx.delete(dbRef);
          if (store) store.lastCommittedTxId = meta.txId;
          return out;
        } catch (err) {
          ctx.sendSpan({ kind: 'db', driver: driverName, ...meta, op: 'ROLLBACK', sql: 'ROLLBACK', error: err?.message || String(err), serverOffsetMs: calcServerOffset(store, performance.now()), durationMs: Math.round((performance.now() - meta.txStart) * 10) / 10 });
          sqliteDbTx.delete(dbRef);
          throw err;
        }
      };
      return origTx.call(this, wrappedBody);
    };
  }

  Ctor.prototype.__ovSqliteWrapped = true;
}

export function wrapSqliteModule(mod, ctx, driverName = 'sqlite') {
  if (!mod) return mod;
  if (typeof mod === 'function' && mod.prototype) {
    wrapSqliteProto(mod, driverName, ctx);
  } else if (typeof mod === 'object') {
    if (typeof mod.DatabaseSync === 'function') wrapSqliteProto(mod.DatabaseSync, 'node:sqlite', ctx);
    if (typeof mod.Database === 'function') wrapSqliteProto(mod.Database, driverName, ctx);
    if (typeof mod.default === 'function') wrapSqliteProto(mod.default, driverName, ctx);
  }
  return mod;
}

// ---------------------------------------------------------------------------
// 4. ioredis & redis v4 (command + key only; NEVER values or AUTH secrets)
// ---------------------------------------------------------------------------
function safeRedisKey(cmdName, rawKey) {
  if (REDIS_SECRET_CMDS.has(cmdName)) return null;
  if (rawKey === null || rawKey === undefined) return null;
  const s = String(rawKey).replace(/[\r\n\t]+/g, ' ').trim();
  return s ? s.slice(0, 80) : null;
}

function normalizeRedisKeyPattern(key) {
  if (!key) return '';
  return key.replace(/\b\d+\b/g, '?').replace(/[0-9a-f]{8,}/gi, '?');
}

export function wrapRedisModule(mod, ctx) {
  if (!mod || mod.__ovRedisWrapped) return mod;

  const patchSendCommandProto = (Ctor, driverName) => {
    if (!Ctor?.prototype?.sendCommand || Ctor.prototype.sendCommand.__ovRedisCmd) return;
    const origSend = Ctor.prototype.sendCommand;
    function wrappedSendCommand(command) {
      let cmdName = '';
      let rawKey = null;
      if (Array.isArray(command)) {
        cmdName = String(command[0] || '').toUpperCase();
        rawKey = command[1];
      } else if (command && typeof command === 'object') {
        cmdName = String(command.name || '').toUpperCase();
        rawKey = Array.isArray(command.args) ? command.args[0] : null;
      }
      if (!cmdName || REDIS_SECRET_CMDS.has(cmdName)) {
        return origSend.apply(this, arguments);
      }
      const key = safeRedisKey(cmdName, rawKey);
      const shapeSig = `redis:${cmdName}:${normalizeRedisKeyPattern(key)}`;
      const queryShapeHash = crypto.createHash('sha256').update(shapeSig).digest('hex').slice(0, 12);
      const queryParamHash = hashBindParams(key ? [key] : []);
      const store = ctx.als?.getStore?.() || null;
      const start = performance.now();
      const serverOffsetMs = calcServerOffset(store, start);

      const emit = (err, res) => {
        const isRead = REDIS_READ_CMDS.has(cmdName);
        const cacheStatus = isRead && !err ? (res === null || res === undefined ? 'MISS' : 'HIT') : null;
        ctx.sendSpan({
          kind: 'db',
          driver: driverName,
          traceId: store?.traceId || null,
          txId: null,
          route: store?.route || null,
          op: cmdName,
          table: key,
          sql: `${cmdName}${key ? ' ' + key : ''}${cacheStatus ? ` [${cacheStatus}]` : ''}`,
          queryShapeHash,
          queryParamHash,
          cacheStatus,
          hasLock: false,
          isOutsideTx: false,
          serverOffsetMs,
          durationMs: Math.round((performance.now() - start) * 10) / 10,
          error: err ? (err.message || String(err)) : null,
        });
      };

      const ret = origSend.apply(this, arguments);
      // ioredis Command has `.promise` or `ret` itself is a Promise
      const targetPromise = ret && typeof ret.then === 'function'
        ? ret
        : (command && command.promise && typeof command.promise.then === 'function' ? command.promise : null);
      if (targetPromise) {
        targetPromise.then(
          (res) => emit(null, res),
          (err) => emit(err, null),
        );
      }
      return ret;
    }
    wrappedSendCommand.__ovRedisCmd = true;
    Ctor.prototype.sendCommand = wrappedSendCommand;
  };

  if (typeof mod === 'function') patchSendCommandProto(mod, 'ioredis');
  if (typeof mod.Redis === 'function') patchSendCommandProto(mod.Redis, 'ioredis');
  if (typeof mod.default === 'function') patchSendCommandProto(mod.default, 'ioredis');

  // redis v4 createClient wrapper
  if (typeof mod.createClient === 'function' && !mod.createClient.__ovRedisCreate) {
    const origCreate = mod.createClient;
    const wrappedCreate = function (...args) {
      const client = origCreate.apply(this, args);
      if (client && typeof client.sendCommand === 'function' && !client.sendCommand.__ovRedisCmd) {
        const origSc = client.sendCommand.bind(client);
        const wrappedSc = function (cmdArgs) {
          const arr = Array.isArray(cmdArgs) ? cmdArgs : [];
          const cmdName = String(arr[0] || '').toUpperCase();
          if (!cmdName || REDIS_SECRET_CMDS.has(cmdName)) return origSc.apply(this, arguments);
          const key = safeRedisKey(cmdName, arr[1]);
          const shapeSig = `redis:${cmdName}:${normalizeRedisKeyPattern(key)}`;
          const queryShapeHash = crypto.createHash('sha256').update(shapeSig).digest('hex').slice(0, 12);
          const queryParamHash = hashBindParams(key ? [key] : []);
          const store = ctx.als?.getStore?.() || null;
          const start = performance.now();
          const serverOffsetMs = calcServerOffset(store, start);
          const emit = (err, res) => {
            const isRead = REDIS_READ_CMDS.has(cmdName);
            const cacheStatus = isRead && !err ? (res === null || res === undefined ? 'MISS' : 'HIT') : null;
            ctx.sendSpan({
              kind: 'db',
              driver: 'redis',
              traceId: store?.traceId || null,
              txId: null,
              route: store?.route || null,
              op: cmdName,
              table: key,
              sql: `${cmdName}${key ? ' ' + key : ''}${cacheStatus ? ` [${cacheStatus}]` : ''}`,
              queryShapeHash,
              queryParamHash,
              cacheStatus,
              serverOffsetMs,
              durationMs: Math.round((performance.now() - start) * 10) / 10,
              error: err ? (err.message || String(err)) : null,
            });
          };
          const p = origSc.apply(this, arguments);
          if (p && typeof p.then === 'function') {
            return p.then((r) => { emit(null, r); return r; }, (e) => { emit(e, null); throw e; });
          }
          return p;
        };
        wrappedSc.__ovRedisCmd = true;
        client.sendCommand = wrappedSc;
      }
      return client;
    };
    wrappedCreate.__ovRedisCreate = true;
    try {
      mod.createClient = wrappedCreate;
    } catch {
      return { ...mod, createClient: wrappedCreate, __ovRedisWrapped: true };
    }
  }

  try { mod.__ovRedisWrapped = true; } catch {}
  return mod;
}

// ---------------------------------------------------------------------------
// 5. mongodb (covers mongoose automatically via Collection.prototype)
// ---------------------------------------------------------------------------
const mongoSessionTx = new WeakMap();

export function wrapMongoModule(mod, ctx) {
  if (!mod || mod.__ovMongoWrapped) return mod;
  const Collection = mod.Collection || mod.default?.Collection;
  if (!Collection || !Collection.prototype) return mod;

  for (const [methodName, op] of Object.entries(MONGO_OP_MAP)) {
    const orig = Collection.prototype[methodName];
    if (typeof orig !== 'function' || orig.__ovMongoMethod) continue;

    function wrappedMongoMethod(...args) {
      const collName = String(this?.collectionName || this?.s?.namespace?.collection || 'collection');
      const filterArg = args[0];
      const optsArg = methodName === 'updateOne' || methodName === 'updateMany' || methodName === 'replaceOne' ? args[2] : args[1];
      const session = optsArg?.session || null;
      let txMeta = null;
      if (session) {
        txMeta = mongoSessionTx.get(session) || null;
        if (!txMeta && session.inTransaction?.()) {
          const store0 = ctx.als?.getStore?.() || null;
          txMeta = { txId: crypto.randomUUID(), traceId: store0?.traceId || null, route: store0?.route || null };
          mongoSessionTx.set(session, txMeta);
        }
      }

      const { store, effectiveTxId, isOutsideTx, traceId, route } = getReqContext(ctx, txMeta);
      const shapeSkeleton = maskStructureKeys(filterArg);
      const shapeSig = `mongo.${collName}.${methodName}(${JSON.stringify(shapeSkeleton)})`;
      const queryShapeHash = crypto.createHash('sha256').update(shapeSig).digest('hex').slice(0, 12);
      const queryParamHash = hashBindParams(filterArg);
      const start = performance.now();
      const serverOffsetMs = calcServerOffset(store, start);

      const emit = (err, res) => {
        const rowCount = Array.isArray(res)
          ? res.length
          : typeof res?.modifiedCount === 'number'
            ? res.modifiedCount
            : typeof res?.insertedCount === 'number'
              ? res.insertedCount
              : typeof res?.deletedCount === 'number'
                ? res.deletedCount
                : (res ? 1 : 0);
        ctx.sendSpan({
          kind: 'db',
          driver: 'MongoDB',
          traceId,
          txId: effectiveTxId,
          route,
          op,
          table: collName,
          sql: shapeSig.slice(0, 260),
          queryShapeHash,
          queryParamHash,
          hasLock: false,
          isOutsideTx,
          rowCount: err ? null : rowCount,
          serverOffsetMs,
          durationMs: Math.round((performance.now() - start) * 10) / 10,
          error: err ? (err.message || String(err)) : null,
        });
      };

      const ret = orig.apply(this, args);
      if (ret && typeof ret.then === 'function') {
        return ret.then(
          (res) => { emit(null, res); return res; },
          (err) => { emit(err, null); throw err; },
        );
      }
      // Cursor (find / aggregate)
      if (ret && typeof ret === 'object' && typeof ret.toArray === 'function' && !ret.__ovCursorWrapped) {
        ret.__ovCursorWrapped = true;
        const origToArray = ret.toArray.bind(ret);
        ret.toArray = function () {
          return origToArray().then(
            (docs) => { emit(null, docs); return docs; },
            (err) => { emit(err, null); throw err; },
          );
        };
      }
      return ret;
    }
    wrappedMongoMethod.__ovMongoMethod = true;
    Collection.prototype[methodName] = wrappedMongoMethod;
  }

  try { mod.__ovMongoWrapped = true; } catch {}
  return mod;
}

// ---------------------------------------------------------------------------
// 6. @neondatabase/serverless (HTTP neon() + WebSocket Pool/Client)
// ---------------------------------------------------------------------------
export function wrapNeonModule(mod, ctx) {
  if (!mod || mod.__ovNeonWrapped) return mod;
  const out = { ...mod };

  if (typeof mod.neon === 'function') {
    const origNeon = mod.neon;
    out.neon = function wrappedNeonFactory(...factoryArgs) {
      const sqlFn = origNeon.apply(this, factoryArgs);
      if (typeof sqlFn !== 'function' || sqlFn.__ovNeonFn) return sqlFn;

      const instrumentCall = (sqlText, bindParams, invoke) => {
        const info = ctx.classifySql(sqlText);
        const { normalizedSql, queryShapeHash } = normalizeSqlShape(sqlText);
        const queryParamHash = hashBindParams(bindParams);
        const { store, effectiveTxId, isOutsideTx, traceId, route } = getReqContext(ctx, null);
        const start = performance.now();
        const serverOffsetMs = calcServerOffset(store, start);
        const emit = (err, res) => {
          ctx.sendSpan({
            kind: 'db',
            driver: 'PostgreSQL (Neon)',
            traceId,
            txId: effectiveTxId,
            route,
            op: info.op,
            sql: normalizedSql || info.sql,
            table: info.table,
            queryShapeHash,
            queryParamHash,
            hasLock: info.hasLock,
            isOutsideTx,
            rowCount: err ? null : (ctx.extractRowCount ? ctx.extractRowCount(res) : null),
            serverOffsetMs,
            durationMs: Math.round((performance.now() - start) * 10) / 10,
            error: err ? (err.message || String(err)) : null,
          });
        };
        const ret = invoke();
        if (ret && typeof ret.then === 'function') {
          return ret.then(
            (res) => { emit(null, res); return res; },
            (err) => { emit(err, null); throw err; },
          );
        }
        emit(null, ret);
        return ret;
      };

      const proxy = new Proxy(sqlFn, {
        apply(target, thisArg, args) {
          const first = args[0];
          const sqlText = Array.isArray(first) && typeof first[0] === 'string'
            ? first.join(' ? ')
            : typeof first === 'string'
              ? first
              : 'neon`...`';
          const bindParams = Array.isArray(first) ? args.slice(1) : (Array.isArray(args[1]) ? args[1] : []);
          return instrumentCall(sqlText, bindParams, () => Reflect.apply(target, thisArg, args));
        },
        get(target, prop, receiver) {
          if (prop === '__ovNeonFn') return true;
          if (prop === 'query' && typeof target.query === 'function') {
            return function wrappedNeonQuery(text, params, opts) {
              return instrumentCall(String(text || ''), params || [], () => target.query.call(target, text, params, opts));
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      return proxy;
    };
  }

  if (typeof ctx.wrapPgModule === 'function' && (mod.Client || mod.Pool)) {
    ctx.wrapPgModule(mod);
  }
  out.__ovNeonWrapped = true;
  return out;
}
