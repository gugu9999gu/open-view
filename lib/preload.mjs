import http from 'node:http';
import crypto from 'node:crypto';
import Module from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  normalizeSqlShape,
  hashBindParams,
  wrapPrismaModule,
  wrapMysql2Module,
  wrapSqliteModule,
  wrapRedisModule,
  wrapMongoModule,
  wrapNeonModule,
} from './db-adapters.mjs';

const INGEST_URL = process.env.OPEN_VIEW_INGEST_URL || '';
const INGEST_TOKEN = process.env.OPEN_VIEW_TOKEN || '';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const MAX_QUEUE_SPANS = 256;
const BATCH_MAX = 32;
const BATCH_DELAY_MS = 12;
const MAX_OBSERVED_ENV_KEYS = 500;
const IGNORED_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'PROGRAMDATA', 'COMPUTERNAME', 'USERNAME', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'PWD', 'OLDPWD', 'SHELL', 'TERM', 'LANG', 'LC_ALL',
  'TZ', 'CI', 'COLORTERM', 'FORCE_COLOR', 'NO_COLOR', 'DEBUG', 'HOSTNAME', 'PORT', 'HOST',
]);

function parseIngestTarget(rawUrl) {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' || !LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
    return {
      origin: u.origin,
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
const pgClientTx = new WeakMap();
const keepAliveAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 4,
  maxFreeSockets: 2,
  timeout: 15_000,
});

let spanSeq = 0;
let droppedSpans = 0;
const spanQueue = [];
let flushTimer = null;
let customSenderForTest = null;

function dispatchBatch(batch) {
  if (!batch.length) return;
  if (customSenderForTest) {
    try { customSenderForTest(batch); } catch {}
    return;
  }
  if (!TARGET) return;
  try {
    const payload = batch.length === 1 ? batch[0] : { spans: batch };
    const body = JSON.stringify(payload);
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
        agent: keepAliveAgent,
        timeout: 10000,
      },
      (res) => {
        res.resume();
      },
    );
    req.on('socket', (s) => {
      if (typeof s.unref === 'function') s.unref();
    });
    req.on('error', () => { droppedSpans += batch.length; });
    req.on('timeout', () => req.destroy());
    req.end(body);
  } catch {
    // Fail-open: never disturb target app.
  }
}

function flushSpanQueue() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  while (spanQueue.length > 0) {
    const batch = spanQueue.splice(0, BATCH_MAX);
    dispatchBatch(batch);
  }
}

function sendSpan(span) {
  if ((!TARGET && !customSenderForTest) || !span) return;
  try {
    if (spanQueue.length >= MAX_QUEUE_SPANS) {
      droppedSpans += 1;
      return;
    }
    const store = als.getStore();
    const serverOffsetMs =
      span.serverOffsetMs !== undefined
        ? span.serverOffsetMs
        : store?.reqStartMono !== undefined
          ? Math.max(0, Math.round((performance.now() - store.reqStartMono) * 10) / 10)
          : null;
    spanQueue.push({
      ...span,
      ...(serverOffsetMs !== null ? { serverOffsetMs } : {}),
      seq: ++spanSeq,
      dropped: droppedSpans,
    });
    if (spanQueue.length >= BATCH_MAX) {
      flushSpanQueue();
    } else if (!flushTimer) {
      flushTimer = setTimeout(flushSpanQueue, BATCH_DELAY_MS);
      if (typeof flushTimer.unref === 'function') flushTimer.unref();
    }
  } catch {
    // Fail-open: never disturb target app.
  }
}

