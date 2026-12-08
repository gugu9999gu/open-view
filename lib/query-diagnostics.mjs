import crypto from 'node:crypto';

const READ_OPS = new Set(['SELECT', 'GET', 'HGET', 'HGETALL', 'MGET', 'LRANGE', 'SMEMBERS', 'ZRANGE', 'EXISTS']);
const WRITE_OPS = new Set(['INSERT', 'UPDATE', 'DELETE', 'SET', 'DEL', 'HSET', 'LPUSH', 'RPUSH', 'SADD', 'ZADD']);
const TX_CONTROL_OPS = new Set(['BEGIN', 'COMMIT', 'ROLLBACK']);

function stableDiagId(key) {
  return 'qdiag:' + crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 12);
}

/**
 * Evaluates DB spans for a single traceId to detect N+1, Duplicate, and Slow Queries.
 * Anti-false-positive rules:
 * - N+1: >= 5 reads with same queryShapeHash and >= 3 distinct queryParamHash
 * - Duplicate: >= 2 reads with identical queryShapeHash + queryParamHash with NO intervening write to same table or FOR UPDATE
 * - Slow: (durationMs - waitMs) >= 150ms (local) or 400ms (remote), ignoring FOR UPDATE lock waits & TX control wrappers
 */
export function diagnoseTraceQueries(spans = [], { traceId = null, route = null, isRemoteDb = false } = {}) {
  const list = Array.isArray(spans) ? spans : [];
  if (!list.length) return [];

  const diagnostics = [];
  const slowThresholdMs = isRemoteDb ? 400 : 150;

  // 1. Slow Query check
  for (const sp of list) {
    const op = String(sp.op || '').toUpperCase();
    if (TX_CONTROL_OPS.has(op)) continue;
    const dur = typeof sp.durationMs === 'number' ? sp.durationMs : 0;
    const wait = typeof sp.waitMs === 'number' ? Math.max(0, sp.waitMs) : 0;
    const netMs = Math.round(Math.max(0, dur - wait) * 10) / 10;
    if (netMs >= slowThresholdMs) {
      diagnostics.push({
        id: stableDiagId(`slow:${traceId}:${sp.id || sp.queryShapeHash}:${netMs}`),
        kind: 'slow-query',
        severity: netMs >= slowThresholdMs * 3 ? 'error' : 'warning',
        traceId,
        route,
        table: sp.table || null,
        queryShapeHash: sp.queryShapeHash || null,
        driver: sp.driver || null,
        durationMs: netMs,
        thresholdMs: slowThresholdMs,
        count: 1,
        sqlPreview: sp.sql ? String(sp.sql).slice(0, 180) : null,
        summary: `느린 쿼리 감지 (${netMs}ms, 기준 ${slowThresholdMs}ms${isRemoteDb ? ' 원격 DB' : ' 로컬 DB'}): ${sp.op}${sp.table ? ' ' + sp.table : ''}`,
      });
    }
  }

  // 2. N+1 Query check (group read spans by queryShapeHash)
  const shapeGroups = new Map();
  for (const sp of list) {
    const op = String(sp.op || '').toUpperCase();
    if (!READ_OPS.has(op) || !sp.queryShapeHash) continue;
    if (!shapeGroups.has(sp.queryShapeHash)) shapeGroups.set(sp.queryShapeHash, []);
    shapeGroups.get(sp.queryShapeHash).push(sp);
  }

  for (const [shapeHash, group] of shapeGroups.entries()) {
    if (group.length < 5) continue;
    const distinctParams = new Set(group.map((s) => s.queryParamHash).filter((h) => h && h !== 'none'));
    if (distinctParams.size >= 3) {
      const totalMs = Math.round(group.reduce((acc, s) => acc + (Number(s.durationMs) || 0), 0) * 10) / 10;
      const sample = group[0];
      diagnostics.push({
        id: stableDiagId(`n1:${traceId}:${shapeHash}`),
        kind: 'n-plus-one',
        severity: 'warning',
        traceId,
        route,
        table: sample.table || null,
        queryShapeHash: shapeHash,
        driver: sample.driver || null,
        count: group.length,
        distinctParamCount: distinctParams.size,
        totalDurationMs: totalMs,
        sqlPreview: sample.sql ? String(sample.sql).slice(0, 180) : null,
        summary: `N+1 쿼리 의심: 동일 패턴 조회 ${group.length}회 (서로 다른 파라미터 ${distinctParams.size}종, 총 ${totalMs}ms)${sample.table ? ` — ${sample.table}` : ''}`,
      });
    }
  }

  // 3. Duplicate Query check (identical shapeHash + paramHash with no intervening write to same table or FOR UPDATE)
  // Track active seen segments keyed by `${shapeHash}:${paramHash}`; reset entries for a table when written/locked.
  const activeSegments = new Map();
  const duplicateHits = new Map();

  for (const sp of list) {
    const op = String(sp.op || '').toUpperCase();
    const tbl = sp.table ? String(sp.table).toLowerCase() : null;

    if (sp.hasLock || op === 'FOR UPDATE' || WRITE_OPS.has(op)) {
      for (const [segKey, seg] of activeSegments.entries()) {
        if (!tbl || !seg.table || seg.table === tbl) {
          activeSegments.delete(segKey);
        }
      }
      continue;
    }

    if (!READ_OPS.has(op) || !sp.queryShapeHash) continue;
    const paramHash = sp.queryParamHash || 'none';
    const segKey = `${sp.queryShapeHash}:${paramHash}`;
    const prev = activeSegments.get(segKey);
    if (prev) {
      prev.count += 1;
      prev.totalMs = Math.round((prev.totalMs + (Number(sp.durationMs) || 0)) * 10) / 10;
      duplicateHits.set(segKey, prev);
    } else {
      activeSegments.set(segKey, {
        shapeHash: sp.queryShapeHash,
        paramHash,
        table: tbl,
        displayTable: sp.table || null,
        driver: sp.driver || null,
        sql: sp.sql ? String(sp.sql).slice(0, 180) : null,
        count: 1,
        totalMs: Math.round((Number(sp.durationMs) || 0) * 10) / 10,
      });
    }
  }

  for (const [segKey, dup] of duplicateHits.entries()) {
    if (dup.count < 2) continue;
    diagnostics.push({
      id: stableDiagId(`dup:${traceId}:${segKey}`),
      kind: 'duplicate-query',
      severity: 'warning',
      traceId,
      route,
      table: dup.displayTable,
      queryShapeHash: dup.shapeHash,
      queryParamHash: dup.paramHash,
      driver: dup.driver,
      count: dup.count,
      totalDurationMs: dup.totalMs,
      sqlPreview: dup.sql,
      summary: `중복 쿼리 감지: 동일 파라미터 조회 ${dup.count}회 반복 (총 ${dup.totalMs}ms)${dup.displayTable ? ` — ${dup.displayTable}` : ''}`,
    });
  }

  return diagnostics;
}
