import crypto from 'node:crypto';
import { isLoopbackTarget } from './proxy.mjs';

export function createOpenViewTracer({
  endpoint = process.env.OPEN_VIEW_INGEST_URL || 'http://127.0.0.1:4317/api/ingest',
  token = process.env.OPEN_VIEW_TOKEN || '',
  timeoutMs = 1200,
} = {}) {
  const enabled = isLoopbackTarget(endpoint);

  async function sendSpan(span) {
    if (!enabled || !span || typeof span !== 'object') return false;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(span),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok;
    } catch {
      // Fail-open so instrumentation never disrupts the target application.
      return false;
    }
  }

  async function traceSpan(meta = {}, fn) {
    const start = performance.now();
    try {
      const result = await fn();
      await sendSpan({
        kind: 'function',
        op: 'SPAN',
        ...meta,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
      });
      return result;
    } catch (err) {
      await sendSpan({
        kind: 'function',
        op: 'ERROR',
        ...meta,
        error: err?.message || String(err),
        durationMs: Math.round((performance.now() - start) * 10) / 10,
      });
      throw err;
    }
  }

  async function traceTransaction(meta = {}, fn) {
    const txId = meta.txId || crypto.randomUUID();
    const base = {
      txId,
      traceId: meta.traceId || null,
      route: meta.route || null,
      file: meta.file || null,
      lockCausalNote: meta.lockCausalNote || null,
    };
    await sendSpan({ ...base, op: 'BEGIN', durationMs: 0.4 });
    let committed = false;

    const ctx = {
      txId,
      recordSql: (details) =>
        sendSpan({
          ...base,
          op: 'SQL',
          ...details,
          isOutsideTx: committed || Boolean(details?.isOutsideTx),
        }),
      recordForUpdate: (details) =>
        sendSpan({
          ...base,
          op: 'FOR UPDATE',
          hasLock: true,
          ...details,
        }),
    };

    const start = performance.now();
    try {
      const result = await fn(ctx);
      committed = true;
      await sendSpan({
        ...base,
        op: 'COMMIT',
        beforeRows: meta.beforeRows || null,
        afterRows: meta.afterRows || null,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
      });
      return result;
    } catch (err) {
      await sendSpan({
        ...base,
        op: 'ROLLBACK',
        error: err?.message || String(err),
        durationMs: Math.round((performance.now() - start) * 10) / 10,
      });
      throw err;
    }
  }

  function wrapSqlExecutor(executor, defaults = {}) {
    if (typeof executor !== 'function') {
      throw new TypeError('wrapSqlExecutor requires a query function');
    }
    return async function wrappedSql(sqlText, ...rest) {
      const start = performance.now();
      const rawSql = String(sqlText || '');
      const hasLock = /FOR\s+UPDATE/i.test(rawSql);
      const opMatch = /^\s*(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK)/i.exec(rawSql);
      const op = hasLock ? 'FOR UPDATE' : opMatch ? opMatch[1].toUpperCase() : 'SQL';
      try {
        const res = await executor(sqlText, ...rest);
        await sendSpan({
          ...defaults,
          op,
          sql: rawSql.slice(0, 260),
          hasLock,
          durationMs: Math.round((performance.now() - start) * 10) / 10,
        });
        return res;
      } catch (err) {
        await sendSpan({
          ...defaults,
          op,
          sql: rawSql.slice(0, 260),
          hasLock,
          error: err?.message || String(err),
          durationMs: Math.round((performance.now() - start) * 10) / 10,
        });
        throw err;
      }
    };
  }

  return {
    enabled,
    sendSpan,
    traceSpan,
    traceTransaction,
    wrapSqlExecutor,
  };
}