function classifySql(sqlText) {
  const clean = String(sqlText || '').replace(/\s+/g, ' ').trim();
  const hasLock = /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/i.test(clean);
  const kwMatch = /^(SELECT|INSERT|UPDATE|DELETE|BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|WITH)\b/i.exec(clean);
  let lead = kwMatch ? kwMatch[1].toUpperCase() : 'SQL';
  if (lead.startsWith('START')) lead = 'BEGIN';
  const op = hasLock ? 'FOR UPDATE' : lead === 'WITH' ? 'SELECT' : lead;
  const tblMatch =
    /\b(?:FROM|INTO|UPDATE)\s+(?:ONLY\s+)?(?:"?([a-zA-Z0-9_]+)"?\.)?"?([a-zA-Z0-9_]+)"?/i.exec(clean);
  const table = tblMatch ? tblMatch[2] : null;
  return { op, hasLock, table, sql: clean.slice(0, 260) };
}

function extractRowCount(res) {
  if (Array.isArray(res)) return res.length;
  if (typeof res?.rowCount === 'number') return res.rowCount;
  if (Array.isArray(res?.rows)) return res.rows.length;
  if (typeof res?.count === 'number') return res.count;
  return null;
}

function wrapPendingQuery(pq, sqlText, txMeta = null, opts = {}) {
  if (!pq || (typeof pq !== 'object' && typeof pq !== 'function')) return pq;
  const info = classifySql(sqlText);
  if (txMeta && !opts.allowTxControl && (info.op === 'BEGIN' || info.op === 'COMMIT' || info.op === 'ROLLBACK')) {
    return pq;
  }
  const { normalizedSql, queryShapeHash } = normalizeSqlShape(sqlText);
  const queryParamHash = opts.queryParamHash || hashBindParams(opts.bindParams);
  const store = als.getStore();
  const effectiveTxId = txMeta?.txId || (!txMeta && store?.lastCommittedTxId ? store.lastCommittedTxId : null);
  const isOutsideTx = Boolean(!txMeta && store?.lastCommittedTxId);
  const traceId = txMeta?.traceId || store?.traceId || null;
  const route = txMeta?.route || store?.route || null;

  const start = performance.now();
  const serverOffsetMs = store?.reqStartMono !== undefined ? Math.max(0, Math.round((start - store.reqStartMono) * 10) / 10) : null;
  let recorded = false;
  const emitOnce = (errMsg = null, rowCount = null) => {
    if (recorded) return;
    recorded = true;
    sendSpan({
      kind: 'db',
      driver: opts.driver || 'postgres',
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
      error: errMsg,
      lockCausalNote: info.hasLock ? 'SELECT ... FOR UPDATE 행 잠금 실행됨' : null,
    });
    if (typeof opts.onSettled === 'function') {
      try { opts.onSettled(errMsg); } catch {}
    }
  };

  if (Object.getPrototypeOf(pq) === Promise.prototype) {
    return pq.then(
      (res) => {
        emitOnce(null, extractRowCount(res));
        return res;
      },
      (err) => {
        emitOnce(err?.message || String(err));
        throw err;
      },
    );
  }

  if (typeof pq.then === 'function' && !pq.__ovThenWrapped) {
    const origThen = pq.then.bind(pq);
    pq.__ovThenWrapped = true;
    pq.then = function (onFulfilled, onRejected) {
      return origThen(
        (res) => {
          emitOnce(null, extractRowCount(res));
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
      const bindParams = Array.isArray(first) ? args.slice(1) : [];
      const pq = Reflect.apply(target, thisArg, args);
      return wrapPendingQuery(pq, sqlPreview, txMeta, { bindParams, driver: 'postgres' });
    },
    get(target, prop, receiver) {
      if (prop === '__ovWrapped') return true;
      if (prop === 'unsafe' && typeof target.unsafe === 'function') {
        return function wrappedUnsafe(queryString, params, queryOptions) {
          const pq = target.unsafe.call(target, queryString, params, queryOptions);
          return wrapPendingQuery(pq, queryString, txMeta, { bindParams: params, driver: 'postgres' });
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
  const wrapProto = (Ctor, isClient) => {
    if (!Ctor?.prototype?.query || Ctor.prototype.query.__ovWrapped) return;
    const origQuery = Ctor.prototype.query;
    function wrappedQuery(configOrText) {
      const sqlText = typeof configOrText === 'string' ? configOrText : configOrText?.text || '';
      const args = Array.from(arguments);
      let bindParams = null;
      if (typeof configOrText === 'object' && configOrText && Array.isArray(configOrText.values)) {
        bindParams = configOrText.values;
      } else if (args.length >= 2 && Array.isArray(args[1])) {
        bindParams = args[1];
      }
      const info = classifySql(sqlText);
      const { normalizedSql, queryShapeHash } = normalizeSqlShape(sqlText);
      const queryParamHash = hashBindParams(bindParams);
      const store = als.getStore();
      let txMeta = isClient ? pgClientTx.get(this) || null : null;
      let clearTxOnFinish = false;
      let markCommittedOnSuccess = false;

      if (isClient && info.op === 'BEGIN') {
        txMeta = {
          txId: crypto.randomUUID(),
          traceId: store?.traceId || null,
          route: store?.route || null,
          txStart: performance.now(),
        };
        pgClientTx.set(this, txMeta);
      } else if (isClient && txMeta && (info.op === 'COMMIT' || info.op === 'ROLLBACK')) {
        clearTxOnFinish = true;
        markCommittedOnSuccess = info.op === 'COMMIT';
      }

      const start = performance.now();
      const serverOffsetMs = store?.reqStartMono !== undefined ? Math.max(0, Math.round((start - store.reqStartMono) * 10) / 10) : null;
      const onSettled = (errMsg) => {
        if (clearTxOnFinish) {
          pgClientTx.delete(this);
          if (markCommittedOnSuccess && !errMsg && store && txMeta) {
            store.lastCommittedTxId = txMeta.txId;
          }
        }
      };

      const lastIdx = args.length - 1;
      if (lastIdx >= 1 && typeof args[lastIdx] === 'function') {
        const origCb = args[lastIdx];
        const effectiveTxId = txMeta?.txId || (!txMeta && store?.lastCommittedTxId ? store.lastCommittedTxId : null);
        const isOutsideTx = Boolean(!txMeta && store?.lastCommittedTxId);
        const traceId = txMeta?.traceId || store?.traceId || null;
        const route = txMeta?.route || store?.route || null;
        args[lastIdx] = function wrappedPgCallback(err, res) {
          const dur = clearTxOnFinish && txMeta
            ? Math.round((performance.now() - txMeta.txStart) * 10) / 10
            : Math.round((performance.now() - start) * 10) / 10;
          sendSpan({
            kind: 'db',
            driver: 'pg',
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
            rowCount: err ? null : extractRowCount(res),
            serverOffsetMs,
            durationMs: dur,
            error: err ? (err.message || String(err)) : null,
            lockCausalNote: info.hasLock ? 'SELECT ... FOR UPDATE 행 잠금 실행됨' : null,
          });
          onSettled(err ? (err.message || String(err)) : null);
          return origCb.apply(this, arguments);
        };
        return origQuery.apply(this, args);
      }

      const ret = origQuery.apply(this, args);
      if (ret && typeof ret.then === 'function') {
        return wrapPendingQuery(ret, sqlText, txMeta, { allowTxControl: true, onSettled, bindParams, driver: 'pg' });
      }
      return ret;
    }
    wrappedQuery.__ovWrapped = true;
    Ctor.prototype.query = wrappedQuery;

    if (isClient && typeof Ctor.prototype.release === 'function' && !Ctor.prototype.release.__ovWrapped) {
      const origRelease = Ctor.prototype.release;
      function wrappedRelease() {
        const pendingTx = pgClientTx.get(this);
        if (pendingTx) {
          pgClientTx.delete(this);
          sendSpan({
            kind: 'db',
            traceId: pendingTx.traceId,
            txId: pendingTx.txId,
            route: pendingTx.route,
            op: 'ROLLBACK',
            error: 'Client released with unfinished transaction',
            durationMs: Math.round((performance.now() - pendingTx.txStart) * 10) / 10,
          });
        }
        return origRelease.apply(this, arguments);
      }
      wrappedRelease.__ovWrapped = true;
      Ctor.prototype.release = wrappedRelease;
    }
  };
  wrapProto(mod.Client, true);
  wrapProto(mod.Pool, false);
  mod.__ovPgWrapped = true;
  return mod;
}

function classifyServerFetchProvider(u) {
  const hostname = (u.hostname || '').toLowerCase();
  const p = u.pathname || '/';
  if (/\.supabase\.co$/i.test(hostname) || p.startsWith('/rest/v1/')) {
    const m = /^\/rest\/v1\/([^/?#]+)/.exec(p);
    return { provider: 'Supabase', tableHint: m ? m[1] : null };
  }
  if (/firestore\.googleapis\.com|firebaseio\.com|identitytoolkit\.googleapis\.com|securetoken\.googleapis\.com/i.test(hostname)) {
    return { provider: /firestore\.googleapis\.com|firebaseio\.com/i.test(hostname) ? 'Firestore' : 'Firebase', tableHint: null };
  }
  return { provider: null, tableHint: null };
}

function hashSafeSearchParams(searchParams) {
  try {
    const pairs = [];
    for (const [k, v] of searchParams.entries()) {
      if (/pass|secret|token|auth|key|sig|jwt|cookie/i.test(k)) continue;
      pairs.push(`${k}=${String(v).slice(0, 64)}`);
    }
    if (!pairs.length) return null;
    pairs.sort();
    return crypto.createHash('sha1').update(pairs.join('&')).digest('hex').slice(0, 12);
  } catch {
    return null;
  }
}

function installServerFetchHook() {
  if (typeof globalThis.fetch !== 'function' || globalThis.fetch.__ovWrapped) return;
  const origFetch = globalThis.fetch;
  function wrappedServerFetch(input, init) {
    let rawUrl = '';
    if (typeof input === 'string') rawUrl = input;
    else if (input instanceof URL) rawUrl = input.href;
    else if (input && typeof input.url === 'string') rawUrl = input.url;

    let parsed = null;
    try { parsed = new URL(rawUrl); } catch {}
    if (TARGET && parsed && parsed.origin === TARGET.origin && parsed.pathname === TARGET.path.split('?')[0]) {
      return origFetch.apply(this, arguments);
    }

    const store = als.getStore();
    const method = String(init?.method || (input && typeof input === 'object' ? input.method : '') || 'GET').toUpperCase();
    const start = performance.now();
    const serverOffsetMs = store?.reqStartMono !== undefined ? Math.max(0, Math.round((start - store.reqStartMono) * 10) / 10) : null;
    const providerInfo = parsed ? classifyServerFetchProvider(parsed) : { provider: null, tableHint: null };
    const queryHash = parsed ? hashSafeSearchParams(parsed.searchParams) : null;

    return origFetch.apply(this, arguments).then(
      (res) => {
        sendSpan({
          kind: 'server-fetch',
          traceId: store?.traceId || null,
          route: store?.route || null,
          method,
          host: parsed?.host || null,
          url: parsed?.pathname || rawUrl.split('?')[0].slice(0, 200),
          provider: providerInfo.provider,
          tableHint: providerInfo.tableHint,
          queryHash,
          status: res.status,
          serverOffsetMs,
          durationMs: Math.round((performance.now() - start) * 10) / 10,
        });
        return res;
      },
      (err) => {
        sendSpan({
          kind: 'server-fetch',
          traceId: store?.traceId || null,
          route: store?.route || null,
          method,
          host: parsed?.host || null,
          url: parsed?.pathname || rawUrl.split('?')[0].slice(0, 200),
          provider: providerInfo.provider,
          tableHint: providerInfo.tableHint,
          queryHash,
          status: 0,
          serverOffsetMs,
          durationMs: Math.round((performance.now() - start) * 10) / 10,
          error: err?.message || String(err),
        });
        throw err;
      },
    );
  }
  wrappedServerFetch.__ovWrapped = true;
  globalThis.fetch = wrappedServerFetch;
}

let suppressEnvObserve = false;
const seenEnvKeys = new Set();
function shouldObserveEnvKey(prop) {
  if (suppressEnvObserve) return false;
  if (typeof prop !== 'string') return false;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(prop)) return false;
  if (IGNORED_ENV_KEYS.has(prop.toUpperCase())) return false;
  if (/^(?:OPEN_VIEW_|npm_|VSCODE_|TERM_|COLORFGBG|WT_|CHROME_|ELECTRON_|NODE_DEBUG|NODE_NO_WARNINGS|NODE_DISABLE_COLORS|NODE_EXTRA_CA_CERTS|NODE_PENDING_DEPRECATION|NODE_V8_COVERAGE|UV_THREADPOOL_SIZE)/i.test(prop)) return false;
  return true;
}

function createEnvProxy(baseEnv) {
  if (!baseEnv || baseEnv.__ovEnvProxied) return baseEnv;
  return new Proxy(baseEnv, {
    get(target, prop, receiver) {
      if (prop === '__ovEnvProxied') return true;
      if (shouldObserveEnvKey(prop) && !seenEnvKeys.has(prop) && seenEnvKeys.size < MAX_OBSERVED_ENV_KEYS) {
        seenEnvKeys.add(prop);
        sendSpan({ kind: 'env-access', envKey: prop });
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (shouldObserveEnvKey(prop) && !seenEnvKeys.has(prop) && seenEnvKeys.size < MAX_OBSERVED_ENV_KEYS) {
        seenEnvKeys.add(prop);
        sendSpan({ kind: 'env-access', envKey: prop });
      }
      return Reflect.has(target, prop);
    },
  });
}

function installEnvObserver() {
  try {
    if (process.env && process.env.__ovEnvProxied) return;
    const proxied = createEnvProxy(process.env);
    Object.defineProperty(process, 'env', {
      value: proxied,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } catch {
    // Fail-open if host runtime locks process.env.
  }
}

function installHttpContextHook() {
  if (http.Server.prototype.emit.__ovAlsWrapped) return;
  const origEmit = http.Server.prototype.emit;
  http.Server.prototype.emit = function (event, req, res) {
    if (event === 'request' && req) {
      const rawTrace = req.headers?.['x-open-view-trace'];
      const traceId = Array.isArray(rawTrace) ? rawTrace[0] : rawTrace || null;
      const route = String(req.url || '/').split('?')[0];
      return als.run(
        { traceId, route, reqStartMono: performance.now(), lastCommittedTxId: null },
        () => origEmit.call(this, event, req, res),
      );
    }
    return origEmit.apply(this, arguments);
  };
  http.Server.prototype.emit.__ovAlsWrapped = true;
}

const adapterCtx = {
  sendSpan,
  als,
  classifySql,
  extractRowCount,
  wrapPgModule,
};

function detectHookPkg(specifier, url = '') {
  const s = String(specifier || '');
  const u = String(url || '');
  if (s === 'postgres' || /[\\/]node_modules[\\/]postgres[\\/]/.test(u)) return 'postgres';
  if (s === 'pg' || /[\\/]node_modules[\\/]pg[\\/]/.test(u)) return 'pg';
  if (s === '@prisma/client' || /[\\/]node_modules[\\/]@prisma[\\/]client[\\/]/.test(u)) return 'prisma';
  if (s === 'mysql2' || s === 'mysql2/promise' || /[\\/]node_modules[\\/]mysql2[\\/]/.test(u)) return 'mysql2';
  if (s === 'better-sqlite3' || /[\\/]node_modules[\\/]better-sqlite3[\\/]/.test(u)) return 'better-sqlite3';
  if (s === 'node:sqlite' || u === 'node:sqlite') return 'node-sqlite';
  if (s === 'ioredis' || s === 'redis' || /[\\/]node_modules[\\/](?:ioredis|redis)[\\/]/.test(u)) return 'redis';
  if (s === 'mongodb' || /[\\/]node_modules[\\/]mongodb[\\/]/.test(u)) return 'mongodb';
  if (s === '@neondatabase/serverless' || /[\\/]node_modules[\\/]@neondatabase[\\/]serverless[\\/]/.test(u)) return 'neon';
  return null;
}

function installModuleHook() {
  if (Module._load.__ovLoadWrapped) return;
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const loaded = origLoad.apply(this, arguments);
    if (!TARGET && !customSenderForTest) return loaded;
    try {
      const reqStr = String(request || '');
      const pkg = detectHookPkg(reqStr, reqStr);
      if (pkg === 'postgres') return wrapPostgresModule(loaded);
      if (pkg === 'pg') return wrapPgModule(loaded);
      if (pkg === 'prisma') return wrapPrismaModule(loaded, adapterCtx);
      if (pkg === 'mysql2') return wrapMysql2Module(loaded, adapterCtx);
      if (pkg === 'better-sqlite3') return wrapSqliteModule(loaded, adapterCtx, 'better-sqlite3');
      if (pkg === 'node-sqlite') return wrapSqliteModule(loaded, adapterCtx, 'node:sqlite');
      if (pkg === 'redis') return wrapRedisModule(loaded, adapterCtx);
      if (pkg === 'mongodb') return wrapMongoModule(loaded, adapterCtx);
      if (pkg === 'neon') return wrapNeonModule(loaded, adapterCtx);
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

function __wrapEsmModuleForHook(pkg, modNamespace) {
  try {
    if (pkg === 'postgres') {
      const fn = typeof modNamespace?.default === 'function' ? modNamespace.default : typeof modNamespace === 'function' ? modNamespace : null;
      return { default: fn ? wrapPostgresModule(fn) : modNamespace?.default };
    }
    if (pkg === 'pg') {
      const target = modNamespace?.default && typeof modNamespace.default === 'object' ? modNamespace.default : modNamespace;
      wrapPgModule(target);
      return {
        default: target,
        Client: target?.Client || modNamespace?.Client,
        Pool: target?.Pool || modNamespace?.Pool,
      };
    }
    if (pkg === 'prisma') return wrapPrismaModule(modNamespace, adapterCtx);
    if (pkg === 'mysql2') return wrapMysql2Module(modNamespace, adapterCtx);
    if (pkg === 'better-sqlite3') return wrapSqliteModule(modNamespace, adapterCtx, 'better-sqlite3');
    if (pkg === 'node-sqlite') return wrapSqliteModule(modNamespace, adapterCtx, 'node:sqlite');
    if (pkg === 'redis') return wrapRedisModule(modNamespace, adapterCtx);
    if (pkg === 'mongodb') return wrapMongoModule(modNamespace, adapterCtx);
    if (pkg === 'neon') return wrapNeonModule(modNamespace, adapterCtx);
  } catch {
    // fail-open
  }
  return modNamespace;
}

const ESM_HOOK_PKG_RE = /[?&]ov_hook=(postgres|pg|prisma|mysql2|better-sqlite3|node-sqlite|redis|mongodb|neon)\b/;

let esmHookInstalled = false;
function installEsmHook() {
  if (esmHookInstalled) return;
  esmHookInstalled = true;
  try {
    if (typeof Module.registerHooks === 'function') {
      const preloadUrl = import.meta.url;
      Module.registerHooks({
        resolve(specifier, context, nextResolve) {
          if (context?.parentURL && context.parentURL.includes('ov_raw=1')) {
            return nextResolve(specifier, context);
          }
          const resolved = nextResolve(specifier, context);
          if (!resolved?.url || resolved.url.includes('ov_raw=1') || resolved.url.includes('ov_hook=')) return resolved;
          const pkg = detectHookPkg(specifier, resolved.url);
          if (pkg && pkg !== 'node-sqlite') {
            return { ...resolved, shortCircuit: true, url: `${resolved.url}${resolved.url.includes('?') ? '&' : '?'}ov_hook=${pkg}` };
          }
          return resolved;
        },
        load(url, context, nextLoad) {
          const m = ESM_HOOK_PKG_RE.exec(url);
          if (!m) return nextLoad(url, context);
          const pkg = m[1];
          const rawUrl = url.replace(/([?&])ov_hook=[a-z0-9-]+\b&?/, '$1').replace(/[?&]$/, '');
          const rawTarget = `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}ov_raw=1`;
          let source;
          if (pkg === 'postgres') {
            source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook('postgres', orig);\nexport default wrapped.default;\nexport * from ${JSON.stringify(rawTarget)};\n`;
          } else if (pkg === 'pg') {
            source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook('pg', orig);\nexport default wrapped.default;\nexport const Client = wrapped.Client;\nexport const Pool = wrapped.Pool;\nexport * from ${JSON.stringify(rawTarget)};\n`;
          } else if (pkg === 'prisma') {
            source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook('prisma', orig);\nexport const PrismaClient = wrapped.PrismaClient;\nexport * from ${JSON.stringify(rawTarget)};\n`;
          } else if (pkg === 'neon') {
            source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook('neon', orig);\nexport const neon = wrapped.neon;\nexport * from ${JSON.stringify(rawTarget)};\n`;
          } else {
            source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook(${JSON.stringify(pkg)}, orig);\nexport default wrapped.default || wrapped;\nexport * from ${JSON.stringify(rawTarget)};\n`;
          }
          return { format: 'module', shortCircuit: true, source };
        },
      });
    } else if (typeof Module.register === 'function') {
      Module.register(new URL('./esm-hooks.mjs', import.meta.url));
    }
  } catch {
    // Fail-open if runtime disables registerHooks/register.
  }
}

export function __getAlsStoreForTest() {
  return als.getStore();
}

export function __runWithTraceForTest(ctx, fn) {
  return als.run({ reqStartMono: performance.now(), lastCommittedTxId: null, ...ctx }, fn);
}

export function __setSenderForTest(fn) {
  customSenderForTest = fn;
  if (!fn) {
    spanQueue.length = 0;
    droppedSpans = 0;
    seenEnvKeys.clear();
  }
}

export function __flushQueueForTest() {
  flushSpanQueue();
}

export function __getDroppedCountForTest() {
  return droppedSpans;
}

export function __getAdapterCtxForTest() {
  return adapterCtx;
}

export {
  wrapPostgresSqlInstance,
  wrapPostgresModule,
  wrapWebpackPostgresChunk,
  wrapPgModule,
  wrapPrismaModule,
  wrapMysql2Module,
  wrapSqliteModule,
  wrapRedisModule,
  wrapMongoModule,
  wrapNeonModule,
  createEnvProxy,
  sendSpan,
  __wrapEsmModuleForHook,
  installServerFetchHook,
  installEsmHook,
};

if (TARGET) {
  installHttpContextHook();
  installModuleHook();
  installEsmHook();
  installServerFetchHook();
  // Patch built-in node:sqlite proactively before env observer so Node internal probes aren't emitted as app env keys.
  suppressEnvObserve = true;
  import('node:sqlite')
    .then((mod) => wrapSqliteModule(mod, adapterCtx, 'node:sqlite'))
    .catch(() => {})
    .finally(() => { suppressEnvObserve = false; });
  installEnvObserver();
  process.on('beforeExit', () => flushSpanQueue());
}
