import { state, $, hooks, escapeHtml, apiJson } from './state.mjs';
import { classifyShape, extractCoords, diffEntities } from './live-shapes.mjs';
import { t } from './i18n.mjs';

const MAX_RING = 150; // 30s @ 5Hz
const MAX_RING_BYTES = 6 * 1024 * 1024;
const resolvedLocCache = new Map();
const pendingResolve = new Set();
let resolveTimer = null;
let lastDigestSentAt = 0;
let liveRingBytes = 0;

function matchGraphFunctionForLoc(loc) {
  if (!loc || !loc.file || !state.graph?.nodes) return null;
  const cleanFile = String(loc.file).replace(/\\/g, '/').replace(/^\.\//, '');
  const line = Number(loc.line) || 1;
  let best = null;
  for (const n of state.graph.nodes) {
    if (n.kind !== 'function' || !n.path) continue;
    if (n.path !== cleanFile && !cleanFile.endsWith('/' + n.path)) continue;
    const s = n.line || 1;
    const e = n.endLine || s + 40;
    if (line >= s && line <= e) {
      if (!best || (e - s) < ((best.endLine || best.line + 40) - best.line)) best = n;
    }
  }
  return best;
}

function scheduleResolveCallsites(locs) {
  let added = false;
  for (const loc of locs) {
    if (!loc || !loc.url || !loc.line) continue;
    const key = `${loc.url}:${loc.line}:${loc.column || 1}`;
    if (resolvedLocCache.has(key) || pendingResolve.has(key)) continue;
    pendingResolve.add(key);
    added = true;
  }
  if (!added || resolveTimer) return;
  resolveTimer = setTimeout(async () => {
    resolveTimer = null;
    const keys = [...pendingResolve].slice(0, 32);
    keys.forEach((k) => pendingResolve.delete(k));
    const frames = keys.map((k) => {
      const m = k.match(/^(.+):(\d+):(\d+)$/);
      return m ? { url: m[1], line: Number(m[2]), column: Number(m[3]) } : null;
    }).filter(Boolean);
    if (!frames.length) return;
    try {
      const res = await apiJson('/api/live/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ frames }),
      });
      (res.frames || []).forEach((rf, i) => {
        const key = keys[i];
        if (!key) return;
        resolvedLocCache.set(key, rf && rf.resolved ? { file: rf.file, line: rf.line, name: rf.name || '' } : null);
      });
    } catch {}
  }, 150);
}

function buildFrameLogEntries(batch) {
  const ts = batch.ts ? String(batch.ts).slice(11, 19) : new Date().toTimeString().slice(0, 8);
  const entries = [];
  for (const ev of batch.events || []) {
    const dataStr = ev.data ? ` ${JSON.stringify(ev.data).slice(0, 90)}` : '';
    entries.push({
      ts,
      ch: 'EVENT',
      msg: `${ev.name}${dataStr}${ev.cause ? ` [cause:${ev.cause}]` : ''}`,
      evId: ev.id,
      fnName: ev.name,
    });
  }
  for (const src of batch.sources || []) {
    if (src.type === 'ws' || src.type === 'sse' || src.type === 'fetch') {
      entries.push({
        ts,
        ch: 'NET',
        msg: `${src.type.toUpperCase()} ${src.label} · ${src.hz}/s${src.bytes ? ` · ${src.bytes}B` : ''}`,
        loc: src.loc || null,
      });
    }
  }
  if (batch.longFrames > 0 || batch.level > 0) {
    entries.push({
      ts,
      ch: 'PERF',
      msg: `fps ${batch.fps ?? '-'} · p95 ${batch.frameMs?.p95 ?? '-'}ms · longFrames=${batch.longFrames || 0} · L${batch.level}`,
    });
  }
  const watchKeys = Object.keys(batch.watches || {});
  if (watchKeys.length && batch.seq % 3 === 0) {
    const summary = watchKeys.slice(0, 4).map((k) => {
      const v = batch.watches[k];
      if (v && typeof v === 'object' && v.__ovAgg) return `${k}=${v.total}(agg)`;
      if (Array.isArray(v)) return `${k}=[${v.length}]`;
      if (typeof v === 'object') return `${k}={…}`;
      return `${k}=${v}`;
    }).join(' · ');
    entries.push({ ts, ch: 'STATE', msg: summary });
  }
  return entries;
}

