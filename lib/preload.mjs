import http from 'node:http';
import crypto from 'node:crypto';
import Module from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';

const INGEST_URL = process.env.OPEN_VIEW_INGEST_URL || '';
const INGEST_TOKEN = process.env.OPEN_VIEW_TOKEN || '';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function parseIngestTarget(rawUrl) {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' || !LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
    return {
      hostname: u.hostname,
      port: Number(u.port || 80),
      path: u.pathname + u.search,
    };
  } catch {
    return null;
  }
}

const TARGET = parseIngestTarget(INGEST_URL);
const als = new AsyncLocalStorage();

let spanSeq = 0;
let droppedSpans = 0;

function sendSpan(span) {
  if (!TARGET || !span) return;
  try {
    // seq restores execution order when spans arrive out of order; dropped lets the Studio warn about lost spans.
    const body = JSON.stringify({ ...span, seq: ++spanSeq, dropped: droppedSpans });
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
    };
    if (INGEST_TOKEN) headers.Authorization = `Bearer ${INGEST_TOKEN}`;
    const req = http.request(
      {
        hostname: TARGET.hostname,
        port: TARGET.port,
        path: TARGET.path,
        method: 'POST',
        headers,
        // A dev server that is compiling can stall its event loop for seconds; a short timeout silently lost spans.
        timeout: 10000,
      },
      (res) => {
        res.resume();
      },
    );
    req.on('error', () => { droppedSpans += 1; });
    req.on('timeout', () => req.destroy());
    req.end(body);
  } catch {
    // Fail-open: never disturb target app.
  }
}

function classifySql(sqlText) {
  const clean = String(sqlText || '').replace(/\s+/g, ' ').trim();
  const hasLock = /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/i.test(clean);
  const kwMatch = /^(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|WITH)\b/i.exec(clean);
  const lead = kwMatch ? kwMatch[1].toUpperCase() : 'SQL';
  const op = hasLock ? 'FOR UPDATE' : lead === 'WITH' ? 'SELECT' : lead;
  const tblMatch =
    /\b(?:FROM|INTO|UPDATE)\s+(?:ONLY\s+)?(?:"?([a-zA-Z0-9_]+)"?\.)?"?([a-zA-Z0-9_]+)"?/i.exec(clean);
  const table = tblMatch ? tblMatch[2] : null;
  return { op, hasLock, table, sql: clean.slice(0, 260) };
}

function wrapPendingQuery(pq, sqlText, txMeta = null) {
  if (!pq || (typeof pq !== 'object' && typeof pq !== 'function')) return pq;
  const info = classifySql(sqlText);
  if (txMeta && (info.op === 'BEGIN' || info.op === 'COMMIT' || info.op === 'ROLLBACK')) {
    return pq;
  }
  const store = als.getStore();
  const effectiveTxId = txMeta?.txId || (!txMeta && store?.lastCommittedTxId ? store.lastCommittedTxId : null);
  const isOutsideTx = Boolean(!txMeta && store?.lastCommittedTxId);
  const traceId = txMeta?.traceId || store?.traceId || null;
  const route = txMeta?.route || store?.route || null;

  const start = performance.now();
  let recorded = false;
  const emitOnce = (errMsg = null, rowCount = null) => {
    if (recorded) return;
    recorded = true;
    sendSpan({
      kind: 'db',
      traceId,
      txId: effectiveTxId,
      route,
      op: info.op,
      sql: info.sql,
      table: info.table,
      hasLock: info.hasLock,
      isOutsideTx,
      rowCount,
      durationMs: Math.round((performance.now() - start) * 10) / 10,
      error: errMsg,
      lockCausalNote: info.hasLock ? 'SELECT ... FOR UPDATE 행 잠금 실행됨' : null,
    });
  };

  if (typeof pq.then === 'function' && !pq.__ovThenWrapped) {
    const origThen = pq.then.bind(pq);
    pq.__ovThenWrapped = true;
    pq.then = function (onFulfilled, onRejected) {
      return origThen(
        (res) => {
          const cnt = Array.isArray(res) ? res.length : typeof res?.count === 'number' ? res.count : null;
          emitOnce(null, cnt);
          return typeof onFulfilled === 'function' ? onFulfilled(res) : res;
        },
        (err) => {
          emitOnce(err?.message || String(err));
          if (typeof onRejected === 'function') return onRejected(err);
          throw err;
        },
      );
    };
  }
  return pq;
}

