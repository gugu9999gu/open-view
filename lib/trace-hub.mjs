import crypto from 'node:crypto';
import { sanitizeDesignSnapshot, sanitizeDesignHtml } from './design-scanner.mjs';
import { hasExplicitErrorBody } from './provenance.mjs';
import { diagnoseTraceQueries } from './query-diagnostics.mjs';
import { redactStringValue, redactValueDeep } from './redact.mjs';

const SENSITIVE_KEY_RE = /pass|secret|token|auth|cookie|key|credential|jwt|session|ssn|card/i;
const MAX_STRING_LEN = 300;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const READ_ONLY_POST_RE = /(?:^|\/|-|_|:)(?:read|reader|list|get|query|search|fetch|lookup|preview|summary|stats|metrics|snapshot|overview)(?:\/|$|-|_|:)|^\/mcp\/.*\/(?:me|page|count|counts|status)$/i;
const REMOTE_DB_PROVIDERS = new Set(['Supabase', 'Firestore', 'Firebase']);
const MAX_IN_FLIGHT = 500;
const MAX_SPANS_PER_TX = 200;

export function isLikelyReadOnlyPost(cleanPath, method = 'POST') {
  if (String(method || 'POST').toUpperCase() !== 'POST') return false;
  return READ_ONLY_POST_RE.test(String(cleanPath || ''));
}

const SENSITIVE_HEADER_RE = /(?:auth|cookie|token|secret|pass|key|session|credential|jwt|signature)/i;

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