function computeHeatMaps(batch) {
  const fnHeatByNodeId = new Map();
  const lineHeatByFile = new Map();
  const inlineWatchByFile = new Map();
  const rtSources = [];

  const maxHz = Math.max(1, ...(batch.sources || []).map((s) => s.hz || 0), ...(batch.fns || []).map((f) => f.hz || 0));

  for (const src of batch.sources || []) {
    const key = src.loc ? `${src.loc.url}:${src.loc.line}:${src.loc.column || 1}` : null;
    const resolved = key ? resolvedLocCache.get(key) : null;
    const fnNode = resolved ? matchGraphFunctionForLoc(resolved) : null;
    const heat = Math.min(1, Math.max(0.18, (src.hz || 1) / Math.max(10, maxHz)));
    rtSources.push({
      ...src,
      resolved,
      targetNodeId: fnNode?.id || null,
      heat,
    });
    if (fnNode) {
      fnHeatByNodeId.set(fnNode.id, { hz: src.hz, ms: src.ms, mode: src.mode || 'timed', heat });
      const fh = lineHeatByFile.get(fnNode.path) || new Map();
      fh.set(fnNode.line || 1, { hz: src.hz, ms: src.ms, mode: src.mode || 'timed', heat, head: true });
      lineHeatByFile.set(fnNode.path, fh);
    }
  }

  for (const fn of batch.fns || []) {
    const heat = Math.min(1, Math.max(0.15, (fn.hz || fn.calls || 1) / Math.max(10, maxHz)));
    let file = fn.file || null;
    let line = fn.line || null;
    let endLine = fn.endLine || line;
    if (!file && fn.loc) {
      const k = `${fn.loc.url}:${fn.loc.line}:${fn.loc.column || 1}`;
      const r = resolvedLocCache.get(k);
      if (r) { file = r.file; line = r.line; endLine = r.line; }
    }
    if (file && line) {
      const fnNode = matchGraphFunctionForLoc({ file, line });
      if (fnNode) {
        fnHeatByNodeId.set(fnNode.id, { hz: fn.hz, ms: fn.totalMs !== null ? fn.totalMs : null, mode: fn.mode || 'counted', heat });
      }
      const fh = lineHeatByFile.get(file) || new Map();
      const stop = Math.min(endLine || line, line + 40);
      for (let ln = line; ln <= stop; ln++) {
        const prev = fh.get(ln);
        if (!prev || heat > prev.heat) {
          fh.set(ln, { hz: fn.hz, ms: fn.totalMs, mode: fn.mode || 'counted', heat, head: ln === line });
        }
      }
      lineHeatByFile.set(file, fh);
    }
  }

  for (const [wName, loc] of Object.entries(batch.watchLocs || {})) {
    const k = loc ? `${loc.url}:${loc.line}:${loc.column || 1}` : null;
    const r = k ? resolvedLocCache.get(k) : null;
    if (r && r.file) {
      const val = batch.watches?.[wName];
      const text = val && typeof val === 'object' && val.__ovAgg
        ? `${wName}: ${val.total}`
        : Array.isArray(val)
          ? `${wName}: [${val.length}]`
          : typeof val === 'object' && val !== null
            ? `${wName}: {…}`
            : `${wName}: ${val}`;
      const fm = inlineWatchByFile.get(r.file) || new Map();
      fm.set(r.line || 1, text);
      inlineWatchByFile.set(r.file, fm);
    }
  }

  return { fnHeatByNodeId, lineHeatByFile, inlineWatchByFile, rtSources };
}

