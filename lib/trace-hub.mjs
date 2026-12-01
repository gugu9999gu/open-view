import crypto from 'node:crypto';

const SENSITIVE_KEY_RE = /pass|secret|token|auth|cookie|key|credential|jwt|session|ssn|card/i;
const MAX_STRING_LEN = 300;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const SENSITIVE_HEADER_RE = /^(?:authorization|cookie|set-cookie|proxy-authorization|x-api-key|x-csrf-token)$/i;

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(headers)) {
    if (count++ >= 40) break;
    const raw = Array.isArray(v) ? v.join('; ') : String(v ?? '');
    if (SENSITIVE_HEADER_RE.test(k)) {
      out[k] = `[REDACTED len=${raw.length}]`;
    } else {
      out[k] = raw.length > 260 ? raw.slice(0, 260) + '…' : raw;
    }
  }
  return out;
}

function sanitizeCapturedBody(raw) {
  if (raw === null || raw === undefined) return null;
  const str = typeof raw === 'string' ? raw : String(raw);
  if (!str.trim()) return null;
  const clipped = str.slice(0, 16384);
  try {
    const parsed = JSON.parse(clipped);
    const outStr = JSON.stringify(sanitizeObject(parsed), null, 2);
    return outStr.length > 4096 ? outStr.slice(0, 4096) + '\n…' : outStr;
  } catch {
    return clipped.length > 2048 ? clipped.slice(0, 2048) + '…' : clipped;
  }
}

function clampStr(s, limit = MAX_STRING_LEN) {
  if (typeof s !== 'string') return s;
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

export function sanitizeObject(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return clampStr(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return '[TRUNCATED]';
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => sanitizeObject(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count++ >= 50) {
        out.__truncated__ = true;
        break;
      }
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeObject(v, depth + 1);
      }
    }
    return out;
  }
  return String(value).slice(0, MAX_STRING_LEN);
}

function pushCapped(arr, item, limit) {
  arr.push(item);
  if (arr.length > limit) {
    arr.splice(0, arr.length - limit);
  }
}

export class TraceHub {
  constructor({ maxEvents = 500, maxRequests = 200, maxTransactions = 100, maxRaceAlerts = 50 } = {}) {
    this.maxEvents = maxEvents;
    this.maxRequests = maxRequests;
    this.maxTransactions = maxTransactions;
    this.maxRaceAlerts = maxRaceAlerts;

    this.events = [];
    this.requests = [];
    this.transactions = [];
    this.raceAlerts = [];
    this.observedEnvKeys = new Set();
    this.inFlight = new Map();
    this.subscribers = new Set();
    this.baseMono = performance.now();

    this.heartbeat = setInterval(() => {
      for (const res of this.subscribers) {
        try {
          res.write(': ping\n\n');
        } catch {
          this.subscribers.delete(res);
        }
      }
    }, 15000);
    if (typeof this.heartbeat.unref === 'function') {
      this.heartbeat.unref();
    }
  }

  _nowMs() {
    return Math.round((performance.now() - this.baseMono) * 10) / 10;
  }

