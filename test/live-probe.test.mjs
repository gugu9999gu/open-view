import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import rtSdk from '../lib/realtime-sdk.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const probeSrc = fs.readFileSync(path.join(here, '..', 'public', 'rt-probe.js'), 'utf8');

function bootFakeBrowser() {
  const posted = [];
  const rafQueue = [];
  let now = 1000;
  const fakeWindow = {
    performance: { now: () => now },
    parent: {
      postMessage(msg, origin) {
        posted.push({ msg, origin });
      },
    },
    requestAnimationFrame(cb) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    setInterval(cb) {
      return { cb };
    },
    clearInterval() {},
    setTimeout(cb) {
      return { cb };
    },
    WebSocket: class FakeWS {
      constructor() { this._l = {}; }
      addEventListener(t, f) { (this._l[t] ||= []).push(f); }
      emit(t, ev) { for (const f of this._l[t] || []) f(ev); }
    },
    EventSource: class FakeES {
      constructor() { this._l = {}; }
      addEventListener(t, f) { (this._l[t] ||= []).push(f); }
    },
    Worker: class FakeWorker {
      postMessage() {}
    },
    game: { state: { score: 42 } },
  };
  fakeWindow.window = fakeWindow;
  fakeWindow.globalThis = fakeWindow;

  const ctx = vm.createContext({
    window: fakeWindow,
    globalThis: fakeWindow,
    document: {
      currentScript: {
        getAttribute(k) {
          if (k === 'data-ov-origin') return 'http://127.0.0.1:4317';
          if (k === 'data-ov-nonce') return 'nonce-123';
          return null;
        },
      },
    },
    performance: fakeWindow.performance,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Uint32Array,
    Error,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Boolean,
    clearInterval: () => {},
  });

  vm.runInContext(probeSrc, ctx);
  return {
    win: fakeWindow,
    posted,
    rafQueue,
    advance(ms) { now += ms; },
  };
}

test('rt-probe stays dormant until ov:rt-start, aggregates rAF/Tier1/Tier2/high-entity arrays, masks secrets, and tracks drops', () => {
  const env = bootFakeBrowser();
  const { win, posted, rafQueue } = env;

  // Dormant pass-through: rAF invokes directly without recording
  let ran = 0;
  win.requestAnimationFrame(() => { ran += 1; });
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()(1016);
  assert.equal(ran, 1);
  assert.equal(posted.length, 0);

  // Start probe via control message
  win.__OPEN_VIEW_RT_CTRL__.handleControl({ type: 'ov:rt-start', windowMs: 200 });
  assert.equal(win.__OPEN_VIEW_RT_CTRL__.isActive(), true);

  // Tier 1 counter registration
  const reg = win.__OPEN_VIEW_RT__.reg('src/game.ts', [[10, 20, 'update']]);
  reg.c[0] += 12;

  // Tier 2 watches: secret redaction + high-entity (>200) auto-aggregation
  win.__OPEN_VIEW_RT__.watch('auth', () => ({ token: 'secret-token-xyz', email: 'a@b.com', ok: true }));
  const hugeEntities = Array.from({ length: 500 }, (_, i) => ({ id: i, type: i % 2 === 0 ? 'goblin' : 'orc', x: i, y: i }));
  win.__OPEN_VIEW_RT__.watch('enemies', () => hugeEntities, { maxItems: 50, groupBy: 'type' });

  // Safe global path watch (allows valid dot path, ignores __proto__)
  win.__OPEN_VIEW_RT_CTRL__.handleControl({ type: 'ov:rt-watch-path', path: 'game.state.score' });
  win.__OPEN_VIEW_RT_CTRL__.handleControl({ type: 'ov:rt-watch-path', path: '__proto__.polluted' });

  // Events with causal link + overflow drop count
  const ev1 = win.__OPEN_VIEW_RT__.event('towerFire', { tower: 1 });
  win.__OPEN_VIEW_RT__.event('damage', { hp: 40, password: 'hidden' }, { cause: ev1 });
  for (let i = 0; i < 60; i++) win.__OPEN_VIEW_RT__.event('spam', { i });

  // rAF frames
  const loopFn = function gameLoop() { env.advance(1.5); };
  for (let i = 0; i < 5; i++) {
    win.requestAnimationFrame(loopFn);
    env.advance(16.6);
    rafQueue.shift()(1000 + i * 16.6);
  }

  // Span timing
  win.__OPEN_VIEW_RT__.span('physics', () => { env.advance(0.8); });

  // Flush window
  env.advance(200);
  win.__OPEN_VIEW_RT_CTRL__.flushNow();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].origin, 'http://127.0.0.1:4317');
  assert.equal(posted[0].msg.type, 'rt-batch');
  const b = posted[0].msg.payload;

  assert.ok(b.fps > 40 && b.fps <= 70);
  assert.ok(b.sources.some((s) => s.type === 'raf' && s.calls === 5));
  assert.ok(b.fns.some((f) => f.file === 'src/game.ts' && f.calls === 12 && f.mode === 'counted'));
  assert.ok(b.fns.some((f) => f.name === 'physics' && f.mode === 'timed'));

  // Secret masking & global path watch
  assert.equal(b.watches.auth.token, '[REDACTED]');
  assert.equal(b.watches.auth.email, '[REDACTED_EMAIL]');
  assert.equal(b.watches['game.state.score'], 42);
  assert.equal(b.watches['__proto__.polluted'], undefined);

  // High-entity aggregation
  assert.equal(b.watches.enemies.__ovAgg, true);
  assert.equal(b.watches.enemies.total, 500);
  assert.equal(b.watches.enemies.groups.goblin, 250);
  assert.equal(b.watches.enemies.groups.orc, 250);
  assert.equal(b.watches.enemies.sample.length, 24);

  // Causal event & drop counter
  assert.equal(b.events[1].cause, ev1);
  assert.equal(b.events[1].data.password, '[REDACTED]');
  assert.ok(b.dropped.events >= 10);
});

test('realtime-sdk is a safe zero-cost no-op when __OPEN_VIEW_RT__ is absent', () => {
  const prev = globalThis.__OPEN_VIEW_RT__;
  delete globalThis.__OPEN_VIEW_RT__;
  try {
    const unsub = rtSdk.watch('x', () => 1);
    assert.equal(typeof unsub, 'function');
    unsub();
    rtSdk.set('a', 1);
    rtSdk.count('b', 2);
    assert.equal(rtSdk.event('ev', { ok: true }), null);
    assert.equal(rtSdk.span('sp', () => 99), 99);
  } finally {
    if (prev !== undefined) globalThis.__OPEN_VIEW_RT__ = prev;
  }
});