function drawMiniSpark(canvas, values, colorHex) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (values.length < 2) return;
  const min = Math.min(...values), max = Math.max(...values), span = Math.max(0.001, max - min);
  ctx.strokeStyle = colorHex;
  ctx.lineWidth = 2;
  ctx.beginPath();
  values.forEach((v, i) => {
    const x = (i / (values.length - 1)) * (w - 4) + 2;
    const y = h - 4 - ((v - min) / span) * (h - 8);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function drawLiveCenterCanvas(watchName, shape, sliceBatches, latestVal) {
  const canvas = $('live-center-canvas');
  const titleEl = $('live-center-title');
  const badgeEl = $('live-center-badge');
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(113,113,122,0.22)';
  ctx.lineWidth = 1;
  for (let gx = 40; gx < w; gx += 40) { ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke(); }
  for (let gy = 40; gy < h; gy += 40) { ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke(); }

  const isMap = shape.kind === 'entity-map' || (shape.kind === 'entity-agg' && shape.hints.hasCoords) || shape.kind === 'point-2d' || shape.kind === 'polyline';
  if (isMap) {
    if (titleEl) titleEl.textContent = t('live.mapTitle');
    if (badgeEl) badgeEl.textContent = watchName || '2D';
    const rows = shape.kind === 'entity-agg'
      ? (latestVal?.sample || [])
      : shape.kind === 'point-2d'
        ? [latestVal]
        : Array.isArray(latestVal) ? latestVal : [];
    const pts = rows.map((r, i) => ({ id: (shape.hints?.idKey && r?.[shape.hints.idKey]) || `#${i}`, type: r?.type || r?.team || 'item', c: extractCoords(r) })).filter((p) => p.c);
    if (!pts.length) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p.c.x < minX) minX = p.c.x;
      if (p.c.x > maxX) maxX = p.c.x;
      if (p.c.y < minY) minY = p.c.y;
      if (p.c.y > maxY) maxY = p.c.y;
    }
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const pad = 22;
    const palette = ['#38bdf8', '#e5a93c', '#4cc38a', '#a78bfa', '#f472b6'];
    const typeColors = new Map();
    const mapX = (x) => pad + ((x - minX) / spanX) * (w - pad * 2);
    const mapY = (y) => pad + ((y - minY) / spanY) * (h - pad * 2);

    if (shape.kind === 'polyline') {
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.beginPath();
      pts.forEach((p, i) => i === 0 ? ctx.moveTo(mapX(p.c.x), mapY(p.c.y)) : ctx.lineTo(mapX(p.c.x), mapY(p.c.y)));
      ctx.stroke();
      return;
    }

    for (const p of pts) {
      if (!typeColors.has(p.type)) typeColors.set(p.type, palette[typeColors.size % palette.length]);
      const col = typeColors.get(p.type);
      const px = mapX(p.c.x);
      const py = mapY(p.c.y);
      const hover = state.liveHoverEntityId && String(state.liveHoverEntityId) === String(p.id);
      ctx.beginPath();
      ctx.arc(px, py, hover ? 8 : 5, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      if (hover) {
        ctx.strokeStyle = '#ededed';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.fillStyle = '#a1a1aa';
      ctx.font = '11px ui-monospace, monospace';
      ctx.fillText(String(p.id).slice(0, 12), px + 7, py - 4);
    }
    return;
  }

  // Fallback: multi-series numeric sparklines from all numeric watches
  if (titleEl) titleEl.textContent = t('live.seriesTitle');
  if (badgeEl) badgeEl.textContent = t('live.seriesBadge');
  const latest = sliceBatches[sliceBatches.length - 1];
  const numKeys = Object.keys(latest?.watches || {}).filter((k) => typeof latest.watches[k] === 'number').slice(0, 3);
  const cols = ['#38bdf8', '#4cc38a', '#e5a93c'];
  numKeys.forEach((k, idx) => {
    const vals = sliceBatches.map((b) => b.watches?.[k]).filter((v) => typeof v === 'number');
    const y0 = 14 + idx * 58;
    ctx.fillStyle = '#a1a1aa';
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillText(`${k}: ${vals[vals.length - 1] ?? '-'}`, 8, y0 + 10);
    if (vals.length < 2) return;
    const mn = Math.min(...vals), mx = Math.max(...vals), sp = Math.max(0.001, mx - mn);
    ctx.strokeStyle = cols[idx % cols.length];
    ctx.lineWidth = 2;
    ctx.beginPath();
    vals.forEach((v, i) => {
      const x = 110 + (i / (vals.length - 1)) * (w - 122);
      const y = y0 + 44 - ((v - mn) / sp) * 34;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
  });
}

export function renderLiveTerminal(frame) {
  const body = $('live-term-body');
  if (!body) return;
  body.classList.toggle('ov-hidden', !state.liveTermOpen);
  const tBtn = $('live-term-toggle');
  if (tBtn) tBtn.textContent = state.liveTermOpen ? t('pf.termCollapse') : t('pf.termExpand');

  const q = (state.liveTermSearch || '').trim().toLowerCase();
  const idx = state.liveScrubIdx !== null ? state.liveScrubIdx : (state.liveRing.length - 1);
  const recentLogs = [];
  for (let i = Math.max(0, idx - 25); i <= idx && i < state.liveRing.length; i++) {
    const f = state.liveRing[i];
    if (f?.logEntries) recentLogs.push(...f.logEntries);
  }
  const filtered = recentLogs.reverse().filter((l) => {
    if (state.liveTermFilter !== 'all' && l.ch !== state.liveTermFilter) return false;
    if (q && !(String(l.msg) + ' ' + String(l.ch)).toLowerCase().includes(q)) return false;
    return true;
  });
  const cnt = $('live-term-count');
  if (cnt) cnt.textContent = t('db.countUnit', { count: filtered.length });

  body.innerHTML = filtered.slice(0, 60).map((l, i) => {
    const col = l.ch === 'EVENT' ? 'var(--warning)' : l.ch === 'STATE' ? 'var(--success)' : l.ch === 'NET' ? 'var(--accent)' : l.ch === 'PERF' ? '#a78bfa' : 'var(--sub)';
    return `<button class="ov-term-row" data-lt-idx="${i}">
      <span class="text-muted tnum">${escapeHtml(l.ts || '')}</span>
      <span class="font-semibold" style="color:${col};">[${escapeHtml(l.ch)}]</span>
      <span class="truncate">${escapeHtml(l.msg || '')}</span>
      <span class="text-muted">${l.evId ? 'cause' : ''}</span>
    </button>`;
  }).join('') || `<div class="p-2-5 text-11 text-muted">${escapeHtml(t('live.termEmpty'))}</div>`;

  body.querySelectorAll('[data-lt-idx]').forEach((b) => {
    b.addEventListener('click', () => {
      const item = filtered[Number(b.dataset.ltIdx)];
      if (!item) return;
      if (item.evId) {
        state.liveSelectedEventId = item.evId;
        renderLiveDock();
      }
      if (item.loc) {
        const k = `${item.loc.url}:${item.loc.line}:${item.loc.column || 1}`;
        const r = resolvedLocCache.get(k);
        if (r && r.file) {
          hooks.openSourceFile?.(r.file, { lockedByUser: true, focusLine: r.line || 1 });
          hooks.setTab?.('source');
        }
      }
    });
  });
}

export function renderLiveDock() {
  const dock = $('ov-live-dock');
  if (!dock) return;
  dock.classList.toggle('ov-hidden', !state.liveActive && !state.liveRing.length);

  const toggleBtn = $('ov-live-toggle-btn');
  if (toggleBtn) {
    toggleBtn.classList.toggle('is-on', state.liveActive);
    const lbl = $('ov-live-btn-label');
    if (lbl) lbl.textContent = state.liveActive ? t('live.activeBtn') : t('live.startBtn');
    const dot = $('ov-live-dot');
    if (dot) dot.className = state.liveActive ? 'ov-dot is-ok' : 'ov-dot';
  }

  const scrub = $('live-scrub-range');
  if (scrub) {
    scrub.max = String(Math.max(0, state.liveRing.length - 1));
    if (!state.livePausedView) scrub.value = scrub.max;
  }

  if (!state.liveRing.length) {
    const emptyEl = $('live-watches-grid');
    if (emptyEl) emptyEl.innerHTML = `<div class="text-xs text-muted p-2">${escapeHtml(t('live.waiting'))}</div>`;
    renderLiveTerminal(null);
    return;
  }

  const idx = state.liveScrubIdx !== null ? Math.min(state.liveScrubIdx, state.liveRing.length - 1) : state.liveRing.length - 1;
  const frame = state.liveRing[idx];
  const prevFrame = idx > 0 ? state.liveRing[idx - 1] : null;
  const slice = state.liveRing.slice(Math.max(0, idx - 35), idx + 1);

  const statsEl = $('ov-live-stats');
  if (statsEl) {
    const drops = (frame.dropped?.events || 0) + (frame.dropped?.watches || 0) + (frame.dropped?.bytes || 0);
    statsEl.textContent = `${frame.fps ?? '-'} fps · ${frame.frameMs?.p50 ?? '-'}ms · L${frame.level}${drops ? ` · drop ${drops}` : ''}`;
  }
  const scrubReadout = $('live-scrub-readout');
  if (scrubReadout) {
    scrubReadout.textContent = state.livePausedView ? `#${frame.seq} (${String(frame.ts || '').slice(11, 19)})` : `LIVE #${frame.seq}`;
  }

  // Apply live heat to Blueprint and Source Viewer in place
  const heat = computeHeatMaps(frame);
  state.liveHeat = heat;
  hooks.applyBlueprintLiveHeat?.(heat);
  hooks.applySourceLiveHeat?.(heat);

  // Render watch cards + entity table
  const watchKeys = Object.keys(frame.watches || {});
  const watchesGrid = $('live-watches-grid');
  const entityWrap = $('live-entity-wrap');
  let primaryMapWatch = null;

  if (watchesGrid) {
    const scalarCards = [];
    let entityHtml = '';
    for (const key of watchKeys) {
      const samples = slice.map((b) => b.watches?.[key]).filter((v) => v !== undefined);
      const shape = classifyShape(samples);
      const latest = frame.watches[key];
      if (!primaryMapWatch && (shape.kind === 'entity-map' || (shape.kind === 'entity-agg' && shape.hints.hasCoords) || shape.kind === 'point-2d' || shape.kind === 'polyline')) {
        primaryMapWatch = { key, shape, latest };
      }
      if (shape.kind === 'timer' || shape.kind === 'counter' || shape.kind === 'number') {
        const sub = shape.kind === 'timer' && shape.hints.stepsToZero !== null
          ? `~${Math.ceil(shape.hints.stepsToZero * 0.2)}s`
          : `Δ ${Math.round((shape.hints.delta || 0) * 100) / 100}`;
        const shapeLbl = shape.kind === 'timer' ? t('live.shapeTimer') : shape.kind === 'counter' ? t('live.shapeCounter') : t('live.shapeNumber');
        scalarCards.push(`<div class="p-2 rounded-lg border bg-sidebar ov-stack-1">
          <div class="flex items-center justify-between text-11"><span class="font-mono font-semibold truncate">${escapeHtml(key)}</span><span class="ov-pill text-10">${escapeHtml(shapeLbl)}</span></div>
          <div class="flex items-baseline justify-between font-mono tnum"><span class="font-semibold text-sm">${escapeHtml(String(latest))}</span><span class="text-10 text-muted">${escapeHtml(sub)}</span></div>
          <canvas data-live-spark="${escapeHtml(key)}" width="160" height="28" style="width:100%;height:28px;display:block;"></canvas>
        </div>`);
      } else if (shape.kind === 'state-ribbon') {
        scalarCards.push(`<div class="p-2 rounded-lg border bg-sidebar ov-stack-1">
          <div class="flex items-center justify-between text-11"><span class="font-mono font-semibold truncate">${escapeHtml(key)}</span><span class="ov-pill text-10">${escapeHtml(t('live.shapeState'))}</span></div>
          <div class="font-mono text-xs text-accent">${escapeHtml(String(latest))}</div>
        </div>`);
      } else if (shape.kind === 'entity-table' || shape.kind === 'entity-map' || shape.kind === 'entity-agg') {
        const rowsNow = shape.kind === 'entity-agg' ? (latest.sample || []) : latest;
        const rowsPrev = prevFrame?.watches?.[key]
          ? (shape.kind === 'entity-agg' ? (prevFrame.watches[key].sample || []) : prevFrame.watches[key])
          : [];
        const diff = diffEntities(rowsPrev, rowsNow, shape.hints.idKey);
        const cols = (shape.hints.columns || []).slice(0, 5);
        const aggBar = shape.kind === 'entity-agg'
          ? `<div class="p-1-5 rounded border bg-deep text-10 font-mono tnum">${escapeHtml(t('live.aggSummary', { total: shape.hints.total }))}: ${escapeHtml(Object.entries(shape.hints.groups || {}).map(([g, c]) => `${g} ${c}`).join(' · '))}</div>`
          : '';
        entityHtml += `<div class="ov-stack-1">
          <div class="flex items-center justify-between text-11"><span class="font-mono font-semibold">${escapeHtml(key)}</span><span class="text-muted tnum">${rowsNow.length}</span></div>
          ${aggBar}
          <div class="overflow-x-auto border rounded-lg">
            <table class="w-full text-left text-11 font-mono tnum">
              <thead class="bg-sidebar border-b text-sub"><tr>${cols.map((c) => `<th class="py-1 px-2">${escapeHtml(c)}</th>`).join('')}</tr></thead>
              <tbody class="divide-y">
                ${diff.rows.slice(0, 12).map((r) => `<tr data-live-ent="${escapeHtml(r.id)}" class="${r.status === 'added' ? 'ov-live-row-add' : ''}">${cols.map((c) => `<td class="py-1 px-2 ${r.changedKeys.includes(c) ? 'ov-live-cell-chg' : ''}">${escapeHtml(String(r.row?.[c] ?? '-'))}</td>`).join('')}</tr>`).join('')}
                ${diff.removed.slice(0, 4).map((r) => `<tr class="ov-live-row-del">${cols.map((c) => `<td class="py-1 px-2">${escapeHtml(String(r.row?.[c] ?? '-'))}</td>`).join('')}</tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>`;
      }
    }
    watchesGrid.innerHTML = scalarCards.join('') || `<div class="text-11 text-muted">${escapeHtml(t('live.noWatches'))}</div>`;
    watchesGrid.querySelectorAll('[data-live-spark]').forEach((cv) => {
      const k = cv.dataset.liveSpark;
      const vals = slice.map((b) => b.watches?.[k]).filter((v) => typeof v === 'number');
      drawMiniSpark(cv, vals, '#38bdf8');
    });
    if (entityWrap) {
      entityWrap.innerHTML = entityHtml;
      entityWrap.querySelectorAll('[data-live-ent]').forEach((tr) => {
        tr.addEventListener('mouseenter', () => {
          state.liveHoverEntityId = tr.dataset.liveEnt;
          drawLiveCenterCanvas(primaryMapWatch?.key || '', primaryMapWatch?.shape || { kind: 'number', hints: {} }, slice, primaryMapWatch?.latest);
        });
        tr.addEventListener('mouseleave', () => {
          state.liveHoverEntityId = null;
          drawLiveCenterCanvas(primaryMapWatch?.key || '', primaryMapWatch?.shape || { kind: 'number', hints: {} }, slice, primaryMapWatch?.latest);
        });
      });
    }
  }

  drawLiveCenterCanvas(
    primaryMapWatch?.key || '',
    primaryMapWatch?.shape || { kind: 'number', hints: {} },
    slice,
    primaryMapWatch?.latest,
  );

  // Causal timeline
  const tlBox = $('live-timeline-list');
  if (tlBox) {
    const allEvs = [];
    for (let i = Math.max(0, idx - 12); i <= idx; i++) {
      for (const ev of state.liveRing[i]?.events || []) allEvs.push(ev);
    }
    const selEv = allEvs.find((e) => e.id === state.liveSelectedEventId);
    const causeId = selEv?.cause || null;
    tlBox.innerHTML = allEvs.slice(-16).reverse().map((ev) => {
      const isSel = ev.id === state.liveSelectedEventId;
      const isCause = causeId && ev.id === causeId;
      const bCol = isSel ? 'var(--warning)' : isCause ? 'var(--accent)' : 'var(--line)';
      return `<button data-live-ev="${escapeHtml(ev.id)}" class="w-full text-left p-1-5 rounded border bg-sidebar text-11 font-mono" style="border-color:${bCol};">
        <div class="flex justify-between gap-1"><span class="font-semibold truncate">${escapeHtml(ev.name)}${isCause ? ' ← cause' : ''}</span><span class="text-muted tnum">${ev.t}ms</span></div>
        ${ev.data ? `<div class="text-10 text-sub truncate">${escapeHtml(JSON.stringify(ev.data).slice(0, 70))}</div>` : ''}
      </button>`;
    }).join('') || `<div class="text-11 text-muted p-2">${escapeHtml(t('live.noEvents'))}</div>`;
    tlBox.querySelectorAll('[data-live-ev]').forEach((b) => {
      b.addEventListener('click', () => {
        state.liveSelectedEventId = state.liveSelectedEventId === b.dataset.liveEv ? null : b.dataset.liveEv;
        renderLiveDock();
      });
    });
  }

  renderLiveTerminal(frame);
}

export function onLiveBatch(rawBatch) {
  if (!rawBatch || typeof rawBatch !== 'object') return;
  const approxSize = JSON.stringify(rawBatch).length;
  const enriched = {
    ...rawBatch,
    _bytes: approxSize,
    logEntries: buildFrameLogEntries(rawBatch),
  };
  state.liveRing.push(enriched);
  liveRingBytes += approxSize;
  while (state.liveRing.length > MAX_RING || liveRingBytes > MAX_RING_BYTES) {
    const dropped = state.liveRing.shift();
    if (dropped) liveRingBytes -= dropped._bytes || 0;
  }

  // Resolve callback callsites asynchronously (memoized)
  const locs = [
    ...(rawBatch.sources || []).map((s) => s.loc).filter(Boolean),
    ...(rawBatch.fns || []).map((f) => f.loc).filter(Boolean),
    ...Object.values(rawBatch.watchLocs || {}).filter(Boolean),
  ];
  if (locs.length) scheduleResolveCallsites(locs);

  // Send 1Hz digest to server for MCP / CLI visibility
  const now = Date.now();
  if (now - lastDigestSentAt >= 1000) {
    lastDigestSentAt = now;
    apiJson('/api/live/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rawBatch),
    }).catch(() => {});
  }

  if (!state.livePausedView) {
    renderLiveDock();
  }
}

export function setLiveActive(next) {
  state.liveActive = Boolean(next);
  if (state.liveActive) {
    hooks.sendBridgeControl?.('ov:rt-start', { windowMs: 200 });
  } else {
    hooks.sendBridgeControl?.('ov:rt-pause', {});
  }
  renderLiveDock();
}

export function initLiveControls() {
  $('ov-live-toggle-btn')?.addEventListener('click', () => setLiveActive(!state.liveActive));
  $('live-pause-btn')?.addEventListener('click', (e) => {
    state.livePausedView = !state.livePausedView;
    e.currentTarget.classList.toggle('is-on', state.livePausedView);
    e.currentTarget.textContent = state.livePausedView ? t('live.resumeView') : t('live.pauseView');
    if (!state.livePausedView) state.liveScrubIdx = null;
    renderLiveDock();
  });
  $('live-scrub-range')?.addEventListener('input', (e) => {
    state.livePausedView = true;
    state.liveScrubIdx = Number(e.target.value);
    const pb = $('live-pause-btn');
    if (pb) { pb.classList.add('is-on'); pb.textContent = t('live.resumeView'); }
    renderLiveDock();
  });
  $('live-path-add-btn')?.addEventListener('click', () => {
    const inp = $('live-path-input');
    const p = String(inp?.value || '').trim();
    if (!p) return;
    hooks.sendBridgeControl?.('ov:rt-watch-path', { path: p });
    if (inp) inp.value = '';
  });
  document.querySelectorAll('#live-term-filters [data-ltf]').forEach((b) => {
    b.addEventListener('click', () => {
      state.liveTermFilter = b.dataset.ltf;
      document.querySelectorAll('#live-term-filters [data-ltf]').forEach((x) => x.classList.toggle('is-on', x === b));
      renderLiveDock();
    });
  });
  $('live-term-search')?.addEventListener('input', (e) => {
    state.liveTermSearch = e.target.value;
    renderLiveDock();
  });
  $('live-term-clear')?.addEventListener('click', () => {
    for (const f of state.liveRing) f.logEntries = [];
    renderLiveDock();
  });
  $('live-term-toggle')?.addEventListener('click', () => {
    state.liveTermOpen = !state.liveTermOpen;
    renderLiveDock();
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!state.liveActive) return;
      if (document.visibilityState === 'hidden') hooks.sendBridgeControl?.('ov:rt-pause', {});
      else hooks.sendBridgeControl?.('ov:rt-start', { windowMs: 200 });
    });
  }
}
