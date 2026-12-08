import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_SESSIONS = 20;
const MAX_DB_BYTES = 10 * 1024 * 1024; // 10MB cap

async function loadSqliteDatabaseSync() {
  const mod = await import('node:sqlite');
  return mod.DatabaseSync;
}

async function safeGitRef(projectRoot) {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: projectRoot,
      timeout: 1500,
      windowsHide: true,
    });
    return stdout.trim().slice(0, 40) || null;
  } catch {
    return null;
  }
}

async function ensureSafeStorePath(projectRoot) {
  const resolvedRoot = await fs.realpath(projectRoot);
  const storeDir = path.join(resolvedRoot, '.open-view');
  try {
    const lst = await fs.lstat(storeDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error('.open-view path must be a regular directory (symlinks are denied).');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    await fs.mkdir(storeDir, { recursive: true, mode: 0o700 });
    try { await fs.chmod(storeDir, 0o700); } catch {}
  }

  const realDir = await fs.realpath(storeDir);
  const relDir = path.relative(resolvedRoot, realDir);
  if (relDir.startsWith('..' + path.sep) || relDir === '..' || path.isAbsolute(relDir)) {
    throw new Error('.open-view escapes project root.');
  }

  // Always maintain `.open-view/.gitignore` so local traces are never accidentally committed.
  const gitignorePath = path.join(realDir, '.gitignore');
  try {
    const giStat = await fs.lstat(gitignorePath);
    if (giStat.isSymbolicLink()) throw new Error('.open-view/.gitignore cannot be a symlink.');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      await fs.writeFile(gitignorePath, '*\n', 'utf8');
    } else {
      throw err;
    }
  }

  const dbPath = path.join(realDir, 'traces.sqlite');
  try {
    const dbStat = await fs.lstat(dbPath);
    if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
      throw new Error('traces.sqlite must be a regular file (symlinks are denied).');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  return { storeDir: realDir, dbPath };
}

async function storeExists(projectRoot) {
  try {
    const resolvedRoot = await fs.realpath(projectRoot);
    const dbPath = path.join(resolvedRoot, '.open-view', 'traces.sqlite');
    const st = await fs.lstat(dbPath);
    return !st.isSymbolicLink() && st.isFile() ? dbPath : null;
  } catch {
    return null;
  }
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      git_ref TEXT,
      summary_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_routes (
      session_id TEXT NOT NULL,
      route_key TEXT NOT NULL,
      method TEXT NOT NULL,
      status INTEGER,
      duration_ms REAL,
      sql_count INTEGER NOT NULL DEFAULT 0,
      n_plus_one_count INTEGER NOT NULL DEFAULT 0,
      lock_status TEXT,
      issues_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_session_routes_sid ON session_routes(session_id);
  `);
}

/**
 * Extracts ONLY masked aggregate metrics from a TraceHub snapshot (NEVER raw HTTP bodies or PII).
 */
export function aggregateSnapshotForSession(snapshot = {}) {
  const requests = Array.isArray(snapshot.requests) ? snapshot.requests : [];
  const transactions = Array.isArray(snapshot.transactions) ? snapshot.transactions : [];
  const raceAlerts = Array.isArray(snapshot.raceAlerts) ? snapshot.raceAlerts : [];
  const queryDiagnostics = Array.isArray(snapshot.queryDiagnostics) ? snapshot.queryDiagnostics : [];
  const runtimeIssues = Array.isArray(snapshot.runtimeIssues) ? snapshot.runtimeIssues : [];
  const provenanceAlerts = Array.isArray(snapshot.provenanceAlerts) ? snapshot.provenanceAlerts : [];

  const routeMap = new Map();
  for (const r of requests) {
    const routeKey = String(r.routeKey || r.path || '/').split('?')[0].slice(0, 180);
    const method = String(r.method || 'GET').toUpperCase();
    const key = `${method} ${routeKey}`;
    if (!routeMap.has(key)) {
      routeMap.set(key, {
        routeKey,
        method,
        count: 0,
        status: typeof r.status === 'number' ? r.status : 0,
        totalDurationMs: 0,
        sqlCount: 0,
        nPlusOneCount: 0,
        lockStatus: 'none',
        issuesCount: 0,
        traceIds: new Set(),
      });
    }
    const entry = routeMap.get(key);
    entry.count += 1;
    if (typeof r.status === 'number') entry.status = r.status;
    if (typeof r.durationMs === 'number') entry.totalDurationMs += r.durationMs;
    if (r.traceId) entry.traceIds.add(r.traceId);
    if (typeof r.status === 'number' && r.status >= 400) entry.issuesCount += 1;
  }

  for (const entry of routeMap.values()) {
    let hasObservedLock = false;
    let hasUnverifiedRace = false;
    for (const tx of transactions) {
      if (tx.traceId && entry.traceIds.has(tx.traceId)) {
        entry.sqlCount += (tx.spans || []).filter((s) => !['BEGIN', 'COMMIT', 'ROLLBACK'].includes(String(s.op || '').toUpperCase())).length;
        if (tx.hasLock) hasObservedLock = true;
      }
    }
    for (const diag of queryDiagnostics) {
      if (diag.traceId && entry.traceIds.has(diag.traceId)) {
        if (diag.kind === 'n-plus-one') entry.nPlusOneCount += 1;
      }
    }
    for (const ra of raceAlerts) {
      if (ra.route === entry.routeKey) {
        if (ra.hasObservedLock || ra.lockStatus === 'observed-db-lock') hasObservedLock = true;
        else hasUnverifiedRace = true;
      }
    }
    entry.lockStatus = hasObservedLock ? 'observed-db-lock' : hasUnverifiedRace ? 'unverified-concurrency' : 'none';
  }

  const routes = [...routeMap.values()].map((e) => ({
    routeKey: e.routeKey,
    method: e.method,
    status: e.status,
    durationMs: e.count > 0 ? Math.round((e.totalDurationMs / e.count) * 10) / 10 : 0,
    sqlCount: e.sqlCount,
    nPlusOneCount: e.nPlusOneCount,
    lockStatus: e.lockStatus,
    issuesCount: e.issuesCount,
  }));

  const summary = {
    requestCount: requests.length,
    transactionCount: transactions.length,
    totalSqlCount: routes.reduce((acc, r) => acc + r.sqlCount, 0),
    nPlusOneCount: queryDiagnostics.filter((d) => d.kind === 'n-plus-one').length,
    duplicateQueryCount: queryDiagnostics.filter((d) => d.kind === 'duplicate-query').length,
    slowQueryCount: queryDiagnostics.filter((d) => d.kind === 'slow-query').length,
    raceAlertCount: raceAlerts.length,
    runtimeIssueCount: runtimeIssues.length,
    provenanceAlertCount: provenanceAlerts.length,
    issueFingerprints: runtimeIssues.map((i) => ({ fingerprint: i.fingerprint, title: String(i.title || '').slice(0, 140), severity: i.severity })),
  };

  return { summary, routes };
}

/**
 * Opt-in save of a masked session snapshot to `<project>/.open-view/traces.sqlite`.
 */
export async function saveTraceSession(projectRoot, snapshot, { label = '' } = {}) {
  const { dbPath } = await ensureSafeStorePath(projectRoot);
  const DatabaseSync = await loadSqliteDatabaseSync();
  const db = new DatabaseSync(dbPath);
  try {
    initSchema(db);
    const id = 'sess-' + crypto.randomBytes(6).toString('hex');
    const createdAt = new Date().toISOString();
    const cleanLabel = String(label || `Session ${createdAt.slice(11, 19)}`).trim().slice(0, 100);
    const gitRef = await safeGitRef(projectRoot);
    const { summary, routes } = aggregateSnapshotForSession(snapshot);

    db.prepare('INSERT INTO sessions (id, label, created_at, git_ref, summary_json) VALUES (?, ?, ?, ?, ?)')
      .run(id, cleanLabel, createdAt, gitRef, JSON.stringify(summary));

    const insRoute = db.prepare(
      'INSERT INTO session_routes (session_id, route_key, method, status, duration_ms, sql_count, n_plus_one_count, lock_status, issues_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const r of routes) {
      insRoute.run(id, r.routeKey, r.method, r.status, r.durationMs, r.sqlCount, r.nPlusOneCount, r.lockStatus, r.issuesCount);
    }

    // Prune oldest sessions if > MAX_SESSIONS or DB size > MAX_DB_BYTES
    const allIds = db.prepare('SELECT id FROM sessions ORDER BY created_at ASC').all().map((row) => row.id);
    if (allIds.length > MAX_SESSIONS) {
      const toDelete = allIds.slice(0, allIds.length - MAX_SESSIONS);
      for (const oldId of toDelete) {
        db.prepare('DELETE FROM session_routes WHERE session_id = ?').run(oldId);
        db.prepare('DELETE FROM sessions WHERE id = ?').run(oldId);
      }
    }
    try {
      const st = await fs.stat(dbPath);
      if (st.size > MAX_DB_BYTES && allIds.length > 2) {
        const oldest = allIds[0];
        db.prepare('DELETE FROM session_routes WHERE session_id = ?').run(oldest);
        db.prepare('DELETE FROM sessions WHERE id = ?').run(oldest);
      }
    } catch {}

    return { id, label: cleanLabel, createdAt, gitRef, summary, routeCount: routes.length };
  } finally {
    db.close();
  }
}

export async function listTraceSessions(projectRoot) {
  const dbPath = await storeExists(projectRoot);
  if (!dbPath) return [];
  const DatabaseSync = await loadSqliteDatabaseSync();
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    initSchema(db);
    const rows = db.prepare('SELECT id, label, created_at, git_ref, summary_json FROM sessions ORDER BY created_at DESC LIMIT 20').all();
    return rows.map((row) => ({
      id: row.id,
      label: row.label,
      createdAt: row.created_at,
      gitRef: row.git_ref,
      summary: JSON.parse(row.summary_json || '{}'),
    }));
  } finally {
    db.close();
  }
}

export async function getTraceSession(projectRoot, sessionId) {
  const dbPath = await storeExists(projectRoot);
  if (!dbPath) return null;
  const DatabaseSync = await loadSqliteDatabaseSync();
  const db = new DatabaseSync(dbPath);
  try {
    initSchema(db);
    const row = db.prepare('SELECT id, label, created_at, git_ref, summary_json FROM sessions WHERE id = ?').get(sessionId);
    if (!row) return null;
    const routes = db.prepare(
      'SELECT route_key, method, status, duration_ms, sql_count, n_plus_one_count, lock_status, issues_count FROM session_routes WHERE session_id = ?',
    ).all(sessionId);
    return {
      id: row.id,
      label: row.label,
      createdAt: row.created_at,
      gitRef: row.git_ref,
      summary: JSON.parse(row.summary_json || '{}'),
      routes: routes.map((r) => ({
        routeKey: r.route_key,
        method: r.method,
        status: r.status,
        durationMs: r.duration_ms,
        sqlCount: r.sql_count,
        nPlusOneCount: r.n_plus_one_count,
        lockStatus: r.lock_status,
        issuesCount: r.issues_count,
      })),
    };
  } finally {
    db.close();
  }
}

export async function deleteTraceSession(projectRoot, sessionId) {
  const dbPath = await storeExists(projectRoot);
  if (!dbPath) return false;
  const DatabaseSync = await loadSqliteDatabaseSync();
  const db = new DatabaseSync(dbPath);
  try {
    initSchema(db);
    db.prepare('DELETE FROM session_routes WHERE session_id = ?').run(sessionId);
    const res = db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    return Number(res?.changes || 0) > 0;
  } finally {
    db.close();
  }
}

export async function diffTraceSessions(projectRoot, { baseId, targetId = 'live', liveSnapshot = null } = {}) {
  const base = await getTraceSession(projectRoot, baseId);
  if (!base) {
    const err = new Error('Base session not found.');
    err.statusCode = 404;
    throw err;
  }
  let target;
  if (!targetId || targetId === 'live') {
    const agg = aggregateSnapshotForSession(liveSnapshot || {});
    target = { id: 'live', label: '현재 라이브 세션', createdAt: new Date().toISOString(), gitRef: null, ...agg };
  } else {
    target = await getTraceSession(projectRoot, targetId);
    if (!target) {
      const err = new Error('Target session not found.');
      err.statusCode = 404;
      throw err;
    }
  }

  const baseByKey = new Map(base.routes.map((r) => [`${r.method} ${r.routeKey}`, r]));
  const targetByKey = new Map(target.routes.map((r) => [`${r.method} ${r.routeKey}`, r]));
  const allKeys = new Set([...baseByKey.keys(), ...targetByKey.keys()]);

  const routeDiffs = [];
  for (const key of allKeys) {
    const b = baseByKey.get(key) || null;
    const t = targetByKey.get(key) || null;
    const baseSql = b?.sqlCount ?? 0;
    const targetSql = t?.sqlCount ?? 0;
    const baseDur = b?.durationMs ?? 0;
    const targetDur = t?.durationMs ?? 0;
    routeDiffs.push({
      key,
      method: (t || b).method,
      routeKey: (t || b).routeKey,
      baseDurationMs: baseDur,
      targetDurationMs: targetDur,
      durationDeltaMs: Math.round((targetDur - baseDur) * 10) / 10,
      baseSqlCount: baseSql,
      targetSqlCount: targetSql,
      sqlDelta: targetSql - baseSql,
      sqlReductionPct: baseSql > 0 ? Math.round(((baseSql - targetSql) / baseSql) * 100) : 0,
      baseNPlusOne: b?.nPlusOneCount ?? 0,
      targetNPlusOne: t?.nPlusOneCount ?? 0,
      baseLockStatus: b?.lockStatus || 'none',
      targetLockStatus: t?.lockStatus || 'none',
      baseIssues: b?.issuesCount ?? 0,
      targetIssues: t?.issuesCount ?? 0,
    });
  }

  const baseIssueSet = new Set((base.summary?.issueFingerprints || []).map((i) => i.fingerprint));
  const targetIssueSet = new Set((target.summary?.issueFingerprints || []).map((i) => i.fingerprint));
  const resolvedIssues = (base.summary?.issueFingerprints || []).filter((i) => !targetIssueSet.has(i.fingerprint));
  const newIssues = (target.summary?.issueFingerprints || []).filter((i) => !baseIssueSet.has(i.fingerprint));

  return {
    base: { id: base.id, label: base.label, createdAt: base.createdAt, gitRef: base.gitRef, summary: base.summary },
    target: { id: target.id, label: target.label, createdAt: target.createdAt, gitRef: target.gitRef, summary: target.summary },
    routeDiffs,
    resolvedIssues,
    newIssues,
  };
}
