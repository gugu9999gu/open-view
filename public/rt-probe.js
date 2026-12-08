(function () {
  if (window.__OPEN_VIEW_RT_INSTALLED__) return;
  window.__OPEN_VIEW_RT_INSTALLED__ = true;

  var scriptEl = document.currentScript;
  var UI_ORIGIN = (scriptEl && scriptEl.getAttribute('data-ov-origin')) || '';
  var NONCE = (scriptEl && scriptEl.getAttribute('data-ov-nonce')) || '';
  var IS_STANDALONE = (function () {
    try { return window.parent === window; } catch (_) { return true; }
  })();

  var SENSITIVE_KEY_RE = /pass|secret|token|auth|cookie|key|credential|jwt|session|ssn|card/i;
  var EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  var PHONE_RE = /\b01[016789]-?\d{3,4}-?\d{4}\b/g;
  var BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
  var JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
  var UNSAFE_PROP_RE = /^(?:__proto__|constructor|prototype)$/;

  var MAX_COUNTERS = 16384;
  var MAX_WATCHES = 32;
  var MAX_WATCH_BYTES = 4096;
  var MAX_BATCH_BYTES = 32768;
  var MAX_EVENTS_WINDOW = 50;
  var MAX_STACK_PER_SEC = 20;

  var active = false;
  var level = 0; // 0=full, 1=no-stack/react, 2=stats+2Hz watches, 3=paused-by-throttle
  var windowMs = 200; // 5Hz default
  var flushTimer = null;
  var seq = 0;
  var windowStart = performance.now();
  var probeCpuMs = 0;
  var highLoadStreakMs = 0;
  var lowLoadStreakMs = 0;
  var stackBudgetSec = 0;
  var stackBudgetUsed = 0;
  var lastStandalonePostAt = 0;

  var dropped = { events: 0, watches: 0, bytes: 0, stacks: 0 };

  // Frame timing
  var lastRafTs = 0;
  var frameDeltas = [];
  var longFrames = 0;
  var reactCommits = 0;

  // Sources (rAF / interval / timeout / ws / sse / worker)
  var sourceMap = new Map();
  var cbIds = typeof WeakMap === 'function' ? new WeakMap() : null;
  var nextCbId = 1;

  // Tier 1 counter registry (Uint32Array chunks capped at 16,384)
  var totalCounters = 0;
  var counterTables = []; // { file, defs, arr, prev }

  // Tier 2 spans, watches, manual sets, counters, events
  var spanStats = new Map();
  var watchMap = new Map(); // name -> { getter, opts, loc }
  var setValues = new Map();
  var counterValues = new Map();
  var pathWatches = new Map(); // name -> segments[]
  var domWatches = new Map(); // name -> { el, observer, value }
  var eventBuf = [];
  var nextEvId = 1;
  var watchTickCount = 0;

  function nowMs() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  function maskString(s) {
    var out = String(s || '');
    if (out.length > 80) out = out.slice(0, 80) + '…';
    return out
      .replace(JWT_RE, '[REDACTED_JWT]')
      .replace(BEARER_RE, 'Bearer [REDACTED]')
      .replace(EMAIL_RE, '[REDACTED_EMAIL]')
      .replace(PHONE_RE, '[REDACTED_PHONE]');
  }

  function sanitizeVal(v, depth, maxItems, groupBy) {
    if (v === null || v === undefined) return v;
    var ty = typeof v;
    if (ty === 'number') return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
    if (ty === 'boolean') return v;
    if (ty === 'string') return maskString(v);
    if (depth >= 3) return '[DEPTH]';
    if (Array.isArray(v)) {
      var cap = Math.max(1, Math.min(200, Number(maxItems) || 200));
      if (v.length > cap) {
        var groups = {};
        var gField = typeof groupBy === 'string' && groupBy ? groupBy : 'type';
        for (var gi = 0; gi < v.length && gi < 5000; gi++) {
          var item = v[gi];
          var gk = item && typeof item === 'object' && item[gField] !== undefined ? String(item[gField]).slice(0, 24) : 'item';
          groups[gk] = (groups[gk] || 0) + 1;
        }
        var sample = [];
        for (var si = 0; si < Math.min(24, v.length); si++) {
          sample.push(sanitizeVal(v[si], depth + 1, 24, null));
        }
        return { __ovAgg: true, total: v.length, groups: groups, sample: sample };
      }
      var outArr = [];
      for (var i = 0; i < v.length && i < cap; i++) {
        outArr.push(sanitizeVal(v[i], depth + 1, 40, null));
      }
      return outArr;
    }
    if (ty === 'object') {
      var outObj = {};
      var keys = Object.keys(v);
      for (var k = 0; k < keys.length && k < 12; k++) {
        var key = keys[k];
        if (SENSITIVE_KEY_RE.test(key)) {
          outObj[key] = '[REDACTED]';
        } else {
          outObj[key] = sanitizeVal(v[key], depth + 1, 40, null);
        }
      }
      return outObj;
    }
    return String(v).slice(0, 40);
  }

  function captureCallsite() {
    if (level >= 1) return null;
    var sec = Math.floor(Date.now() / 1000);
    if (sec !== stackBudgetSec) {
      stackBudgetSec = sec;
      stackBudgetUsed = 0;
    }
    if (stackBudgetUsed >= MAX_STACK_PER_SEC) {
      dropped.stacks += 1;
      return null;
    }
    stackBudgetUsed += 1;
    try {
      var st = new Error().stack || '';
      var lines = st.split('\n');
      for (var i = 2; i < lines.length && i < 10; i++) {
        var ln = lines[i];
        if (ln.indexOf('rt-probe.js') >= 0 || ln.indexOf('bridge.js') >= 0) continue;
        var m = ln.match(/(?:at\s+([^\s(]+)\s+\()?((?:https?:\/\/|\/)[^):]+):(\d+):(\d+)/);
        if (m) {
          return { fn: (m[1] || 'anonymous').slice(0, 60), url: m[2].slice(0, 200), line: Number(m[3]) || 1, column: Number(m[4]) || 1 };
        }
      }
    } catch (_) {}
    return null;
  }

  function getOrMakeSource(id, type, label, loc) {
    var rec = sourceMap.get(id);
    if (!rec) {
      if (sourceMap.size >= 48) return null;
      rec = { id: id, type: type, label: String(label || type).slice(0, 64), calls: 0, totalMs: 0, maxMs: 0, bytes: 0, loc: loc || null };
      sourceMap.set(id, rec);
    } else if (!rec.loc && loc) {
      rec.loc = loc;
    }
    return rec;
  }

  function idForCallback(fn, prefix) {
    if (cbIds && fn && (typeof fn === 'function' || typeof fn === 'object')) {
      var existing = cbIds.get(fn);
      if (existing) return existing;
      var created = prefix + ':' + (nextCbId++);
      cbIds.set(fn, created);
      return created;
    }
    return prefix + ':anon';
  }

  // 1. Hook requestAnimationFrame
  var origRaf = window.requestAnimationFrame;
  if (typeof origRaf === 'function') {
    window.requestAnimationFrame = function (cb) {
      if (!active || level >= 3 || typeof cb !== 'function') {
        return origRaf.call(window, cb);
      }
      var sid = idForCallback(cb, 'raf');
      var rec = sourceMap.get(sid);
      if (!rec) {
        rec = getOrMakeSource(sid, 'raf', cb.name || 'rAF callback', captureCallsite());
      }
      return origRaf.call(window, function (ts) {
        var t0 = nowMs();
        if (lastRafTs > 0) {
          var dt = t0 - lastRafTs;
          if (dt > 0 && dt < 1000) {
            frameDeltas.push(dt);
            if (dt > 20) longFrames += 1;
          }
        }
        lastRafTs = t0;
        var res;
        try {
          res = cb(ts);
        } finally {
          var dur = nowMs() - t0;
          if (rec) {
            rec.calls += 1;
            rec.totalMs += dur;
            if (dur > rec.maxMs) rec.maxMs = dur;
          }
        }
        return res;
      });
    };
  }

  // 2. Hook setInterval & setTimeout
  var origSetInterval = window.setInterval;
  if (typeof origSetInterval === 'function') {
    window.setInterval = function (cb, delay) {
      var rest = Array.prototype.slice.call(arguments, 2);
      if (!active || level >= 3 || typeof cb !== 'function') {
        return origSetInterval.apply(window, arguments);
      }
      var sid = idForCallback(cb, 'interval');
      var rec = getOrMakeSource(sid, 'interval', (cb.name || 'interval') + ' (' + (Number(delay) || 0) + 'ms)', captureCallsite());
      return origSetInterval.apply(window, [function () {
        if (!active || level >= 3) return cb.apply(this, arguments);
        var t0 = nowMs();
        try { return cb.apply(this, arguments); } finally {
          var dur = nowMs() - t0;
          if (rec) { rec.calls += 1; rec.totalMs += dur; if (dur > rec.maxMs) rec.maxMs = dur; }
        }
      }, delay].concat(rest));
    };
  }

  var origSetTimeout = window.setTimeout;
  if (typeof origSetTimeout === 'function') {
    window.setTimeout = function (cb, delay) {
      var rest = Array.prototype.slice.call(arguments, 2);
      if (!active || level >= 3 || typeof cb !== 'function') {
        return origSetTimeout.apply(window, arguments);
      }
      var sid = idForCallback(cb, 'timeout');
      var rec = getOrMakeSource(sid, 'timeout', (cb.name || 'timeout') + ' (' + (Number(delay) || 0) + 'ms)', captureCallsite());
      return origSetTimeout.apply(window, [function () {
        if (!active || level >= 3) return cb.apply(this, arguments);
        var t0 = nowMs();
        try { return cb.apply(this, arguments); } finally {
          var dur = nowMs() - t0;
          if (rec) { rec.calls += 1; rec.totalMs += dur; if (dur > rec.maxMs) rec.maxMs = dur; }
        }
      }, delay].concat(rest));
    };
  }

  // 3. Hook WebSocket & EventSource frame counts (zero body leakage)
  var OrigWS = window.WebSocket;
  if (typeof OrigWS === 'function') {
    var WrappedWS = function (url, protocols) {
      var ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      var cleanUrl = String(url || '').split('?')[0].slice(0, 100);
      var sid = 'ws:' + cleanUrl;
      ws.addEventListener('message', function (ev) {
        if (!active || level >= 3) return;
        var rec = getOrMakeSource(sid, 'ws', cleanUrl, null);
        if (rec) {
          rec.calls += 1;
          var sz = typeof ev.data === 'string' ? ev.data.length : (ev.data && ev.data.byteLength) || 0;
          rec.bytes += sz;
        }
      });
      return ws;
    };
    WrappedWS.prototype = OrigWS.prototype;
    WrappedWS.CONNECTING = OrigWS.CONNECTING;
    WrappedWS.OPEN = OrigWS.OPEN;
    WrappedWS.CLOSING = OrigWS.CLOSING;
    WrappedWS.CLOSED = OrigWS.CLOSED;
    window.WebSocket = WrappedWS;
  }

  var OrigES = window.EventSource;
  if (typeof OrigES === 'function') {
    var WrappedES = function (url, init) {
      var es = init !== undefined ? new OrigES(url, init) : new OrigES(url);
      var cleanUrl = String(url || '').split('?')[0].slice(0, 100);
      var sid = 'sse:' + cleanUrl;
      es.addEventListener('message', function (ev) {
        if (!active || level >= 3) return;
        var rec = getOrMakeSource(sid, 'sse', cleanUrl, null);
        if (rec) {
          rec.calls += 1;
          rec.bytes += typeof ev.data === 'string' ? ev.data.length : 0;
        }
      });
      return es;
    };
    WrappedES.prototype = OrigES.prototype;
    window.EventSource = WrappedES;
  }

  // 4. Hook Worker.prototype.postMessage (complex web/game worker cadence)
  if (typeof window.Worker === 'function' && window.Worker.prototype && typeof window.Worker.prototype.postMessage === 'function') {
    var origWorkerPost = window.Worker.prototype.postMessage;
    window.Worker.prototype.postMessage = function () {
      if (active && level < 3) {
        var rec = getOrMakeSource('worker:postMessage', 'worker', 'Worker.postMessage', null);
        if (rec) rec.calls += 1;
      }
      return origWorkerPost.apply(this, arguments);
    };
  }

  // 5. React commit counter (chain onto existing DevTools hook or install minimal counter)
  try {
    var hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    if (hook && typeof hook.onCommitFiberRoot === 'function') {
      var prevCommit = hook.onCommitFiberRoot;
      hook.onCommitFiberRoot = function () {
        if (active && level < 2) reactCommits += 1;
        return prevCommit.apply(this, arguments);
      };
    } else if (!hook) {
      window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber: true,
        inject: function () { return 1; },
        onCommitFiberRoot: function () { if (active && level < 2) reactCommits += 1; },
        onCommitFiberUnmount: function () {},
      };
    }
  } catch (_) {}

  // 6. Global Tier 2 + Tier 1 API: window.__OPEN_VIEW_RT__
  var rtApi = {
    reg: function (file, defs) {
      var list = Array.isArray(defs) ? defs : [];
      var avail = Math.max(0, MAX_COUNTERS - totalCounters);
      var len = Math.min(list.length, avail);
      var arr = new Uint32Array(list.length);
      if (len > 0) {
        var baseId = totalCounters;
        totalCounters += len;
        counterTables.push({
          file: String(file || '').slice(0, 200),
          defs: list.slice(0, len),
          arr: arr,
          prev: new Uint32Array(len),
          baseId: baseId,
        });
      }
      return { c: arr };
    },
    watch: function (name, getter, opts) {
      var key = String(name || '').trim().slice(0, 64);
      if (!key || typeof getter !== 'function') return function () {};
      if (!watchMap.has(key) && watchMap.size >= MAX_WATCHES) {
        dropped.watches += 1;
        return function () {};
      }
      watchMap.set(key, { getter: getter, opts: opts || {}, loc: captureCallsite() });
      return function () { watchMap.delete(key); };
    },
    set: function (name, value) {
      var key = String(name || '').trim().slice(0, 64);
      if (!key) return;
      if (!setValues.has(key) && setValues.size >= MAX_WATCHES) {
        dropped.watches += 1;
        return;
      }
      setValues.set(key, value);
    },
    count: function (name, n) {
      var key = String(name || '').trim().slice(0, 64);
      if (!key) return;
      var delta = typeof n === 'number' && Number.isFinite(n) ? n : 1;
      counterValues.set(key, (counterValues.get(key) || 0) + delta);
    },
    event: function (name, data, opts) {
      var id = 'rt-ev-' + (nextEvId++);
      if (!active || level >= 3) return id;
      if (eventBuf.length >= MAX_EVENTS_WINDOW) {
        dropped.events += 1;
        return id;
      }
      eventBuf.push({
        id: id,
        name: String(name || 'event').slice(0, 48),
        t: Math.round(nowMs() * 10) / 10,
        data: data !== undefined ? sanitizeVal(data, 0, 20, null) : null,
        cause: opts && opts.cause ? String(opts.cause).slice(0, 48) : null,
      });
      return id;
    },
    span: function (name, fn) {
      if (typeof fn !== 'function') return undefined;
      if (!active || level >= 3) return fn();
      var key = String(name || 'span').slice(0, 64);
      var t0 = nowMs();
      try {
        return fn();
      } finally {
        var dur = nowMs() - t0;
        var st = spanStats.get(key);
        if (!st) {
          st = { name: key, calls: 0, totalMs: 0, maxMs: 0, loc: captureCallsite() };
          spanStats.set(key, st);
        }
        st.calls += 1;
        st.totalMs += dur;
        if (dur > st.maxMs) st.maxMs = dur;
      }
    },
  };
  window.__OPEN_VIEW_RT__ = rtApi;

  function readGlobalPath(segs) {
    var cur = window;
    for (var i = 0; i < segs.length; i++) {
      var seg = segs[i];
      if (!cur || typeof cur !== 'object' || UNSAFE_PROP_RE.test(seg)) return undefined;
      cur = cur[seg];
    }
    return cur;
  }

  function percentile(sorted, p) {
    if (!sorted.length) return 0;
    var idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
    return Math.round(sorted[idx] * 100) / 100;
  }

  function sendBatch(batch) {
    var payloadStr = '';
    try {
      payloadStr = JSON.stringify(batch);
    } catch (_) {
      return;
    }
    if (payloadStr.length > MAX_BATCH_BYTES) {
      batch.watches = {};
      batch.events = batch.events.slice(0, 10);
      dropped.bytes += payloadStr.length - MAX_BATCH_BYTES;
      batch.dropped = { events: dropped.events, watches: dropped.watches, bytes: dropped.bytes, stacks: dropped.stacks };
    }
    if (!IS_STANDALONE && UI_ORIGIN) {
      try {
        window.parent.postMessage({ channel: 'open-view', nonce: NONCE, type: 'rt-batch', payload: batch }, UI_ORIGIN);
      } catch (_) {}
      return;
    }
    var now = Date.now();
    if (now - lastStandalonePostAt < 1000) return;
    lastStandalonePostAt = now;
    try {
      fetch('/__open_view__/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-open-view-nonce': NONCE },
        body: JSON.stringify({ type: 'rt-batch', payload: batch }),
        keepalive: true,
      }).catch(function () {});
    } catch (_) {}
  }

  function flushWindow() {
    if (!active) return;
    var tFlush0 = nowMs();
    var t1 = tFlush0;
    var elapsed = Math.max(1, t1 - windowStart);
    var secScale = 1000 / elapsed;
    seq += 1;

    // FPS & frameMs stats
    var sorted = frameDeltas.slice().sort(function (a, b) { return a - b; });
    var p50 = percentile(sorted, 0.5);
    var p95 = percentile(sorted, 0.95);
    var maxF = sorted.length ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0;
    var fps = p50 > 0 ? Math.min(240, Math.round((1000 / p50) * 10) / 10) : 0;

    // Sources
    var sources = [];
    sourceMap.forEach(function (rec) {
      if (rec.calls > 0) {
        sources.push({
          id: rec.id,
          type: rec.type,
          label: rec.label,
          hz: Math.round(rec.calls * secScale * 10) / 10,
          calls: rec.calls,
          ms: Math.round((rec.totalMs / Math.max(1, rec.calls)) * 100) / 100,
          maxMs: Math.round(rec.maxMs * 100) / 100,
          bytes: rec.bytes || 0,
          loc: rec.loc,
          mode: 'timed',
        });
        rec.calls = 0;
        rec.totalMs = 0;
        rec.maxMs = 0;
        rec.bytes = 0;
      }
    });

    // Tier 1 function/branch counters + Tier 2 spans
    var fns = [];
    for (var ti = 0; ti < counterTables.length; ti++) {
      var tb = counterTables[ti];
      for (var ci = 0; ci < tb.defs.length; ci++) {
        var curVal = tb.arr[ci];
        var diff = curVal - tb.prev[ci];
        tb.prev[ci] = curVal;
        if (diff > 0) {
          var def = tb.defs[ci];
          fns.push({
            id: tb.file + ':' + def[0],
            file: tb.file,
            line: def[0],
            endLine: def[1],
            name: def[2],
            calls: diff,
            hz: Math.round(diff * secScale * 10) / 10,
            totalMs: null,
            maxMs: null,
            mode: 'counted',
          });
        }
      }
    }
    spanStats.forEach(function (st) {
      if (st.calls > 0) {
        fns.push({
          id: 'span:' + st.name,
          name: st.name,
          calls: st.calls,
          hz: Math.round(st.calls * secScale * 10) / 10,
          totalMs: Math.round(st.totalMs * 100) / 100,
          maxMs: Math.round(st.maxMs * 100) / 100,
          loc: st.loc,
          mode: 'timed',
        });
        st.calls = 0;
        st.totalMs = 0;
        st.maxMs = 0;
      }
    });
    fns.sort(function (a, b) { return b.calls - a.calls; });
    if (fns.length > 64) fns.length = 64;

    // Watches (sample at 2Hz if level >= 2)
    var watches = {};
    var watchLocs = {};
    watchTickCount += 1;
    var shouldSampleWatches = level < 2 || watchTickCount % 2 === 0;
    if (shouldSampleWatches && level < 3) {
      watchMap.forEach(function (entry, key) {
        try {
          var raw = entry.getter();
          var clean = sanitizeVal(raw, 0, entry.opts.maxItems, entry.opts.groupBy);
          var s = JSON.stringify(clean);
          if (s && s.length <= MAX_WATCH_BYTES) {
            watches[key] = clean;
            if (entry.loc) watchLocs[key] = entry.loc;
          } else {
            dropped.watches += 1;
          }
        } catch (_) {}
      });
      setValues.forEach(function (val, key) {
        watches[key] = sanitizeVal(val, 0, 100, null);
      });
      counterValues.forEach(function (val, key) {
        watches[key] = val;
      });
      pathWatches.forEach(function (segs, key) {
        var raw = readGlobalPath(segs);
        if (raw !== undefined) watches[key] = sanitizeVal(raw, 0, 100, null);
      });
      domWatches.forEach(function (dw, key) {
        watches[key] = dw.value;
      });
    }

    var flushDur = nowMs() - tFlush0;
    var totalOverhead = probeCpuMs + flushDur;
    var overheadPct = (totalOverhead / elapsed) * 100;

    // Auto-throttle ladder (L0 -> L1 -> L2 -> L3)
    if (overheadPct > 2.0) {
      highLoadStreakMs += elapsed;
      lowLoadStreakMs = 0;
      if (highLoadStreakMs >= 2000 && level < 3) {
        level += 1;
        highLoadStreakMs = 0;
        if (level === 2) reschedule(500);
      }
    } else if (overheadPct < 1.0 && level > 0) {
      lowLoadStreakMs += elapsed;
      highLoadStreakMs = 0;
      if (lowLoadStreakMs >= 10000) {
        level -= 1;
        lowLoadStreakMs = 0;
        if (level < 2) reschedule(200);
      }
    } else {
      highLoadStreakMs = 0;
      lowLoadStreakMs = 0;
    }

    var batch = {
      seq: seq,
      t0: Math.round(windowStart),
      t1: Math.round(t1),
      ts: new Date().toISOString(),
      level: level,
      fps: fps,
      frameMs: { p50: p50, p95: p95, max: maxF },
      longFrames: longFrames,
      commits: reactCommits,
      sources: sources,
      fns: fns,
      watches: watches,
      watchLocs: watchLocs,
      events: eventBuf.splice(0, eventBuf.length),
      dropped: { events: dropped.events, watches: dropped.watches, bytes: dropped.bytes, stacks: dropped.stacks },
      overheadMs: Math.round(totalOverhead * 100) / 100,
    };

    frameDeltas.length = 0;
    longFrames = 0;
    reactCommits = 0;
    probeCpuMs = 0;
    windowStart = nowMs();

    sendBatch(batch);
  }

  function reschedule(ms) {
    windowMs = Math.max(100, Math.min(1000, Number(ms) || 200));
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
    if (active) {
      flushTimer = origSetInterval.call(window, flushWindow, windowMs);
    }
  }

  function startProbe(opts) {
    if (opts && typeof opts.uiOrigin === 'string' && opts.uiOrigin) UI_ORIGIN = opts.uiOrigin;
    if (opts && typeof opts.nonce === 'string' && opts.nonce) NONCE = opts.nonce;
    active = true;
    level = 0;
    windowStart = nowMs();
    reschedule((opts && opts.windowMs) || 200);
  }

  function pauseProbe() {
    active = false;
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  }

  window.__OPEN_VIEW_RT_CTRL__ = {
    start: startProbe,
    pause: pauseProbe,
    flushNow: flushWindow,
    isActive: function () { return active; },
    getLevel: function () { return level; },
    getDropped: function () { return { events: dropped.events, watches: dropped.watches, bytes: dropped.bytes, stacks: dropped.stacks }; },
    handleControl: function (msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ov:rt-start') {
        startProbe({ windowMs: msg.windowMs || 200 });
      } else if (msg.type === 'ov:rt-pause') {
        pauseProbe();
      } else if (msg.type === 'ov:rt-watch-path') {
        var rawPath = String(msg.path || '').trim();
        if (!rawPath) return;
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,5}$/.test(rawPath)) return;
        var segs = rawPath.split('.');
        if (segs.some(function (s) { return UNSAFE_PROP_RE.test(s); })) return;
        if (msg.remove) pathWatches.delete(rawPath);
        else if (pathWatches.size < MAX_WATCHES) pathWatches.set(rawPath, segs);
      } else if (msg.type === 'ov:rt-watch-dom') {
        var sel = String(msg.selector || '').trim();
        var name = String(msg.name || sel).slice(0, 48);
        if (msg.remove) {
          var old = domWatches.get(name);
          if (old && old.observer) old.observer.disconnect();
          domWatches.delete(name);
          return;
        }
        try {
          var el = document.querySelector(sel);
          if (!el) return;
          var tag = String(el.tagName || '').toUpperCase();
          var inpType = String(el.type || '').toLowerCase();
          if (tag === 'INPUT' && (inpType === 'password' || /pass|secret|token|card/i.test(String(el.name || el.id || '')))) return;
          var readTxt = function () {
            var txt = maskString(String(el.textContent || '').trim());
            var num = Number(txt.replace(/[,%\s]/g, ''));
            return Number.isFinite(num) && txt !== '' ? num : txt;
          };
          var rec = { el: el, value: readTxt(), observer: null };
          if (typeof MutationObserver === 'function') {
            rec.observer = new MutationObserver(function () { rec.value = readTxt(); });
            rec.observer.observe(el, { characterData: true, childList: true, subtree: true });
          }
          domWatches.set(name, rec);
        } catch (_) {}
      }
    },
  };
})();
