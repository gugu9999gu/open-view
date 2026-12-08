import crypto from 'node:crypto';

const MAX_TTL_MS = 10 * 60 * 1000; // 10 minutes hard upper bound
const MAX_DELAY_MS = 15_000;
const MAX_HITS = 50;
const MAX_RULES = 20;

const EXEMPT_PATH_RE = /^(?:\/__open_view__\/|\/_next\/static\/|\/@vite\/|\/__vite_ping$|\/favicon\.ico$)|hot-update\.json$/i;

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function matchPathPattern(pattern, pathname) {
  const p = String(pattern || '').trim();
  const target = String(pathname || '/').split('?')[0];
  if (!p || p === '*' || p === '/*') return true;
  if (!p.includes('*')) {
    return target === p || target.startsWith(p.endsWith('/') ? p : p + '/');
  }
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(target);
}

/**
 * In-memory only proxy fault & latency injector.
 * Enforces hard TTL (<= 10m), hit limits (<= 50), and static/internal path exemptions.
 */
export class ChaosEngine {
  constructor() {
    this.rules = [];
  }

  pruneExpired(now = Date.now()) {
    this.rules = this.rules.filter((r) => r.remainingHits > 0 && r.expiresAt > now);
  }

  listRules() {
    this.pruneExpired();
    return this.rules.map((r) => ({ ...r }));
  }

  addRule(raw = {}) {
    this.pruneExpired();
    if (this.rules.length >= MAX_RULES) {
      this.rules.shift();
    }
    const methodRaw = String(raw.method || 'ALL').trim().toUpperCase();
    const method = ['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(methodRaw) ? methodRaw : 'ALL';
    const pathPattern = String(raw.pathPattern || '/api/*').trim().slice(0, 180) || '/api/*';
    const delayMs = clampInt(raw.delayMs, 0, MAX_DELAY_MS, 0);
    let status = null;
    if (raw.status === 'abort') {
      status = 'abort';
    } else if (raw.status !== null && raw.status !== undefined && raw.status !== '') {
      const code = Number(raw.status);
      if (Number.isInteger(code) && code >= 400 && code <= 599) {
        status = code;
      }
    }
    const maxHits = clampInt(raw.maxHits ?? raw.remainingHits, 1, MAX_HITS, 5);
    const ttlMs = clampInt(raw.ttlMs, 1000, MAX_TTL_MS, MAX_TTL_MS);

    const rule = {
      id: 'chaos-' + crypto.randomBytes(6).toString('hex'),
      method,
      pathPattern,
      delayMs,
      status,
      maxHits,
      remainingHits: maxHits,
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + ttlMs,
    };
    this.rules.push(rule);
    return { ...rule };
  }

  removeRule(id) {
    const before = this.rules.length;
    this.rules = this.rules.filter((r) => r.id !== id);
    return this.rules.length < before;
  }

  clearAll() {
    const count = this.rules.length;
    this.rules = [];
    return count;
  }

  /**
   * Matches an incoming proxy request against active rules and consumes 1 hit if matched.
   */
  consumeMatch(method, pathname) {
    const cleanPath = String(pathname || '/').split('?')[0];
    if (EXEMPT_PATH_RE.test(cleanPath)) return null;
    this.pruneExpired();
    const upperMethod = String(method || 'GET').toUpperCase();
    for (const rule of this.rules) {
      if (rule.method !== 'ALL' && rule.method !== upperMethod) continue;
      if (!matchPathPattern(rule.pathPattern, cleanPath)) continue;
      rule.remainingHits -= 1;
      const snapshot = {
        id: rule.id,
        method: rule.method,
        pathPattern: rule.pathPattern,
        delayMs: rule.delayMs,
        status: rule.status,
        remainingHitsAfter: rule.remainingHits,
      };
      this.pruneExpired();
      return snapshot;
    }
    return null;
  }
}