function redactUnparsedBodyText(text) {
  return String(text || '')
    .replace(
      /(["']?[A-Za-z0-9_.\-]*(?:pass|secret|token|auth|cookie|key|credential|jwt|session|ssn|card)[A-Za-z0-9_.\-]*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^&\s\r\n,}\]]+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(name\s*=\s*"[^"]*(?:pass|secret|token|auth|cookie|key|credential|jwt|session|ssn|card)[^"]*"(?:\r?\n){1,2})([\s\S]*?)(\r?\n--|$)/gi,
      '$1[REDACTED]$3'
    );
}

function sanitizeCapturedBody(raw, contentType = '') {
  if (raw === null || raw === undefined) return null;
  const str = typeof raw === 'string' ? raw : String(raw);
  if (!str.trim()) return null;
  const clipped = str.slice(0, 16384);
  const ctype = String(contentType || '').toLowerCase();

  try {
    const parsed = JSON.parse(clipped);
    const outStr = JSON.stringify(sanitizeObject(parsed), null, 2);
    return outStr.length > 4096 ? outStr.slice(0, 4096) + '\n…' : outStr;
  } catch {
    if (
      ctype.includes('application/x-www-form-urlencoded') ||
      (!clipped.trimStart().startsWith('{') && !clipped.trimStart().startsWith('[') && /^[^=\s]+=[^&\s]*(?:&[^=\s]+=[^&\s]*)*$/.test(clipped.trim()))
    ) {
      try {
        const sp = new URLSearchParams(clipped);
        const masked = new URLSearchParams();
        for (const [k, v] of sp.entries()) {
          masked.append(k, SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : clampStr(v, 200));
        }
        const outForm = masked.toString();
        return outForm.length > 2048 ? outForm.slice(0, 2048) + '…' : outForm;
      } catch {
        // Fall through to text redaction
      }
    }
    const redacted = redactUnparsedBodyText(clipped);
    return redacted.length > 2048 ? redacted.slice(0, 2048) + '…' : redacted;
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
  constructor({ maxEvents = 500, maxRequests = 200, maxTransactions = 100, maxRaceAlerts = 50, maxRemoteDbOps = 120, maxRuntimeIssues = 50, maxProvenanceAlerts = 60 } = {}) {
    this.maxEvents = maxEvents;
    this.maxRequests = maxRequests;
    this.maxTransactions = maxTransactions;
    this.maxRaceAlerts = maxRaceAlerts;
    this.maxRemoteDbOps = maxRemoteDbOps;
    this.maxRuntimeIssues = maxRuntimeIssues;
    this.maxProvenanceAlerts = maxProvenanceAlerts;

    this.events = [];
    this.requests = [];
    this.transactions = [];
    this.raceAlerts = [];
    this.remoteDbOps = [];
    this.runtimeIssues = [];
    this.provenanceAlerts = [];
    this.queryDiagnostics = [];
    this.streamFrames = [];
    this.mobileLogs = [];
    this.maxMobileLogs = 1000;
    this.isRemoteDb = false;
    this.pinnedFocus = null;
    this._recentRemoteWrites = [];
    this.observedEnvKeys = new Set();
    this.designSnapshots = new Map();
    this.maxDesignRoutes = 20;
    this.navObservations = new Map();
    this.maxNavObservations = 500;
    this.accessObservations = [];
    this.maxAccessObservations = 400;
    this._recentRedirects = [];
    this.pageSnapshots = new Map();
    this.maxPageSnapshots = 60;
    this.flowPersona = 'unlabeled';
    this.flowLogs = [];
    this.maxFlowLogs = 250;
    this.liveDigests = [];
    this.maxLiveDigests = 30;
    this.liveStatus = {
      active: false,
      level: 0,
      fps: null,
      dropped: { events: 0, watches: 0, bytes: 0, stacks: 0 },
    };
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

  upsertRuntimeIssue(raw = {}) {
    const source = clampStr(String(raw.source || 'runtime'), 40);
    const severity = raw.severity === 'warning' || raw.level === 'warning' ? 'warning' : 'error';
    const title = clampStr(String(raw.title || raw.message || '런타임 오류 감지'), 240);
    const detail = raw.detail ? clampStr(String(raw.detail), 800) : (raw.text ? clampStr(String(raw.text), 800) : null);
    const url = raw.url ? clampStr(String(raw.url).split('?')[0], 240) : null;
    const stack = raw.stack ? clampStr(String(raw.stack), 800) : null;
    const issueCountHint = Number.isInteger(raw.issueCount) && raw.issueCount > 0 ? raw.issueCount : 1;
    const fingerprint = clampStr(String(raw.fingerprint || `${source}:${title}`), 160);
    const nowIso = raw.ts || new Date().toISOString();

    if (raw.resolved === true) {
      const idx = this.runtimeIssues.findIndex((i) => i.fingerprint === fingerprint);
      if (idx >= 0) {
        const [removed] = this.runtimeIssues.splice(idx, 1);
        this.broadcast({ kind: 'runtime-issue-resolved', fingerprint, id: removed.id });
      }
      return null;
    }

    const existing = this.runtimeIssues.find((i) => i.fingerprint === fingerprint);
    let issue;
    if (existing) {
      const isOverlay = source === 'nextjs-overlay' || source === 'vite-overlay';
      existing.count = isOverlay ? issueCountHint : Math.max(existing.count + 1, issueCountHint);
      existing.ts = nowIso;
      existing.severity = severity;
      existing.title = title;
      if (detail) existing.detail = detail;
      if (url) existing.url = url;
      if (stack) existing.stack = stack;
      issue = existing;
    } else {
      issue = {
        id: crypto.randomUUID(),
        fingerprint,
        ts: nowIso,
        source,
        severity,
        title,
        detail,
        url,
        stack,
        status: Number.isInteger(raw.status) ? raw.status : null,
        count: issueCountHint,
      };
      pushCapped(this.runtimeIssues, issue, this.maxRuntimeIssues);
    }

    this.broadcast({ kind: 'runtime-issue', issue });
    return issue;
  }

  recordDesignSnapshot(raw = {}) {
    const clean = sanitizeDesignSnapshot(raw);
    if (!clean.blocks.length) return null;
    if (!this.designSnapshots.has(clean.route) && this.designSnapshots.size >= this.maxDesignRoutes) {
      const oldestKey = this.designSnapshots.keys().next().value;
      if (oldestKey !== undefined) this.designSnapshots.delete(oldestKey);
    }
    this.designSnapshots.set(clean.route, clean);
    this.broadcast({ kind: 'design-snapshot', route: clean.route, count: clean.blocks.length });
    return { route: clean.route, count: clean.blocks.length };
  }

  recordFlowLog({ tag = 'NAV', cls = 'NAV', msg = '', route = null, from = null, status = null } = {}) {
    const entry = {
      id: crypto.randomUUID(),
      ts: new Date().toISOString(),
      tag: clampStr(String(tag || 'NAV'), 20),
      cls: ['NAV', 'AUTH', 'ERR', 'SNAP'].includes(cls) ? cls : 'NAV',
      msg: redactStringValue(clampStr(String(msg || ''), 280)),
      route: route ? clampStr(String(route).split('?')[0], 180) : null,
      from: from ? clampStr(String(from).split('?')[0], 180) : null,
      status: Number.isInteger(status) ? status : null,
    };
    pushCapped(this.flowLogs, entry, this.maxFlowLogs);
    this.broadcast({ kind: 'flow-log', entry });
    return entry;
  }

  setFlowPersona(rawLabel) {
    const s = String(rawLabel || 'unlabeled').trim();
    const valid = s === 'unlabeled' || s === 'anon' || s === 'user' || /^role:[A-Za-z0-9._-]{1,40}$/.test(s);
    const label = valid ? s : 'unlabeled';
    this.flowPersona = label;
    this.recordFlowLog({ tag: 'AUTH', cls: 'AUTH', msg: `세션 역할 라벨 설정: ${label}` });
    this.broadcast({ kind: 'flow-updated', reason: 'persona', persona: label });
    return { persona: label };
  }

  recordNavObservation({ from, to, cause = 'push' } = {}) {
    const cleanFrom = typeof from === 'string' ? from.split('?')[0].split('#')[0].slice(0, 180) : '';
    const cleanTo = typeof to === 'string' ? to.split('?')[0].split('#')[0].slice(0, 180) : '';
    if (!cleanTo) return null;
    if (cleanFrom && cleanFrom !== cleanTo) {
      const key = `${cleanFrom}->${cleanTo}`;
      const existing = this.navObservations.get(key);
      const safeCause = ['push', 'replace', 'pop', 'load', 'hash'].includes(cause) ? cause : 'push';
      if (existing) {
        existing.count += 1;
        existing.lastTs = Date.now();
        if (!existing.causes.includes(safeCause)) existing.causes.push(safeCause);
      } else {
        if (this.navObservations.size >= this.maxNavObservations) {
          const oldest = this.navObservations.keys().next().value;
          if (oldest !== undefined) this.navObservations.delete(oldest);
        }
        this.navObservations.set(key, {
          from: cleanFrom,
          to: cleanTo,
          cause: safeCause,
          causes: [safeCause],
          count: 1,
          lastTs: Date.now(),
        });
      }
      this.recordFlowLog({
        tag: 'NAV',
        cls: 'NAV',
        msg: `${safeCause} ${cleanFrom} -> ${cleanTo}`,
        from: cleanFrom,
        route: cleanTo,
      });
      this.broadcast({ kind: 'flow-updated', reason: 'nav', from: cleanFrom, to: cleanTo });
    }
    return { from: cleanFrom, to: cleanTo };
  }

  getNavObservations() {
    return [...this.navObservations.values()];
  }

  recordPageSnapshot(raw = {}) {
    const route = typeof raw.route === 'string' ? raw.route.split('?')[0].split('#')[0].slice(0, 180) : '/';
    const rawHtml = typeof raw.html === 'string' ? raw.html.slice(0, 96 * 1024) : '';
    if (!rawHtml.trim()) return null;
    // Double-layer sanitize + strip remote/http image src so thumbnail srcdoc iframe never makes network requests
    let cleanHtml = sanitizeDesignHtml(rawHtml)
      .replace(/<img\b([^>]*?)\bsrc\s*=\s*(?:"(?!data:image\/(?:png|jpeg|webp);base64,)[^"]*"|'(?!data:image\/(?:png|jpeg|webp);base64,)[^']*'|[^\s>]+)/gi, '<img$1 data-ov-img-stripped="1"')
      .replace(/url\(\s*['"]?https?:[^)]+\)/gi, 'none');
    if (cleanHtml.length > 96 * 1024) cleanHtml = cleanHtml.slice(0, 96 * 1024);
    const viewport = raw.viewport && typeof raw.viewport === 'object'
      ? { w: Math.max(120, Math.min(2560, Math.round(Number(raw.viewport.w) || 1280))), h: Math.max(120, Math.min(2560, Math.round(Number(raw.viewport.h) || 800))) }
      : { w: 1280, h: 800 };
    const snap = {
      route,
      html: cleanHtml,
      viewport,
      capturedAt: raw.capturedAt || new Date().toISOString(),
    };
    if (this.pageSnapshots.has(route)) this.pageSnapshots.delete(route);
    else if (this.pageSnapshots.size >= this.maxPageSnapshots) {
      const oldest = this.pageSnapshots.keys().next().value;
      if (oldest !== undefined) this.pageSnapshots.delete(oldest);
    }
    this.pageSnapshots.set(route, snap);
    this.recordFlowLog({
      tag: 'SNAP',
      cls: 'SNAP',
      msg: `페이지 썸네일 캡처 ${route} (${Math.max(1, Math.round(cleanHtml.length / 1024))}KB)`,
      route,
    });
    this.broadcast({ kind: 'page-snapshot', route, capturedAt: snap.capturedAt });
    return { route, bytes: cleanHtml.length, capturedAt: snap.capturedAt };
  }

  getPageSnapshot(routeOrPattern) {
    if (!routeOrPattern) return null;
    return this.pageSnapshots.get(routeOrPattern) || null;
  }

  recordLiveDigest(raw = {}) {
    const clean = redactValueDeep(raw);
    const digest = {
      seq: Number.isInteger(clean.seq) ? clean.seq : this.liveDigests.length + 1,
      ts: clean.ts || new Date().toISOString(),
      t0: typeof clean.t0 === 'number' ? clean.t0 : Date.now() - 1000,
      t1: typeof clean.t1 === 'number' ? clean.t1 : Date.now(),
      level: Number.isInteger(clean.level) ? Math.max(0, Math.min(3, clean.level)) : 0,
      fps: typeof clean.fps === 'number' ? Math.round(clean.fps * 10) / 10 : null,
      frameMs: clean.frameMs && typeof clean.frameMs === 'object' ? clean.frameMs : null,
      longFrames: Number.isInteger(clean.longFrames) ? clean.longFrames : 0,
      commits: Number.isInteger(clean.commits) ? clean.commits : 0,
      overheadMs: typeof clean.overheadMs === 'number' ? Math.round(clean.overheadMs * 100) / 100 : null,
      sources: Array.isArray(clean.sources) ? clean.sources.slice(0, 32) : [],
      fns: Array.isArray(clean.fns) ? clean.fns.slice(0, 64) : [],
      watches: clean.watches && typeof clean.watches === 'object' ? clean.watches : {},
      events: Array.isArray(clean.events) ? clean.events.slice(0, 50) : [],
      dropped: clean.dropped && typeof clean.dropped === 'object'
        ? {
            events: Number(clean.dropped.events) || 0,
            watches: Number(clean.dropped.watches) || 0,
            bytes: Number(clean.dropped.bytes) || 0,
            stacks: Number(clean.dropped.stacks) || 0,
          }
        : { events: 0, watches: 0, bytes: 0, stacks: 0 },
    };
    pushCapped(this.liveDigests, digest, this.maxLiveDigests);
    this.liveStatus = {
      active: true,
      level: digest.level,
      fps: digest.fps,
      overheadMs: digest.overheadMs,
      dropped: digest.dropped,
      updatedAt: digest.ts,
    };
    this.broadcast({ kind: 'live-digest', digest });
    return digest;
  }

  getLiveSnapshot({ seconds = 30 } = {}) {
    const clamped = Math.max(1, Math.min(30, Number(seconds) || 30));
    const items = this.liveDigests.slice(-clamped);
    return {
      basis: 'OBSERVED',
      status: this.liveStatus,
      items,
    };
  }

  setRemoteDb(flag) {
    this.isRemoteDb = Boolean(flag);
  }

  recordStreamFrame(raw = {}) {
    const kind = raw.kind === 'ws' ? 'ws' : 'sse';
    const dataStr = sanitizeCapturedBody(String(raw.data || '').slice(0, 2048), 'text/plain') || '';
    const frame = {
      id: crypto.randomUUID(),
      ts: raw.ts || new Date().toISOString(),
      kind,
      traceId: raw.traceId ? clampStr(String(raw.traceId), 120) : null,
      url: raw.url ? clampStr(String(raw.url).split('?')[0], 200) : '/',
      direction: raw.direction === 'out' ? 'out' : 'in',
      ttfbMs: typeof raw.ttfbMs === 'number' ? raw.ttfbMs : null,
      index: Number.isInteger(raw.index) ? raw.index : null,
      data: dataStr,
    };
    pushCapped(this.streamFrames, frame, 120);
    this.broadcast({ kind: 'stream-frame', frame });
    return frame;
  }

  evaluateDiagnosticsForTrace(traceId, route = null) {
    if (!traceId) return [];
    const spans = this.transactions
      .filter((t) => t.traceId === traceId)
      .flatMap((t) => t.spans || []);
    if (!spans.length) return [];
    const found = diagnoseTraceQueries(spans, { traceId, route, isRemoteDb: this.isRemoteDb });
    for (const diag of found) {
      const idx = this.queryDiagnostics.findIndex((d) => d.id === diag.id);
      if (idx >= 0) {
        this.queryDiagnostics[idx] = diag;
      } else {
        pushCapped(this.queryDiagnostics, diag, 80);
      }
      this.broadcast({ kind: 'query-diagnostic', diagnostic: diag });
    }
    return found;
  }

  buildWaterfall(traceId) {
    if (!traceId) return null;
    const req = this.requests.find((r) => r.traceId === traceId);
    if (!req) return null;
    const clientOffset = typeof req.clientOffsetMs === 'number' && req.clientOffsetMs > 0 ? req.clientOffsetMs : 0;
    const proxyStartRel = Math.round(clientOffset * 10) / 10;
    const proxyDur = typeof req.durationMs === 'number'
      ? req.durationMs
      : (typeof req.endMs === 'number' ? Math.max(0, req.endMs - req.startMs) : 0);
    const proxyEndRel = Math.round((proxyStartRel + proxyDur) * 10) / 10;

    const lanes = [];
    if (req.interactionId || clientOffset > 0) {
      const uiEvt = req.interactionId
        ? this.events.find((e) => e.interactionId === req.interactionId || e.payload?.interactionId === req.interactionId)
        : null;
      lanes.push({
        kind: 'ui',
        label: uiEvt ? `${uiEvt.kind}: ${uiEvt.handler || uiEvt.tag || 'UI'}` : 'UI Interaction',
        startMs: 0,
        endMs: Math.round(clientOffset * 10) / 10,
        durationMs: Math.round(clientOffset * 10) / 10,
      });
    }

    lanes.push({
      kind: 'http',
      label: `${req.method} ${req.path}`,
      status: req.status,
      startMs: proxyStartRel,
      endMs: proxyEndRel,
      durationMs: Math.round(proxyDur * 10) / 10,
    });

    for (const ev of this.events) {
      if (ev.channel === 'LIVE SERVER' && ev.kind === 'network' && ev.payload?.parentTraceId === traceId) {
        const offset = typeof ev.payload?.serverOffsetMs === 'number' ? ev.payload.serverOffsetMs : 0;
        const dur = typeof ev.durationMs === 'number' ? ev.durationMs : 0;
        const sMs = Math.round((proxyStartRel + offset) * 10) / 10;
        lanes.push({
          kind: 'server-fetch',
          label: `${ev.method || 'GET'} ${ev.host ? ev.host + ' ' : ''}${ev.url || '/'}`,
          status: ev.status,
          startMs: sMs,
          endMs: Math.round((sMs + dur) * 10) / 10,
          durationMs: Math.round(dur * 10) / 10,
        });
      }
    }

    const txs = this.transactions.filter((t) => t.traceId === traceId);
    for (const tx of txs) {
      for (const sp of tx.spans || []) {
        const offset = typeof sp.serverOffsetMs === 'number' ? sp.serverOffsetMs : (sp.offsetMs || 0);
        const dur = typeof sp.durationMs === 'number' ? sp.durationMs : 0;
        const sMs = Math.round((proxyStartRel + offset) * 10) / 10;
        lanes.push({
          kind: 'db',
          driver: sp.driver || null,
          op: sp.op,
          table: sp.table || null,
          hasLock: Boolean(sp.hasLock),
          isOutsideTx: Boolean(sp.isOutsideTx),
          status: sp.status,
          label: `${sp.driver ? '[' + sp.driver + '] ' : ''}${sp.op}${sp.table ? ' ' + sp.table : ''}`,
          startMs: sMs,
          endMs: Math.round((sMs + dur) * 10) / 10,
          durationMs: Math.round(dur * 10) / 10,
        });
      }
    }

    const totalMs = Math.max(1, ...lanes.map((l) => l.endMs || 0));
    const diagnostics = this.queryDiagnostics.filter((d) => d.traceId === traceId);
    return {
      traceId,
      route: req.routeKey || req.path,
      method: req.method,
      status: req.status,
      totalMs: Math.round(totalMs * 10) / 10,
      lanes,
      diagnostics,
    };
  }

  getDesignSnapshots() {
    return [...this.designSnapshots.values()];
  }

  setPinnedFocus(raw = null) {
    if (!raw || typeof raw !== 'object' || raw.pinned === null) {
      this.pinnedFocus = null;
      this.broadcast({ kind: 'focus-updated', focus: null });
      return null;
    }
    const p = raw.pinned && typeof raw.pinned === 'object' ? raw.pinned : raw;
    const pinned = {
      tag: p.tag ? clampStr(String(p.tag), 60) : null,
      role: p.role ? clampStr(String(p.role), 40) : null,
      handler: p.handler ? clampStr(String(p.handler), 160) : null,
      file: p.file || p.fileKey ? clampStr(String(p.file || p.fileKey), 240) : null,
      line: Number.isInteger(p.line) && p.line > 0 ? p.line : 1,
      route: p.route ? clampStr(String(p.route), 240) : (raw.route ? clampStr(String(raw.route), 240) : null),
      summary: p.summary ? clampStr(String(p.summary), 240) : null,
      estimated: Boolean(p.estimated),
      props: p.props ? sanitizeObject(p.props) : null,
      hooks: p.hooks ? sanitizeObject(p.hooks) : null,
      rerendersPerSec: typeof p.rerendersPerSec === 'number' ? Math.round(p.rerendersPerSec * 10) / 10 : null,
    };
    const execPath = Array.isArray(raw.execPath)
      ? raw.execPath.slice(0, 12).map((st) => ({
          kind: st?.kind ? clampStr(String(st.kind), 40) : 'step',
          label: st?.label ? clampStr(String(st.label), 140) : '',
          fileKey: st?.fileKey ? clampStr(String(st.fileKey), 240) : null,
          line: Number.isInteger(st?.line) && st.line > 0 ? st.line : null,
          apiPath: st?.apiPath ? clampStr(String(st.apiPath), 200) : null,
        }))
      : [];
    this.pinnedFocus = {
      pinned,
      execPath,
      route: raw.route ? clampStr(String(raw.route), 240) : pinned.route,
      updatedAt: new Date().toISOString(),
    };
    this.broadcast({ kind: 'focus-updated', focus: this.pinnedFocus });
    return this.pinnedFocus;
  }

  getPinnedFocus() {
    return this.pinnedFocus;
  }

  recordMobileLog(raw = {}) {
    const channel = clampStr(String(raw.channel || 'LOGCAT').toUpperCase(), 24);
    const level = clampStr(String(raw.level || 'info').toLowerCase(), 16);
    const tag = clampStr(String(raw.tag || 'mobile'), 48);
    const msgRaw = redactStringValue(String(raw.message || '').replace(/[\r\n]+/g, ' ').trim());
    const message = msgRaw.length > 400 ? msgRaw.slice(0, 400) + '…' : msgRaw;
    if (!message) return null;
    const item = {
      id: crypto.randomUUID(),
      ts: raw.ts || new Date().toISOString(),
      basis: 'OBSERVED',
      channel,
      level,
      tag,
      message,
    };
    pushCapped(this.mobileLogs, item, this.maxMobileLogs);
    this.broadcast({ kind: 'mobile-log', item });
    return item;
  }

  recordProvenanceAlert(raw = {}) {
    const kind = clampStr(String(raw.kind || 'client-silent-fallback'), 60);
    const route = raw.route ? clampStr(String(raw.route).split('?')[0], 240) : null;
    const file = raw.file ? clampStr(String(raw.file), 240) : null;
    const traceId = raw.traceId ? clampStr(String(raw.traceId), 120) : null;
    const fingerprint = `${kind}:${route || file || ''}:${traceId || ''}`;
    const existing = this.provenanceAlerts.find((a) => a.fingerprint === fingerprint);
    if (existing) {
      existing.ts = raw.ts || new Date().toISOString();
      return existing;
    }
    const prov = raw.provenance && typeof raw.provenance === 'object' ? raw.provenance : {};
    const alert = {
      id: crypto.randomUUID(),
      fingerprint,
      ts: raw.ts || new Date().toISOString(),
      basis: 'OBSERVED',
      kind,
      provenance: {
        origin: clampStr(String(prov.origin || (kind === 'msw-mock-intercepted' ? 'mock' : 'unknown')), 30),
        environment: clampStr(String(prov.environment || 'local'), 30),
        contentKind: clampStr(String(prov.contentKind || (kind === 'msw-mock-intercepted' ? 'synthetic' : 'unknown')), 30),
        certainty: 'observed',
      },
      route,
      file,
      line: Number.isInteger(raw.line) ? raw.line : null,
      traceId,
      summary: clampStr(String(raw.summary || '런타임 데이터 출처 이상 신호 관측'), 280),
      evidence: Array.isArray(raw.evidence)
        ? raw.evidence.slice(0, 6).map((e) => clampStr(String(e), 240))
        : [],
    };
    pushCapped(this.provenanceAlerts, alert, this.maxProvenanceAlerts);
    this.broadcast({ kind: 'provenance-alert', alert });
    return alert;
  }

  recordEvent(raw = {}) {
    if (raw && raw.kind === 'design-snapshot') {
      return this.recordDesignSnapshot(raw.payload || raw);
    }
    if (raw && raw.kind === 'page-snapshot') {
      return this.recordPageSnapshot(raw.payload || raw);
    }
    if (raw && raw.kind === 'rt-batch') {
      return this.recordLiveDigest(raw.payload || raw);
    }
    if (raw && raw.kind === 'route') {
      this.recordNavObservation({ from: raw.from || null, to: raw.route || '/', cause: raw.cause || 'push' });
    }
    if (raw && raw.kind === 'runtime-issue' && raw.resolved === true) {
      this.upsertRuntimeIssue(raw);
      return null;
    }
    if (raw && raw.kind === 'ws-frame') {
      return this.recordStreamFrame({
        kind: 'ws',
        url: raw.url || raw.route || '/',
        direction: raw.direction === 'out' ? 'out' : 'in',
        data: raw.data || raw.text || '',
        ts: raw.ts,
      });
    }
    if (raw && raw.kind === 'rerender-warning') {
      this.upsertRuntimeIssue({
        fingerprint: `rerender:${raw.component || 'component'}:${raw.route || '/'}`,
        source: 'react-rerender',
        severity: 'warning',
        title: `과도한 리렌더 감지: ${raw.component || 'Component'} (${raw.rate || 15}+회/초)`,
        detail: raw.file ? `${raw.file}:${raw.line || 1}` : (raw.route || null),
        url: raw.route || null,
        ts: raw.ts,
      });
      return null;
    }
    if (raw && (raw.kind === 'msw-mock-intercepted' || raw.kind === 'client-silent-fallback')) {
      const targetUrl = raw.url ? clampStr(String(raw.url).split('?')[0], 200) : (raw.route || '/');
      const isMsw = raw.kind === 'msw-mock-intercepted';
      this.recordProvenanceAlert({
        kind: raw.kind,
        route: targetUrl,
        file: raw.sourceFile || raw.file || null,
        line: Number.isInteger(raw.line) ? raw.line : null,
        traceId: raw.traceId || null,
        provenance: {
          origin: isMsw ? 'mock' : 'fixture',
          environment: 'local',
          contentKind: 'synthetic',
          certainty: 'observed',
        },
        summary: raw.summary || (isMsw
          ? `MSW Service Worker 모의 응답 가로채기 관측 (${raw.method || 'GET'} ${targetUrl})`
          : `클라이언트 네트워크 실패 직후 사일런트 폴백 상태 갱신 관측 (${targetUrl})`),
        evidence: Array.isArray(raw.evidence)
          ? raw.evidence
          : [isMsw ? `mockServiceWorker / x-powered-by: msw on ${raw.method || 'GET'} ${targetUrl} (HTTP ${raw.status ?? '-'})` : `Silent fallback observed on ${targetUrl}`],
      });
    }

    const evt = {
      id: crypto.randomUUID(),
      elementId: raw.id ? clampStr(String(raw.id), 120) : null,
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
      host: raw.host ? clampStr(String(raw.host), 140) : null,
      origin: raw.origin ? clampStr(String(raw.origin), 180) : null,
      provider: raw.provider ? clampStr(String(raw.provider), 60) : null,
      tableHint: raw.tableHint ? clampStr(String(raw.tableHint), 100) : null,
      queryHash: raw.queryHash ? clampStr(String(raw.queryHash), 32) : null,
      method: raw.method ? clampStr(String(raw.method)).toUpperCase() : null,
      url: raw.url ? clampStr(String(raw.url).split('?')[0]) : null,
      status: Number.isInteger(raw.status) ? raw.status : null,
      durationMs: typeof raw.durationMs === 'number' ? Math.round(raw.durationMs * 10) / 10 : null,
      traceId: raw.traceId ? clampStr(String(raw.traceId)) : null,
      interactionId: raw.interactionId ? clampStr(String(raw.interactionId), 120) : null,
      level: raw.level ? clampStr(String(raw.level), 20) : null,
      message: raw.message ? clampStr(String(raw.message), 300) : null,
      stack: raw.stack ? clampStr(String(raw.stack), 800) : null,
      payload: raw.payload ? sanitizeObject(raw.payload) : null,
    };

    if (evt.kind === 'runtime-issue') {
      const issue = this.upsertRuntimeIssue({
        ts: evt.ts,
        fingerprint: raw.fingerprint,
        source: raw.source || raw.tag || 'runtime',
        severity: raw.severity || evt.level || 'error',
        title: raw.title || evt.message || evt.text,
        detail: raw.detail || evt.text,
        url: evt.url,
        stack: evt.stack,
        status: evt.status,
        issueCount: raw.issueCount,
      });
      if (issue) {
        if (!evt.level) evt.level = issue.severity;
        if (!evt.message) evt.message = issue.title;
      }
    }

    if (evt.kind === 'network' && evt.traceId) {
      const existingReq = this.inFlight.get(evt.traceId) || this.requests.find((r) => r.traceId === evt.traceId);
      if (existingReq) {
        if (evt.route && !existingReq.clientRoute) existingReq.clientRoute = evt.route;
        if (typeof raw.clientStartMs === 'number' && Number.isFinite(raw.clientStartMs)) {
          existingReq.clientStartMs = Math.round(raw.clientStartMs * 10) / 10;
        }
        if (typeof raw.clientEndMs === 'number' && Number.isFinite(raw.clientEndMs)) {
          existingReq.clientEndMs = Math.round(raw.clientEndMs * 10) / 10;
        }
        if (raw.interactionId) existingReq.interactionId = clampStr(String(raw.interactionId), 120);
        if (typeof raw.clientOffsetMs === 'number' && Number.isFinite(raw.clientOffsetMs)) {
          existingReq.clientOffsetMs = Math.round(raw.clientOffsetMs * 10) / 10;
        }
        this.broadcast({ kind: 'request-meta', request: existingReq });
        return evt;
      }
    }

    pushCapped(this.events, evt, this.maxEvents);
    this.broadcast({ kind: 'event', event: evt });

    if (evt.kind === 'network') {
      if (typeof evt.status === 'number' && evt.status >= 500) {
        this.upsertRuntimeIssue({
          fingerprint: `http5xx:${evt.method || 'GET'}:${evt.host || ''}${evt.route || evt.url || ''}`,
          source: 'http-5xx',
          severity: 'error',
          title: `HTTP ${evt.status} ${evt.method || 'GET'} ${evt.host ? evt.host + ' ' : ''}${evt.route || evt.url || ''}`.trim(),
          detail: evt.message || evt.text || null,
          url: evt.url,
          status: evt.status,
          ts: evt.ts,
        });
      }

      if (evt.provider && REMOTE_DB_PROVIDERS.has(evt.provider)) {
        const hasClientWindow =
          typeof raw.clientStartMs === 'number' &&
          Number.isFinite(raw.clientStartMs) &&
          typeof raw.clientEndMs === 'number' &&
          Number.isFinite(raw.clientEndMs) &&
          raw.clientEndMs >= raw.clientStartMs;
        const dur = typeof evt.durationMs === 'number' ? evt.durationMs : 0;
        const rawEndMs = hasClientWindow ? raw.clientEndMs : evt.monoMs;
        const rawStartMs = hasClientWindow ? raw.clientStartMs : Math.max(0, rawEndMs - dur);
        const targetPath = evt.url || evt.route || '/';
        const methodUpper = evt.method || 'GET';
        const mutating = MUTATING_METHODS.has(methodUpper) && !isLikelyReadOnlyPost(targetPath, methodUpper);
        const op = {
          id: evt.id,
          ts: evt.ts,
          startMs: Math.round(rawStartMs * 10) / 10,
          endMs: Math.round(rawEndMs * 10) / 10,
          provider: evt.provider,
          host: evt.host || null,
          tableHint: evt.tableHint || null,
          queryHash: evt.queryHash || null,
          method: methodUpper,
          route: targetPath,
          url: evt.url || '/',
          status: evt.status,
          durationMs: evt.durationMs,
          mutating,
        };
        pushCapped(this.remoteDbOps, op, this.maxRemoteDbOps);
        this.broadcast({ kind: 'remote-db-op', op });

        if (mutating && evt.status !== 404 && evt.status !== 405 && evt.status !== 401 && evt.status !== 403) {
          this._recentRemoteWrites = this._recentRemoteWrites.filter((w) => op.endMs - w.endMs <= 5000);
          const targetKey = `${op.provider}:${op.host || ''}:${op.url || op.route}${op.queryHash ? '#' + op.queryHash : ''}`;
          const peer = this._recentRemoteWrites.find(
            (w) => w.targetKey === targetKey && w.id !== op.id && op.startMs < w.endMs && op.endMs > w.startMs
          );
          if (peer) {
            const overlap = Math.max(1, Math.round((Math.min(peer.endMs, op.endMs) - Math.max(peer.startMs, op.startMs)) * 10) / 10);
            const raceAlert = {
              id: crypto.randomUUID(),
              ts: op.ts,
              source: 'browser-remote',
              provider: op.provider,
              route: targetKey,
              method: op.method,
              reqIds: [peer.id, op.id],
              overlapMs: overlap,
              hasObservedLock: false,
              hasStaticLock: false,
              hasStaticTx: false,
              lockStatus: 'unverified-concurrency',
              verdict: `원격 ${op.provider} 동시 변경 요청 2건 이상 중첩 — 낙관적 락·원자적 RPC/트랜잭션 확인 권장`,
              lanes: [
                { traceId: peer.id, label: `${peer.method} ${targetKey} #1`, startMs: peer.startMs, endMs: peer.endMs },
                { traceId: op.id, label: `${op.method} ${targetKey} #2`, startMs: op.startMs, endMs: op.endMs },
              ],
            };
            pushCapped(this.raceAlerts, raceAlert, this.maxRaceAlerts);
            this.broadcast({ kind: 'race-alert', raceAlert });
          }
          this._recentRemoteWrites.push({ ...op, targetKey });
        }
      }
    }

    return evt;
  }

  startProxyRequest({
    traceId = crypto.randomUUID(),
    interactionId = null,
    method = 'GET',
    path = '/',
    matchedApiRoute = null,
    matchedFile = null,
    hasStaticLock = false,
    hasStaticTx = false,
    isServerAction = false,
    serverActionName = null,
    chaosInjected = false,
    chaosSummary = null,
    reqHeaders = null,
    reqBody = null,
  } = {}) {
    const startMs = this._nowMs();
    const cleanMethod = String(method || 'GET').toUpperCase();
    const cleanPath = String(path || '/').split('?')[0];
    const routeKey = matchedApiRoute || cleanPath;
    const reqCtype = reqHeaders ? (reqHeaders['content-type'] || reqHeaders['Content-Type'] || '') : '';

    if (this.inFlight.size >= MAX_IN_FLIGHT) {
      const oldestKey = this.inFlight.keys().next().value;
      if (oldestKey) this.inFlight.delete(oldestKey);
    }

    const reqRec = {
      traceId,
      interactionId: interactionId ? clampStr(String(interactionId), 120) : null,
      clientOffsetMs: null,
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
      isServerAction: Boolean(isServerAction),
      serverActionName: serverActionName ? clampStr(String(serverActionName), 120) : null,
      chaosInjected: Boolean(chaosInjected),
      chaosSummary: chaosSummary ? clampStr(String(chaosSummary), 160) : null,
      reqHeaders: sanitizeHeaders(reqHeaders),
      reqBody: sanitizeCapturedBody(reqBody, reqCtype),
      resHeaders: null,
      resBody: null,
      status: 'pending',
      durationMs: null,
      error: null,
      channel: 'LIVE PROXY',
    };

    const overlapping = [];
    if (MUTATING_METHODS.has(cleanMethod) && !isLikelyReadOnlyPost(cleanPath, cleanMethod)) {
      for (const active of this.inFlight.values()) {
        if (MUTATING_METHODS.has(active.method) && active.path === cleanPath) {
          overlapping.push(active);
        }
      }
    }

    this.inFlight.set(traceId, reqRec);
    pushCapped(this.requests, reqRec, this.maxRequests);

    // Absorb any out-of-order browser network event already logged for this exact same-origin traceId.
    const dupIdx = this.events.findIndex((e) => e.kind === 'network' && e.traceId === traceId);
    if (dupIdx >= 0) {
      const [dup] = this.events.splice(dupIdx, 1);
      if (dup.route && !reqRec.clientRoute) reqRec.clientRoute = dup.route;
    }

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
    const reqCtype = rec.reqHeaders?.['content-type'] || '';
    const resCtype = resHeaders ? (resHeaders['content-type'] || resHeaders['Content-Type'] || '') : '';
    if (reqBody !== null && rec.reqBody === null) rec.reqBody = sanitizeCapturedBody(reqBody, reqCtype);
    if (resHeaders) rec.resHeaders = sanitizeHeaders(resHeaders);
    if (resBody !== null) rec.resBody = sanitizeCapturedBody(resBody, resCtype);

    // Derive page access observations for HTML/document requests or auth/redirect responses
    const isLikelyPageDoc =
      rec.method === 'GET' &&
      !rec.path.startsWith('/api/') &&
      !rec.path.startsWith('/_next/') &&
      !rec.path.startsWith('/__open_view__/') &&
      !/\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|json)$/i.test(rec.path) &&
      (String(resCtype).toLowerCase().includes('text/html') || status === 401 || status === 403 || status === 404 || (status >= 300 && status < 400));
    if (isLikelyPageDoc) {
      const locHeader = resHeaders ? (resHeaders.location || resHeaders.Location || null) : null;
      const cleanLoc = locHeader ? String(locHeader).split('?')[0].slice(0, 180) : null;
      let redirectLoop = false;
      const nowMs = Date.now();
      if (status >= 300 && status < 400) {
        this._recentRedirects = this._recentRedirects.filter((r) => nowMs - r.ts <= 2000);
        const hits = this._recentRedirects.filter((r) => r.route === rec.path).length;
        if (hits >= 1) redirectLoop = true;
        this._recentRedirects.push({ route: rec.path, location: cleanLoc, ts: nowMs });
      }
      pushCapped(
        this.accessObservations,
        {
          route: rec.path,
          status,
          location: cleanLoc,
          persona: this.flowPersona,
          ts: nowMs,
          redirectLoop,
        },
        this.maxAccessObservations,
      );
      if (status >= 300 && status < 400) {
        this.recordFlowLog({
          tag: redirectLoop ? 'LOOP' : 'AUTH',
          cls: redirectLoop ? 'ERR' : 'AUTH',
          msg: `GET ${rec.path} -> ${status}${cleanLoc ? ` redirect ${cleanLoc}` : ''} [${this.flowPersona}]`,
          route: rec.path,
          status,
        });
      } else if (status === 401 || status === 403 || status === 404) {
        this.recordFlowLog({
          tag: status === 404 ? '404 ERR' : 'AUTH',
          cls: status === 404 ? 'ERR' : 'AUTH',
          msg: `GET ${rec.path} -> HTTP ${status} [${this.flowPersona}]`,
          route: rec.path,
          status,
        });
      }
      this.broadcast({ kind: 'flow-updated', reason: 'access', route: rec.path, status });
    }

    const shouldRevoke =
      status === 400 ||
      status === 401 ||
      status === 403 ||
      status === 404 ||
      status === 405 ||
      status === 422 ||
      status === 499 ||
      status === 502 ||
      (typeof status === 'number' && status >= 300 && status < 400);

    if (shouldRevoke) {
      const revoked = this.raceAlerts.filter((a) => a.reqIds.includes(traceId));
      if (revoked.length > 0) {
        this.raceAlerts = this.raceAlerts.filter((a) => !a.reqIds.includes(traceId));
        for (const alert of revoked) {
          this.broadcast({ kind: 'race-revoked', alertId: alert.id, traceId, status });
        }
      }
    } else {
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
        this.broadcast({ kind: 'race-alert', raceAlert: alert });
      }
    }

    if (typeof status === 'number' && status >= 200 && status < 300 && !hasExplicitErrorBody(rec.resBody)) {
      const linkedTxs = this.transactions.filter((t) => t.traceId === traceId);
      const failedTx = linkedTxs.find(
        (t) => t.status === 'rolled-back' || (t.spans || []).some((s) => s.status === 'error' && !s.isOutsideTx)
      );
      if (failedTx) {
        this.recordProvenanceAlert({
          kind: 'server-masked-error',
          route: rec.routeKey || rec.path,
          file: rec.matchedFile || null,
          traceId,
          provenance: {
            origin: 'unknown',
            environment: 'local',
            contentKind: 'unknown',
            certainty: 'observed',
          },
          summary: `DB 오류/ROLLBACK 이후 HTTP ${status} 성공 응답 반환 (${rec.method} ${rec.path}) — 서버 폴백·오류 마스킹 확인 필요`,
          evidence: [
            `HTTP ${status} (${rec.method} ${rec.path}) with linked tx ${failedTx.txId} status=${failedTx.status}`,
            'Response body does not declare ok:false / success:false / error',
          ],
        });
      }
    }

    this.evaluateDiagnosticsForTrace(traceId, rec.routeKey || rec.path);
    this.broadcast({ kind: 'request-end', request: rec });
    return rec;
  }

  ingestServerSpan(raw = {}) {
    if (raw && Array.isArray(raw.spans)) {
      const events = [];
      const transactions = [];
      for (const item of raw.spans.slice(0, 64)) {
        if (!item || typeof item !== 'object') continue;
        const r = this.ingestServerSpan(item);
        if (r?.event) events.push(r.event);
        if (r?.transaction) transactions.push(r.transaction);
      }
      return { batched: true, count: events.length, events, transactions };
    }

    const rawEnvKey = typeof raw?.envKey === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.envKey.trim())
      ? raw.envKey.trim()
      : null;
    const clean = sanitizeObject(raw);
    const monoMs = this._nowMs();

    if (rawEnvKey) {
      this.observedEnvKeys.add(rawEnvKey);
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

    if (clean.kind === 'env-access') {
      if (rawEnvKey) this.broadcast({ kind: 'env-observed', envKey: rawEnvKey });
      return { event: null, transaction: null };
    }

    if (clean.kind === 'mobile-network') {
      const evt = this.recordEvent({
        kind: 'network',
        channel: 'MOBILE APP',
        method: clean.method || 'GET',
        host: clean.host || null,
        url: clean.url || '/',
        route: clean.route || null,
        status: Number.isInteger(clean.status) ? clean.status : null,
        durationMs: typeof clean.durationMs === 'number' ? clean.durationMs : null,
        message: clean.error || null,
        payload: clean,
      });
      return { event: evt, transaction: null };
    }

    if (clean.kind === 'mobile-log') {
      const item = this.recordMobileLog({
        channel: clean.channel || 'MOBILE APP',
        level: clean.level || 'info',
        tag: clean.tag || 'app',
        message: clean.message || clean.text || '',
      });
      const evt = this.recordEvent({
        kind: 'console',
        channel: 'MOBILE APP',
        level: clean.level || 'info',
        message: item?.message || clean.message || '',
      });
      return { event: evt, transaction: null, mobileLog: item };
    }

    if (clean.kind === 'server-fetch') {
      const evt = this.recordEvent({
        kind: 'network',
        channel: 'LIVE SERVER',
        method: clean.method || 'GET',
        host: clean.host || null,
        url: clean.url || '/',
        route: clean.route || null,
        provider: clean.provider || null,
        tableHint: clean.tableHint || null,
        queryHash: clean.queryHash || null,
        status: Number.isInteger(clean.status) ? clean.status : null,
        durationMs: typeof clean.durationMs === 'number' ? clean.durationMs : null,
        traceId: null, // Do not merge with incoming client HTTP traceId; attach via payload.parentTraceId.
        message: clean.error || null,
        payload: { ...clean, parentTraceId: clean.traceId || null },
      });
      return { event: evt, transaction: null };
    }

    const op = clean.op ? String(clean.op).toUpperCase() : String(clean.kind || 'SPAN').toUpperCase();
    const isDb =
      clean.kind === 'db' ||
      Boolean(clean.driver) ||
      Boolean(clean.txId) ||
      Boolean(clean.sql) ||
      ['BEGIN', 'SELECT', 'FOR UPDATE', 'INSERT', 'UPDATE', 'DELETE', 'COMMIT', 'ROLLBACK', 'TX', 'GET', 'SET', 'DEL', 'HGET', 'HGETALL', 'MGET'].includes(op);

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
      if (tx.spans.length < MAX_SPANS_PER_TX) {
        tx.spans.push({
          id: crypto.randomUUID(),
          driver: clean.driver ? clampStr(String(clean.driver), 40) : null,
          op,
          sql: clean.sql ? clampStr(String(clean.sql)) : null,
          table: clean.table ? clampStr(String(clean.table)) : null,
          queryShapeHash: clean.queryShapeHash ? clampStr(String(clean.queryShapeHash), 24) : null,
          queryParamHash: clean.queryParamHash ? clampStr(String(clean.queryParamHash), 24) : null,
          cacheStatus: clean.cacheStatus === 'HIT' || clean.cacheStatus === 'MISS' ? clean.cacheStatus : null,
          rowCount: typeof clean.rowCount === 'number' ? clean.rowCount : null,
          offsetMs,
          serverOffsetMs: typeof clean.serverOffsetMs === 'number' ? Math.round(clean.serverOffsetMs * 10) / 10 : null,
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
      }
      tx.endMs = Math.max(tx.endMs, monoMs + dur);
      if (op === 'COMMIT') tx.status = 'committed';
      else if ((op === 'ROLLBACK' || (clean.error && !clean.isOutsideTx)) && tx.status !== 'committed') {
        tx.status = 'rolled-back';
      }

      if (clean.traceId && (tx.status === 'rolled-back' || (clean.error && !clean.isOutsideTx))) {
        const linkedReq = this.requests.find((r) => r.traceId === clean.traceId);
        if (
          linkedReq &&
          typeof linkedReq.status === 'number' &&
          linkedReq.status >= 200 &&
          linkedReq.status < 300 &&
          !hasExplicitErrorBody(linkedReq.resBody)
        ) {
          this.recordProvenanceAlert({
            kind: 'server-masked-error',
            route: linkedReq.routeKey || linkedReq.path,
            file: linkedReq.matchedFile || clean.file || null,
            line: Number.isInteger(clean.line) ? clean.line : null,
            traceId: clean.traceId,
            provenance: {
              origin: 'unknown',
              environment: 'local',
              contentKind: 'unknown',
              certainty: 'observed',
            },
            summary: `DB 오류/ROLLBACK 이후 HTTP ${linkedReq.status} 성공 응답 반환 (${linkedReq.method} ${linkedReq.path}) — 서버 폴백·오류 마스킹 확인 필요`,
            evidence: [
              `HTTP ${linkedReq.status} (${linkedReq.method} ${linkedReq.path}) with linked tx ${tx.txId} status=${tx.status}`,
              'Response body does not declare ok:false / success:false / error',
            ],
          });
        }
      }

      if (clean.traceId) {
        this.evaluateDiagnosticsForTrace(clean.traceId, tx.route || null);
      }

      if (tx.hasLock && clean.traceId) {
        for (const alert of this.raceAlerts) {
          if (alert.reqIds.includes(clean.traceId)) {
            const changed = !alert.hasObservedLock || alert.lockStatus !== 'observed-db-lock';
            alert.hasObservedLock = true;
            alert.lockStatus = 'observed-db-lock';
            alert.verdict = '실제 서버 계측에서 FOR UPDATE 행 잠금 및 직렬화 대기가 관측되었습니다';
            if (changed) {
              this.broadcast({ kind: 'race-alert', raceAlert: alert });
            }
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
      text: clean.sql || rawEnvKey || clean.op || 'server execution',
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
      remoteDbOps: this.remoteDbOps.slice(-100),
      runtimeIssues: this.runtimeIssues.slice(-50),
      provenanceAlerts: this.provenanceAlerts.slice(-50),
      queryDiagnostics: this.queryDiagnostics.slice(-60),
      streamFrames: this.streamFrames.slice(-80),
      mobileLogs: this.mobileLogs.slice(-200),
      flowLogs: this.flowLogs.slice(-150),
      flowPersona: this.flowPersona,
      liveStatus: this.liveStatus,
      observedEnvKeys: [...this.observedEnvKeys],
    };
  }

  clear() {
    this.events = [];
    this.requests = [];
    this.transactions = [];
    this.raceAlerts = [];
    this.remoteDbOps = [];
    this.runtimeIssues = [];
    this.provenanceAlerts = [];
    this.queryDiagnostics = [];
    this.streamFrames = [];
    this.mobileLogs = [];
    this.navObservations.clear();
    this.accessObservations = [];
    this._recentRedirects = [];
    this.pageSnapshots.clear();
    this.flowLogs = [];
    this.liveDigests = [];
    this.liveStatus = {
      active: false,
      level: 0,
      fps: null,
      dropped: { events: 0, watches: 0, bytes: 0, stacks: 0 },
    };
    this.pinnedFocus = null;
    this._recentRemoteWrites = [];
    this.droppedSpans = 0;
    this.observedEnvKeys.clear();
    this.designSnapshots.clear();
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