function wrapPostgresSqlInstance(sql, txMeta = null) {
  if (typeof sql !== 'function' || sql.__ovWrapped) return sql;

  const proxy = new Proxy(sql, {
    apply(target, thisArg, args) {
      const first = args[0];
      const sqlPreview =
        Array.isArray(first) && typeof first[0] === 'string'
          ? first.join(' ? ')
          : typeof first === 'string'
            ? first
            : 'sql`...`';
      const pq = Reflect.apply(target, thisArg, args);
      return wrapPendingQuery(pq, sqlPreview, txMeta);
    },
    get(target, prop, receiver) {
      if (prop === '__ovWrapped') return true;
      if (prop === 'unsafe' && typeof target.unsafe === 'function') {
        return function wrappedUnsafe(queryString, params, queryOptions) {
          const pq = target.unsafe.call(target, queryString, params, queryOptions);
          return wrapPendingQuery(pq, queryString, txMeta);
        };
      }
      if (prop === 'begin' && typeof target.begin === 'function') {
        return function wrappedBegin(optionsOrFn, maybeFn) {
          const hasOpts = typeof optionsOrFn !== 'function';
          const cb = hasOpts ? maybeFn : optionsOrFn;
          if (typeof cb !== 'function') {
            return target.begin.apply(target, arguments);
          }
          const store = als.getStore();
          const txId = crypto.randomUUID();
          const meta = { txId, traceId: store?.traceId || null, route: store?.route || null };
          const txStart = performance.now();
          sendSpan({ kind: 'db', ...meta, op: 'BEGIN', durationMs: 0.2 });

          let settledSpan = false;
          const wrappedCb = async (tx) => {
            const wrappedTx = wrapPostgresSqlInstance(tx, meta);
            return await cb(wrappedTx);
          };

          const p = hasOpts ? target.begin.call(target, optionsOrFn, wrappedCb) : target.begin.call(target, wrappedCb);
          if (p && typeof p.then === 'function') {
            return p.then(
              (out) => {
                if (!settledSpan) {
                  settledSpan = true;
                  sendSpan({
                    kind: 'db',
                    ...meta,
                    op: 'COMMIT',
                    durationMs: Math.round((performance.now() - txStart) * 10) / 10,
                  });
                  if (store) store.lastCommittedTxId = txId;
                }
                return out;
              },
              (err) => {
                if (!settledSpan) {
                  settledSpan = true;
                  sendSpan({
                    kind: 'db',
                    ...meta,
                    op: 'ROLLBACK',
                    error: err?.message || String(err),
                    durationMs: Math.round((performance.now() - txStart) * 10) / 10,
                  });
                }
                throw err;
              },
            );
          }
          return p;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  return proxy;
}

function wrapPostgresModule(mod) {
  if (typeof mod !== 'function' || mod.__ovModuleWrapped) return mod;
  const wrappedFactory = function (...args) {
    const client = mod.apply(this, args);
    return wrapPostgresSqlInstance(client);
  };
  Object.assign(wrappedFactory, mod);
  wrappedFactory.__ovModuleWrapped = true;
  return wrappedFactory;
}

function wrapWebpackPostgresChunk(loaded) {
  if (!loaded || typeof loaded !== 'object' || !loaded.modules || typeof loaded.modules !== 'object' || loaded.__ovChunkWrapped) {
    return loaded;
  }
  const pgIndexRe = /(?:^|[\\/])node_modules[\\/]postgres[\\/](?:cjs[\\/])?src[\\/]index\.js$/;
  for (const key of Object.keys(loaded.modules)) {
    if (!pgIndexRe.test(key) || typeof loaded.modules[key] !== 'function') continue;
    const origFactory = loaded.modules[key];
    loaded.modules[key] = function wrappedPostgresWebpackModule(moduleArg, exportsArg, webpackRequire) {
      let wrappedReq = webpackRequire;
      if (webpackRequire && typeof webpackRequire.d === 'function') {
        wrappedReq = new Proxy(webpackRequire, {
          get(t, prop, receiver) {
            if (prop === 'd') {
              return function wrappedWebpackD(exportsObj, definition) {
                if (definition && typeof definition.default === 'function') {
                  const origGetter = definition.default;
                  let cached = null;
                  definition = {
                    ...definition,
                    default: () => cached || (cached = wrapPostgresModule(origGetter())),
                  };
                }
                return t.d.call(t, exportsObj, definition);
              };
            }
            return Reflect.get(t, prop, receiver);
          },
        });
      }
      const res = origFactory.call(this, moduleArg, exportsArg, wrappedReq);
      if (moduleArg && typeof moduleArg.exports === 'function') {
        moduleArg.exports = wrapPostgresModule(moduleArg.exports);
      }
      return res;
    };
  }
  loaded.__ovChunkWrapped = true;
  return loaded;
}

function wrapPgModule(mod) {
  if (!mod || mod.__ovPgWrapped) return mod;
  const wrapProto = (Ctor) => {
    if (!Ctor?.prototype?.query || Ctor.prototype.query.__ovWrapped) return;
    const origQuery = Ctor.prototype.query;
    function wrappedQuery(configOrText, values, cb) {
      const sqlText = typeof configOrText === 'string' ? configOrText : configOrText?.text || '';
      const ret = origQuery.apply(this, arguments);
      if (ret && typeof ret.then === 'function') {
        return wrapPendingQuery(ret, sqlText, null);
      }
      return ret;
    }
    wrappedQuery.__ovWrapped = true;
    Ctor.prototype.query = wrappedQuery;
  };
  wrapProto(mod.Client);
  wrapProto(mod.Pool);
  mod.__ovPgWrapped = true;
  return mod;
}

function installHttpContextHook() {
  if (http.Server.prototype.emit.__ovAlsWrapped) return;
  const origEmit = http.Server.prototype.emit;
  http.Server.prototype.emit = function (event, req, res) {
    if (event === 'request' && req) {
      const rawTrace = req.headers?.['x-open-view-trace'];
      const traceId = Array.isArray(rawTrace) ? rawTrace[0] : rawTrace || null;
      const route = String(req.url || '/').split('?')[0];
      return als.run({ traceId, route, lastCommittedTxId: null }, () => origEmit.call(this, event, req, res));
    }
    return origEmit.apply(this, arguments);
  };
  http.Server.prototype.emit.__ovAlsWrapped = true;
}

function installModuleHook() {
  if (Module._load.__ovLoadWrapped) return;
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const loaded = origLoad.apply(this, arguments);
    if (!TARGET) return loaded;
    try {
      if (request === 'postgres' || /[\\/]node_modules[\\/]postgres[\\/]/.test(String(request))) {
        return wrapPostgresModule(loaded);
      }
      if (request === 'pg') {
        return wrapPgModule(loaded);
      }
      if (loaded && typeof loaded === 'object' && loaded.modules && typeof loaded.modules === 'object') {
        return wrapWebpackPostgresChunk(loaded);
      }
    } catch {
      // Never break module loading.
    }
    return loaded;
  };
  Module._load.__ovLoadWrapped = true;
}

export function __getAlsStoreForTest() {
  return als.getStore();
}

export function __runWithTraceForTest(ctx, fn) {
  return als.run(ctx, fn);
}

export { wrapPostgresSqlInstance, wrapWebpackPostgresChunk };

if (TARGET) {
  installHttpContextHook();
  installModuleHook();
}