  broadcast(payload) {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.subscribers) {
      try {
        res.write(line);
      } catch {
        this.subscribers.delete(res);
      }
    }
  }

  subscribeSse(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write(`data: ${JSON.stringify({ kind: 'hello', ts: new Date().toISOString() })}\n\n`);
    this.subscribers.add(res);
    res.on('close', () => {
      this.subscribers.delete(res);
    });
  }

  recordEvent(raw = {}) {
    const evt = {
      id: raw.id || crypto.randomUUID(),
      ts: raw.ts || new Date().toISOString(),
      monoMs: this._nowMs(),
      kind: clampStr(String(raw.kind || 'interaction')),
      channel: clampStr(String(raw.channel || 'BROWSER')),
      tag: raw.tag ? clampStr(String(raw.tag)) : null,
      text: raw.text ? clampStr(String(raw.text)) : null,
      inspectKey: raw.inspectKey ? clampStr(String(raw.inspectKey)) : null,
      sourceFile: raw.sourceFile ? clampStr(String(raw.sourceFile)) : null,
      line: Number.isInteger(raw.line) ? raw.line : null,
      handler: raw.handler ? clampStr(String(raw.handler)) : null,
      stateDelta: raw.stateDelta ? sanitizeObject(raw.stateDelta) : null,
      route: raw.route ? clampStr(String(raw.route)) : null,
      method: raw.method ? clampStr(String(raw.method)).toUpperCase() : null,
      url: raw.url ? clampStr(String(raw.url).split('?')[0]) : null,
      status: Number.isInteger(raw.status) ? raw.status : null,
      durationMs: typeof raw.durationMs === 'number' ? Math.round(raw.durationMs * 10) / 10 : null,
      traceId: raw.traceId ? clampStr(String(raw.traceId)) : null,
      level: raw.level ? clampStr(String(raw.level), 20) : null,
      message: raw.message ? clampStr(String(raw.message), 300) : null,
      stack: raw.stack ? clampStr(String(raw.stack), 800) : null,
      payload: raw.payload ? sanitizeObject(raw.payload) : null,
    };
    pushCapped(this.events, evt, this.maxEvents);
    this.broadcast({ kind: 'event', event: evt });
    return evt;
  }

  startProxyRequest({
    traceId = crypto.randomUUID(),
    method = 'GET',
    path = '/',
    matchedApiRoute = null,
    matchedFile = null,
    hasStaticLock = false,
    hasStaticTx = false,
    reqHeaders = null,
    reqBody = null,
  } = {}) {
    const startMs = this._nowMs();
    const cleanMethod = String(method || 'GET').toUpperCase();
    const cleanPath = String(path || '/').split('?')[0];
    const routeKey = matchedApiRoute || cleanPath;

    const reqRec = {
      traceId,
      ts: new Date().toISOString(),
      startMs,
      endMs: null,
      method: cleanMethod,
      path: cleanPath,
      routeKey,
      matchedApiRoute,
      matchedFile,
      hasStaticLock: Boolean(hasStaticLock),
      hasStaticTx: Boolean(hasStaticTx),
      reqHeaders: sanitizeHeaders(reqHeaders),
      reqBody: sanitizeCapturedBody(reqBody),
      resHeaders: null,
      resBody: null,
      status: 'pending',
      durationMs: null,
      error: null,
      channel: 'LIVE PROXY',
    };

    const overlapping = [];
    if (MUTATING_METHODS.has(cleanMethod)) {
      for (const active of this.inFlight.values()) {
        if (MUTATING_METHODS.has(active.method) && active.routeKey === routeKey) {
          overlapping.push(active);
        }
      }
    }

    this.inFlight.set(traceId, reqRec);
    pushCapped(this.requests, reqRec, this.maxRequests);

    let raceAlert = null;
    if (overlapping.length > 0) {
      const peer = overlapping[overlapping.length - 1];
      const hasLock = Boolean(hasStaticLock || peer.hasStaticLock);
      const hasTx = Boolean(hasStaticTx || peer.hasStaticTx);
      const lockStatus = hasLock ? 'static-lock-hint' : 'unverified-concurrency';
      raceAlert = {
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        route: routeKey,
        method: cleanMethod,
        reqIds: [peer.traceId, traceId],
        overlapMs: 0,
        hasObservedLock: false,
        hasStaticLock: hasLock,
        hasStaticTx: hasTx,
        lockStatus,
        verdict: hasLock
          ? '동시 변경 요청 감지 — 코드 정적 분석에서 FOR UPDATE 잠금 힌트 확인 (실제 DB 락 계측 권장)'
          : '동시 변경 요청 2건 이상 중첩 — FOR UPDATE 또는 원자적 트랜잭션 잠금 미확인',
        lanes: [
          {
            traceId: peer.traceId,
            label: `${peer.method} ${peer.routeKey} #1`,
            startMs: peer.startMs,
            endMs: startMs,
          },
          {
            traceId,
            label: `${cleanMethod} ${routeKey} #2`,
            startMs,
            endMs: startMs,
          },
        ],
      };
      pushCapped(this.raceAlerts, raceAlert, this.maxRaceAlerts);
    }

    this.broadcast({ kind: 'request-start', request: reqRec, raceAlert });
    return { request: reqRec, raceAlert };
  }

  finishProxyRequest(traceId, { status = 200, durationMs = null, error = null, reqBody = null, resHeaders = null, resBody = null } = {}) {
    const endMs = this._nowMs();
    const rec = this.inFlight.get(traceId) || this.requests.find((r) => r.traceId === traceId);
    this.inFlight.delete(traceId);
    if (!rec) return null;

    rec.endMs = endMs;
    rec.status = status;
    rec.durationMs =
      typeof durationMs === 'number'
        ? Math.round(durationMs * 10) / 10
        : Math.max(0, Math.round((endMs - rec.startMs) * 10) / 10);
    rec.error = error ? clampStr(String(error)) : null;
    if (reqBody !== null && rec.reqBody === null) rec.reqBody = sanitizeCapturedBody(reqBody);
    if (resHeaders) rec.resHeaders = sanitizeHeaders(resHeaders);
    if (resBody !== null) rec.resBody = sanitizeCapturedBody(resBody);

    for (const alert of this.raceAlerts) {
      if (!alert.reqIds.includes(traceId)) continue;
      for (const lane of alert.lanes) {
        if (lane.traceId === traceId) lane.endMs = rec.endMs;
      }
      if (alert.lanes.length >= 2) {
        const [a, b] = alert.lanes;
        const overlap = Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs);
        alert.overlapMs = Math.max(1, Math.round(overlap * 10) / 10);
      }
    }

    this.broadcast({ kind: 'request-end', request: rec });
    return rec;
  }

  ingestServerSpan(raw = {}) {
    const clean = sanitizeObject(raw);
    const monoMs = this._nowMs();

    if (clean.envKey) {
      this.observedEnvKeys.add(String(clean.envKey));
    }
    if (Number.isInteger(clean.dropped) && clean.dropped > (this.droppedSpans || 0)) {
      this.droppedSpans = clean.dropped;
      this.recordEvent({
        kind: 'console',
        channel: 'OPEN VIEW',
        level: 'warn',
        message: `서버·DB 기록 ${clean.dropped}건이 Open View에 전달되지 못했어요. 그 사이 DB 기록은 일부 빠졌을 수 있어요.`,
      });
    }

    const op = clean.op ? String(clean.op).toUpperCase() : String(clean.kind || 'SPAN').toUpperCase();
    const isDb =
      Boolean(clean.txId) ||
      Boolean(clean.sql) ||
      ['BEGIN', 'SELECT', 'FOR UPDATE', 'INSERT', 'UPDATE', 'DELETE', 'COMMIT', 'ROLLBACK', 'TX'].includes(op);

    let tx = null;
    if (isDb) {
      const txId = String(clean.txId || clean.traceId || crypto.randomUUID());
      tx = this.transactions.find((t) => t.txId === txId);
      if (!tx) {
        tx = {
          txId,
          traceId: clean.traceId || null,
          ts: new Date().toISOString(),
          startMs: monoMs,
          endMs: monoMs,
          route: clean.route ? clampStr(String(clean.route)) : null,
          // Spans without txId are autocommit queries grouped by request; no COMMIT will ever close them.
          status: clean.txId ? 'active' : 'autocommit',
          hasLock: false,
          lockCausalNote: clean.lockCausalNote || null,
          beforeRows: clean.beforeRows || null,
          afterRows: clean.afterRows || null,
          spans: [],
        };
        pushCapped(this.transactions, tx, this.maxTransactions);
      }

      const spanHasLock = Boolean(clean.hasLock) || /FOR\s+UPDATE/i.test(String(clean.sql || '')) || op === 'FOR UPDATE';
      if (spanHasLock) tx.hasLock = true;
      if (clean.lockCausalNote) tx.lockCausalNote = clampStr(String(clean.lockCausalNote));
      if (clean.beforeRows) tx.beforeRows = clean.beforeRows;
      if (clean.afterRows) tx.afterRows = clean.afterRows;

      const dur = typeof clean.durationMs === 'number' ? Math.max(0, clean.durationMs) : 1;
      const offsetMs = Math.max(0, Math.round((monoMs - tx.startMs) * 10) / 10);
      tx.spans.push({
        id: crypto.randomUUID(),
        op,
        sql: clean.sql ? clampStr(String(clean.sql)) : null,
        table: clean.table ? clampStr(String(clean.table)) : null,
        offsetMs,
        durationMs: Math.round(dur * 10) / 10,
        waitMs: typeof clean.waitMs === 'number' ? Math.round(clean.waitMs * 10) / 10 : 0,
        isOutsideTx: Boolean(clean.isOutsideTx),
        hasLock: spanHasLock,
        file: clean.file ? clampStr(String(clean.file)) : null,
        line: Number.isInteger(clean.line) ? clean.line : null,
        status: clean.error ? 'error' : op === 'ROLLBACK' ? 'rollback' : 'ok',
        seq: Number.isInteger(clean.seq) ? clean.seq : null,
      });
      // Spans travel on separate connections and can arrive out of order; the sender's seq is execution order.
      tx.spans.sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity));
      tx.endMs = Math.max(tx.endMs, monoMs + dur);
      if (op === 'COMMIT') tx.status = 'committed';
      else if (op === 'ROLLBACK' || clean.error) tx.status = 'rolled-back';

      if (tx.hasLock && clean.traceId) {
        for (const alert of this.raceAlerts) {
          if (alert.reqIds.includes(clean.traceId)) {
            alert.hasObservedLock = true;
            alert.lockStatus = 'observed-db-lock';
            alert.verdict = '실제 서버 계측에서 FOR UPDATE 행 잠금 및 직렬화 대기가 관측되었습니다';
          }
        }
      }
    }

    const evt = this.recordEvent({
      kind: isDb ? 'db-span' : 'server-fn',
      channel: 'LIVE SERVER',
      sourceFile: clean.file || null,
      line: Number.isInteger(clean.line) ? clean.line : null,
      handler: clean.fn || clean.op || 'server-span',
      text: clean.sql || clean.envKey || clean.op || 'server execution',
      traceId: clean.traceId || null,
      durationMs: typeof clean.durationMs === 'number' ? clean.durationMs : null,
      status: clean.error ? 500 : 200,
      payload: clean,
    });

    this.broadcast({ kind: 'server-span', event: evt, transaction: tx });
    return { event: evt, transaction: tx };
  }

  getSnapshot() {
    return {
      events: this.events.slice(-200),
      requests: this.requests.slice(-100),
      transactions: this.transactions.slice(-50),
      raceAlerts: this.raceAlerts.slice(-30),
      observedEnvKeys: [...this.observedEnvKeys],
    };
  }

  clear() {
    this.events = [];
    this.requests = [];
    this.transactions = [];
    this.raceAlerts = [];
    this.observedEnvKeys.clear();
    this.inFlight.clear();
    this.broadcast({ kind: 'reset' });
  }

  close() {
    clearInterval(this.heartbeat);
    for (const res of this.subscribers) {
      try {
        res.end();
      } catch {
        // ignore closed sockets
      }
    }
    this.subscribers.clear();
  }
}
