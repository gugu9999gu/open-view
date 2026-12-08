import {
  state, $, hooks, escapeHtml, normalizeSafeInt, highlightLine, apiJson, ensureSourceLoaded,
} from './state.mjs';
import { computeBpWheelZoom } from './panel-blueprint.mjs';
import { t } from './i18n.mjs';

const MAX_ACTIVE_THUMB_IFRAMES = 24;
let thumbObserver = null;
const activeThumbOrder = [];
const thumbHtmlCache = new Map();
const inlineCodeCache = new Map();

/** Pure helper: builds a strictly sandboxed srcdoc thumbnail HTML document. */
export function buildPageThumbnailSrcdoc(html, viewport = { w: 1280, h: 800 }) {
  const vw = Math.max(320, Math.min(2560, Number(viewport?.w) || 1280));
  const scale = Math.max(0.12, Math.min(0.45, 206 / vw));
  const safeBody = String(html || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"><style>html,body{margin:0;padding:0;overflow:hidden;background:#141416;color:#e4e4e7;font-family:system-ui,-apple-system,sans-serif;}#ov-pf-scale{width:${vw}px;transform:scale(${scale.toFixed(4)});transform-origin:0 0;pointer-events:none;}</style></head><body><div id="ov-pf-scale">${safeBody}</div></body></html>`;
}

function renderSketchHtml(page) {
  const items = page?.sketch?.items || [];
  const bars = items.slice(0, 6).map((it) => {
    const cls = it.kind === 'heading' ? 'ov-pf-sk-head' : it.kind === 'button' ? 'ov-pf-sk-btn' : it.kind === 'input' ? 'ov-pf-sk-inp' : 'ov-pf-sk-blk';
    return `<div class="${cls}" title="${escapeHtml(it.label || it.tag)}">${escapeHtml((it.label || it.tag || '').slice(0, 22))}</div>`;
  }).join('');
  return `<div class="ov-pf-sketch">
    <div class="ov-pf-sketch-tag">${escapeHtml(t('pf.unvisitedSketch'))}</div>
    <div class="ov-pf-sketch-body">${bars || `<div class="ov-pf-sk-blk">${escapeHtml(page.pattern)}</div>`}</div>
  </div>`;
}

function accessPillHtml(page) {
  if (page.kind === 'hub') return `<span class="ov-pill text-10">${escapeHtml(t('pf.hubBadge'))}</span>`;
  if (page.kind === 'broken') return `<span class="ov-pill text-10 text-error" style="border-color:var(--error);">404</span>`;
  if (page.kind === 'cluster') return `<span class="ov-pill text-10" style="border-color:#a78bfa;color:#a78bfa;">${escapeHtml(t('pf.clusterCount', { count: page.memberCount || 0 }))}</span>`;
  const acc = page.access || { level: 'unknown', roles: [] };
  if (acc.level === 'public') return `<span class="ov-pill text-10 text-success" style="border-color:var(--success);">Public</span>`;
  if (acc.level === 'auth') return `<span class="ov-pill text-10 text-accent" style="border-color:var(--accent);">Auth</span>`;
  if (acc.level === 'role') return `<span class="ov-pill text-10" style="border-color:#a78bfa;color:#a78bfa;">Role: ${escapeHtml((acc.roles || []).join(','))}</span>`;
  return `<span class="ov-pill text-10 text-muted">${escapeHtml(t('pf.accessUnknown'))} ?</span>`;
}

function disconnectThumbObserver() {
  if (thumbObserver) {
    try { thumbObserver.disconnect(); } catch {}
    thumbObserver = null;
  }
  activeThumbOrder.length = 0;
}

function mountThumbIframe(slotEl, pageId) {
  if (!slotEl || slotEl.dataset.ovThumbLoaded === '1') return;
  const applyData = (snap) => {
    if (!slotEl.isConnected || !snap?.html) return;
    while (activeThumbOrder.length >= MAX_ACTIVE_THUMB_IFRAMES) {
      const old = activeThumbOrder.shift();
      if (old && old.isConnected) {
        old.innerHTML = `<div class="ov-pf-thumb-placeholder">${escapeHtml(t('pf.captured'))}</div>`;
        delete old.dataset.ovThumbLoaded;
      }
    }
    const ifr = document.createElement('iframe');
    ifr.setAttribute('sandbox', '');
    ifr.setAttribute('loading', 'lazy');
    ifr.className = 'ov-pf-thumb-iframe';
    ifr.srcdoc = buildPageThumbnailSrcdoc(snap.html, snap.viewport);
    slotEl.innerHTML = '';
    slotEl.appendChild(ifr);
    slotEl.dataset.ovThumbLoaded = '1';
    activeThumbOrder.push(slotEl);
  };
  if (thumbHtmlCache.has(pageId)) {
    applyData(thumbHtmlCache.get(pageId));
    return;
  }
  slotEl.dataset.ovThumbLoaded = 'pending';
  apiJson(`/api/flow/thumbnail?page=${encodeURIComponent(pageId)}`)
    .then((snap) => {
      thumbHtmlCache.set(pageId, snap);
      applyData(snap);
    })
    .catch(() => {
      delete slotEl.dataset.ovThumbLoaded;
    });
}

function buildDisplayNodesAndEdges(flow) {
  const rawPages = flow?.pages || [];
  const rawEdges = flow?.edges || [];
  const rawHubs = flow?.hubs || [];
  const rawBroken = flow?.brokenTargets || [];
  const collapse = state.pfClusterGroups || rawPages.length > 150;

  let displayPages = [];
  const idRemap = new Map();

  if (collapse) {
    const groups = new Map();
    for (const p of rawPages) {
      if (p.depth === 0 || p.issues?.includes('unreachable') || p.issues?.includes('orphan')) {
        displayPages.push(p);
        idRemap.set(p.id, p.id);
        continue;
      }
      const gKey = p.group || 'root';
      if (!groups.has(gKey)) groups.set(gKey, []);
      groups.get(gKey).push(p);
    }
    for (const [gKey, members] of groups.entries()) {
      if (members.length < 3) {
        for (const m of members) {
          displayPages.push(m);
          idRemap.set(m.id, m.id);
        }
      } else {
        const cid = `cluster:${gKey}`;
        const issues = [...new Set(members.flatMap((m) => m.issues || []))];
        displayPages.push({
          id: cid,
          kind: 'cluster',
          pattern: `/${gKey}/*`,
          group: gKey,
          platform: members[0].platform,
          file: members[0].file,
          line: 1,
          memberCount: members.length,
          members: members.map((m) => m.pattern),
          depth: Math.min(...members.map((m) => (m.depth >= 0 ? m.depth : 2))),
          access: members[0].access,
          visited: members.some((m) => m.visited),
          hasThumbnail: false,
          issues,
        });
        for (const m of members) idRemap.set(m.id, cid);
      }
    }
  } else {
    displayPages = [...rawPages];
    for (const p of rawPages) idRemap.set(p.id, p.id);
  }

  // Add hub nodes and broken targets
  const hubNodes = rawHubs.map((h) => ({
    id: h.id,
    kind: 'hub',
    pattern: h.label,
    file: h.file,
    line: 1,
    depth: 0,
    visited: true,
    hasThumbnail: false,
    access: { level: 'public', roles: [], confidence: 'ast', evidence: [{ file: h.file, line: 1, kind: 'layout-nav' }] },
    issues: [],
    coveredCount: (h.coveredPageIds || []).length,
  }));
  const brokenNodes = rawBroken.map((b) => ({
    id: b.id,
    kind: 'broken',
    pattern: `${b.pattern}`,
    file: b.evidence?.[0]?.file || '',
    line: b.evidence?.[0]?.line || 1,
    depth: 3,
    visited: false,
    hasThumbnail: false,
    access: { level: 'unknown', roles: [], confidence: 'ast', evidence: b.evidence || [] },
    issues: ['broken-target'],
  }));

  const allNodes = [...hubNodes, ...displayPages, ...brokenNodes];
  for (const h of hubNodes) idRemap.set(h.id, h.id);
  for (const b of brokenNodes) idRemap.set(b.id, b.id);

  // Position nodes into BFS depth columns + unreachable bottom lane
  const cols = new Map();
  const island = [];
  for (const n of allNodes) {
    if (n.kind !== 'hub' && n.kind !== 'broken' && (n.depth < 0 || n.issues?.includes('unreachable'))) {
      island.push(n);
    } else {
      const col = Math.max(0, Math.min(4, n.depth < 0 ? 1 : n.depth));
      if (!cols.has(col)) cols.set(col, []);
      cols.get(col).push(n);
    }
  }

  const colW = 264;
  const rowH = 198;
  let maxMainY = 260;
  const positioned = [];
  for (const [col, list] of [...cols.entries()].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => (a.kind === 'hub' ? -1 : b.kind === 'hub' ? 1 : String(a.pattern).localeCompare(String(b.pattern))));
    list.forEach((n, idx) => {
      const x = 20 + col * colW;
      const y = 34 + idx * rowH;
      maxMainY = Math.max(maxMainY, y + rowH);
      positioned.push({ ...n, x, y });
    });
  }

  const islandTop = maxMainY + 26;
  island.forEach((n, idx) => {
    const x = 20 + (idx % 4) * colW;
    const y = islandTop + 34 + Math.floor(idx / 4) * rowH;
    positioned.push({ ...n, x, y, inIsland: true });
  });

  // Remap edges cleanly
  const edgeSeen = new Set();
  const displayEdges = [];
  for (const e of rawEdges) {
    const s = idRemap.get(e.source);
    const dst = idRemap.get(e.target);
    if (!s || !dst || s === dst) continue;
    const k = `${s}>${dst}:${e.via}`;
    if (edgeSeen.has(k)) continue;
    edgeSeen.add(k);
    displayEdges.push({ ...e, source: s, target: dst });
  }

  const boardW = Math.max(820, (Math.max(...positioned.map((n) => n.x), 0) + 270));
  const boardH = Math.max(460, (Math.max(...positioned.map((n) => n.y), 0) + 220));
  return { nodes: positioned, edges: displayEdges, islandTop, hasIsland: island.length > 0, boardW, boardH };
}

function applyPfTransform() {
  const stage = $('pf-stage');
  if (!stage) return;
  stage.style.transform = `translate(${state.pfPanX}px, ${state.pfPanY}px) scale(${state.pfScale})`;
  const lbl = $('pf-zoom-label');
  if (lbl) lbl.textContent = `${Math.round(state.pfScale * 100)}%`;
}

export function renderFlowTerminal() {
  const body = $('pf-term-body');
  if (!body) return;
  body.classList.toggle('ov-hidden', !state.pfTermOpen);
  const toggleBtn = $('pf-term-toggle');
  if (toggleBtn) toggleBtn.textContent = state.pfTermOpen ? t('pf.termCollapse') : t('pf.termExpand');

  const q = (state.pfTermSearch || '').trim().toLowerCase();
  const logs = (state.flowLogs || []).slice().reverse().filter((l) => {
    if (state.pfTermFilter !== 'all' && l.cls !== state.pfTermFilter) return false;
    if (q && !(String(l.msg || '') + ' ' + String(l.tag || '') + ' ' + String(l.route || '')).toLowerCase().includes(q)) return false;
    return true;
  });

  const cntEl = $('pf-term-count');
  if (cntEl) cntEl.textContent = t('db.countUnit', { count: logs.length });

  body.innerHTML = logs.slice(0, 80).map((l, idx) => {
    const ts = l.ts ? String(l.ts).slice(11, 19) : '';
    const col = l.cls === 'ERR' ? 'var(--error)' : l.cls === 'AUTH' ? 'var(--warning)' : l.cls === 'SNAP' ? 'var(--success)' : 'var(--accent)';
    return `<button class="ov-term-row" data-pft-route="${escapeHtml(l.route || '')}" data-pft-idx="${idx}">
      <span class="text-muted tnum">${escapeHtml(ts)}</span>
      <span class="font-semibold" style="color:${col};">[${escapeHtml(l.tag || l.cls)}]</span>
      <span class="truncate">${escapeHtml(l.msg || '')}</span>
      <span class="text-muted">${escapeHtml(l.route || '')}</span>
    </button>`;
  }).join('') || `<div class="p-2-5 text-11 text-muted">${escapeHtml(t('pf.termEmpty'))}</div>`;

  body.querySelectorAll('[data-pft-route]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const route = btn.dataset.pftRoute;
      if (!route || !state.pageFlow) return;
      const match = (state.pageFlow.pages || []).find((p) => p.pattern === route)
        || (state.pageFlow.brokenTargets || []).find((b) => b.pattern === route);
      if (match) {
        state.pfSelectedPageId = match.id;
        state.pfSelectedEdgeId = null;
        renderPageFlowTab();
      }
    });
  });
}

function renderFlowInspector(flow, nodes, edges) {
  const box = $('pf-inspector');
  if (!box) return;
  if (state.pfSelectedEdgeId) {
    const e = edges.find((x) => x.id === state.pfSelectedEdgeId);
    if (!e) {
      box.innerHTML = `<div class="text-xs text-muted p-2">${escapeHtml(t('pf.selectHint'))}</div>`;
      return;
    }
    const src = nodes.find((n) => n.id === e.source);
    const dst = nodes.find((n) => n.id === e.target);
    box.innerHTML = `
      <div class="ov-stack-1">
        <div class="text-11 text-sub font-semibold">${escapeHtml(t('pf.inspectorEdge'))}</div>
        <div class="font-mono font-semibold text-xs">${escapeHtml(src?.pattern || e.source)} → ${escapeHtml(dst?.pattern || e.target)}</div>
        <div class="flex flex-wrap gap-1">
          <span class="ov-pill text-10">via: ${escapeHtml(e.via)}</span>
          <span class="ov-pill text-10">${escapeHtml(String(e.basis || 'static').toUpperCase())}</span>
        </div>
      </div>
      <div class="p-2 rounded-lg border bg-card ov-stack-1 text-11">
        <div class="font-semibold">${escapeHtml(t('pf.evidenceTitle'))}</div>
        ${(e.evidence || []).map((ev) => `<button class="ov-ctrl ov-ctrl-sm font-mono w-full justify-between" data-pf-open-file="${escapeHtml(ev.file)}" data-pf-open-line="${normalizeSafeInt(ev.line, 1)}"><span class="truncate">${escapeHtml(ev.file)}:${normalizeSafeInt(ev.line, 1)}</span><span>→</span></button>`).join('') || `<div class="text-muted">${escapeHtml(t('pf.observedOnly'))}</div>`}
        ${e.observed ? `<div class="text-sub font-mono">${escapeHtml(t('pf.observedCount', { count: e.observed.count || 1 }))}</div>` : ''}
      </div>`;
  } else {
    const page = nodes.find((n) => n.id === state.pfSelectedPageId) || nodes.find((n) => n.kind === 'route' || n.kind === 'screen') || nodes[0];
    if (!page) {
      box.innerHTML = `<div class="text-xs text-muted p-2">${escapeHtml(t('pf.empty'))}</div>`;
      return;
    }
    const inc = edges.filter((e) => e.target === page.id);
    const out = edges.filter((e) => e.source === page.id);
    const lensSt = flow?.lensStatus?.[page.id] || 'accessible';
    const acc = page.access || { level: 'unknown', roles: [], confidence: 'none', evidence: [] };
    box.innerHTML = `
      <div class="ov-stack-1">
        <div class="flex items-center justify-between gap-1">
          <span class="text-11 text-sub font-semibold">${escapeHtml(t('pf.inspectorPage'))}</span>
          <span class="ov-pill text-10 font-mono">${page.visited ? 'OBSERVED' : 'STATIC'}</span>
        </div>
        <div class="font-mono font-semibold text-xs">${escapeHtml(page.pattern)}</div>
        ${page.file ? `<button class="ov-ctrl ov-ctrl-sm font-mono truncate" data-pf-open-file="${escapeHtml(page.file)}" data-pf-open-line="${normalizeSafeInt(page.line, 1)}">${escapeHtml(page.file)}:${normalizeSafeInt(page.line, 1)}</button>` : ''}
      </div>
      <div class="p-2 rounded-lg border bg-card ov-stack-1 text-11">
        <div class="flex items-center justify-between"><span class="font-semibold">${escapeHtml(t('pf.accessTitle'))}</span>${accessPillHtml(page)}</div>
        <div class="flex items-center justify-between text-sub"><span>${escapeHtml(t('pf.lensStatusLabel'))}</span><span class="font-mono">${escapeHtml(t(`pf.status.${lensSt}`))}</span></div>
        <div class="flex items-center justify-between text-sub"><span>${escapeHtml(t('pf.confidenceLabel'))}</span><span class="font-mono">STATIC · ${escapeHtml(acc.confidence || 'none')}</span></div>
      </div>
      <div class="p-2 rounded-lg border bg-card ov-stack-1 text-11">
        <div class="font-semibold">${escapeHtml(t('pf.guardEvidence'))} (${(acc.evidence || []).length})</div>
        ${(acc.evidence || []).map((ev) => `<button class="ov-ctrl ov-ctrl-sm font-mono w-full justify-between" data-pf-open-file="${escapeHtml(ev.file)}" data-pf-open-line="${normalizeSafeInt(ev.line, 1)}"><span class="truncate">${escapeHtml(ev.file)}:${normalizeSafeInt(ev.line, 1)}</span><span class="text-muted">${escapeHtml(ev.kind)}</span></button>`).join('') || `<div class="text-muted">${escapeHtml(t('pf.noGuards'))}</div>`}
      </div>
      <div class="p-2 rounded-lg border bg-card ov-stack-1 text-11">
        <div class="font-semibold">${escapeHtml(t('pf.linksTitle', { inc: inc.length, out: out.length }))}</div>
        ${inc.slice(0, 8).map((e) => `<div class="font-mono text-sub truncate">← ${escapeHtml(nodes.find((n) => n.id === e.source)?.pattern || e.source)} (${escapeHtml(e.via)})</div>`).join('') || `<div class="text-warning">${escapeHtml(t('pf.noIncoming'))}</div>`}
        ${out.slice(0, 8).map((e) => `<div class="font-mono truncate">→ ${escapeHtml(nodes.find((n) => n.id === e.target)?.pattern || e.target)} (${escapeHtml(e.via)})</div>`).join('') || `<div class="text-muted">${escapeHtml(t('pf.noOutgoing'))}</div>`}
      </div>
      ${Array.isArray(page.observedAccess) && page.observedAccess.length ? `
        <div class="p-2 rounded-lg border bg-card ov-stack-1 text-11">
          <div class="font-semibold">${escapeHtml(t('pf.observedHistory'))}</div>
          ${page.observedAccess.slice(-6).reverse().map((o) => `<div class="font-mono text-sub">[${escapeHtml(o.persona || 'unlabeled')}] HTTP ${escapeHtml(String(o.status))}${o.location ? ` → ${escapeHtml(o.location)}` : ''}</div>`).join('')}
        </div>` : ''}
    `;
  }

  box.querySelectorAll('[data-pf-open-file]').forEach((btn) => {
    btn.addEventListener('click', () => {
      hooks.openSourceFile?.(btn.dataset.pfOpenFile, { lockedByUser: true, focusLine: Number(btn.dataset.pfOpenLine) || 1 });
      hooks.setTab?.('source');
    });
  });
}

export async function refreshPageFlow({ refresh = false } = {}) {
  try {
    const lens = state.pfLens || 'all';
    const data = await apiJson(`/api/flow?lens=${encodeURIComponent(lens)}${refresh ? '&refresh=1' : ''}`);
    state.pageFlow = data;
    if (Array.isArray(data.flowLogs)) state.flowLogs = data.flowLogs;
    if (data.persona) state.pfPersona = data.persona;
    const badge = $('badge-pages');
    if (badge) badge.textContent = String((data.pages || []).length);
    if (state.activeTab === 'pages') renderPageFlowTab();
    return data;
  } catch {
    return null;
  }
}

export function renderPageFlowTab() {
  const flow = state.pageFlow;
  const badge = $('badge-pages');
  if (badge) badge.textContent = String((flow?.pages || []).length);

  // Sync lens buttons (all, anon, user, discovered roles)
  const lensWrap = $('pf-lens-group');
  if (lensWrap) {
    const roles = flow?.roles || [];
    const lensOpts = [
      { id: 'all', label: t('pf.lensAll') },
      { id: 'anon', label: t('pf.lensAnon') },
      { id: 'user', label: t('pf.lensUser') },
      ...roles.map((r) => ({ id: `role:${r}`, label: r })),
    ];
    lensWrap.innerHTML = lensOpts.map((opt) =>
      `<button data-pf-lens="${escapeHtml(opt.id)}" class="ov-ctrl ov-ctrl-sm ${state.pfLens === opt.id ? 'is-on' : ''}">${escapeHtml(opt.label)}</button>`,
    ).join('');
    lensWrap.querySelectorAll('[data-pf-lens]').forEach((b) => {
      b.addEventListener('click', () => {
        state.pfLens = b.dataset.pfLens;
        refreshPageFlow({ refresh: false });
      });
    });
  }

  // Sync session persona selector
  const personaSel = $('pf-persona-select');
  if (personaSel) {
    const roles = flow?.roles || [];
    const cur = state.pfPersona || flow?.persona || 'unlabeled';
    personaSel.innerHTML = [
      `<option value="unlabeled">${escapeHtml(t('pf.personaUnlabeled'))}</option>`,
      `<option value="anon">${escapeHtml(t('pf.lensAnon'))}</option>`,
      `<option value="user">${escapeHtml(t('pf.lensUser'))}</option>`,
      ...roles.map((r) => `<option value="role:${escapeHtml(r)}">role:${escapeHtml(r)}</option>`),
    ].join('');
    personaSel.value = cur;
  }

  // Sync issue filter chips with live counts
  const chipsWrap = $('pf-issue-chips');
  if (chipsWrap) {
    const findings = flow?.findings || [];
    const countOf = (kinds) => findings.filter((f) => kinds.includes(f.kind)).length;
    const chipDefs = [
      { id: 'orphan', label: t('pf.issueOrphan'), count: countOf(['orphan']), dot: 'var(--warning)' },
      { id: 'unreachable', label: t('pf.issueUnreachable'), count: countOf(['unreachable']), dot: 'var(--warning)' },
      { id: 'dead-end', label: t('pf.issueDeadEnd'), count: countOf(['dead-end', 'dead-end-shared-nav-only']), dot: 'var(--muted)' },
      { id: 'broken-target', label: t('pf.issueBroken'), count: countOf(['broken-target']), dot: 'var(--error)' },
      { id: 'loop-conflict', label: t('pf.issueLoopConflict'), count: countOf(['redirect-loop', 'observed-redirect-loop', 'auth-conflict']), dot: 'var(--error)' },
    ];
    chipsWrap.innerHTML = chipDefs.map((c) =>
      `<button data-pf-issue="${c.id}" class="ov-ctrl ov-ctrl-sm ${state.pfIssueFilter === c.id ? 'is-on' : ''}"><span class="ov-dot inline-block" style="background:${c.dot};"></span> ${escapeHtml(c.label)} <span class="font-mono tnum">${c.count}</span></button>`,
    ).join('');
    chipsWrap.querySelectorAll('[data-pf-issue]').forEach((b) => {
      b.addEventListener('click', () => {
        state.pfIssueFilter = state.pfIssueFilter === b.dataset.pfIssue ? null : b.dataset.pfIssue;
        renderPageFlowTab();
      });
    });
  }

  const dynNote = $('pf-dyn-note');
  if (dynNote) {
    const dyn = flow?.coverage?.unresolvedDynamicNav || 0;
    dynNote.textContent = dyn > 0 ? t('pf.unresolvedDyn', { count: dyn }) : '';
    dynNote.classList.toggle('ov-hidden', dyn <= 0);
  }

  const nodesLayer = $('pf-nodes-layer');
  const svg = $('pf-edges-svg');
  const stage = $('pf-stage');
  const islandBanner = $('pf-island-lane');
  if (!nodesLayer || !svg || !stage) return;

  disconnectThumbObserver();
  if (!flow || !(flow.pages || []).length) {
    nodesLayer.innerHTML = `<div class="p-4 text-xs text-muted">${escapeHtml(t('pf.empty'))}</div>`;
    svg.innerHTML = '';
    renderFlowInspector(flow, [], []);
    renderFlowTerminal();
    return;
  }

  const { nodes, edges, islandTop, hasIsland, boardW, boardH } = buildDisplayNodesAndEdges(flow);
  stage.style.width = `${boardW}px`;
  stage.style.height = `${boardH}px`;
  svg.setAttribute('width', String(boardW));
  svg.setAttribute('height', String(boardH));
  if (islandBanner) {
    islandBanner.classList.toggle('ov-hidden', !hasIsland);
    if (hasIsland) islandBanner.style.top = `${islandTop}px`;
  }

  const q = (state.pfSearch || '').trim().toLowerCase();
  const lensStatus = flow.lensStatus || {};
  const matchesFilter = (n) => {
    if (q && !(String(n.pattern) + ' ' + String(n.file || '') + ' ' + (n.access?.roles || []).join(' ')).toLowerCase().includes(q)) return false;
    if (state.pfIssueFilter) {
      const iss = n.issues || [];
      if (state.pfIssueFilter === 'loop-conflict') {
        return iss.includes('redirect-loop') || iss.includes('auth-conflict');
      }
      return iss.includes(state.pfIssueFilter);
    }
    return true;
  };

  const showThumbs = state.pfScale >= 0.5;
  nodesLayer.innerHTML = nodes.map((n) => {
    const ls = lensStatus[n.id] || 'accessible';
    const isSel = state.pfSelectedPageId === n.id;
    const dim = !matchesFilter(n);
    const hasErr = (n.issues || []).some((x) => x === 'broken-target' || x === 'redirect-loop' || x === 'auth-conflict');
    const isBlocked = ls === 'blocked';
    const isUnreach = ls === 'unreachable' || (n.issues || []).includes('unreachable');
    const showCode = state.pfOpenCodeIds.has(n.id);
    const cachedCode = inlineCodeCache.get(n.file || '');

    const thumbBox = !showThumbs
      ? ''
      : n.kind === 'hub'
        ? `<div class="ov-pf-thumb ov-pf-thumb-meta">${escapeHtml(t('pf.hubDesc', { count: n.coveredCount || 0 }))}</div>`
        : n.kind === 'broken'
          ? `<div class="ov-pf-thumb ov-pf-thumb-err">404 · ${escapeHtml(t('pf.issueBroken'))}</div>`
          : n.kind === 'cluster'
            ? `<div class="ov-pf-thumb ov-pf-thumb-meta">${escapeHtml((n.members || []).slice(0, 3).join(' · '))}</div>`
            : n.hasThumbnail
              ? `<div class="ov-pf-thumb" data-pf-thumb-id="${escapeHtml(n.id)}"><div class="ov-pf-thumb-placeholder">${escapeHtml(t('pf.captured'))}</div></div>`
              : `<div class="ov-pf-thumb">${renderSketchHtml(n)}</div>`;

    const issueBadges = [
      (n.issues || []).includes('orphan') ? `<span class="ov-pill text-10 text-warning" style="border-color:var(--warning);">${escapeHtml(t('pf.issueOrphan'))}</span>` : '',
      (n.issues || []).includes('redirect-loop') ? `<span class="ov-pill text-10 text-error" style="border-color:var(--error);">${escapeHtml(t('pf.issueLoop'))}</span>` : '',
      (n.issues || []).includes('auth-conflict') ? `<span class="ov-pill text-10 text-error" style="border-color:var(--error);">${escapeHtml(t('pf.issueConflict'))}</span>` : '',
    ].filter(Boolean).join('');

    const blockLine = isBlocked
      ? `<div class="ov-pf-block-bar">${escapeHtml(t('pf.blocked'))}${n.access?.loginTarget ? ` → ${escapeHtml(n.access.loginTarget)}` : ''}</div>`
      : '';

    const canPreview = state.config.proxyRunning && n.kind === 'route' && !n.needsParam;

    return `<div class="ov-pf-card ${isSel ? 'is-selected' : ''} ${dim ? 'is-dim' : ''} ${isBlocked ? 'is-blocked' : ''} ${isUnreach ? 'is-unreachable' : ''} ${hasErr ? 'is-error' : ''}" data-pf-page="${escapeHtml(n.id)}" style="left:${n.x}px;top:${n.y}px;">
      ${thumbBox}
      <div class="p-2 ov-stack-1">
        <div class="flex items-center justify-between gap-1">
          <span class="font-mono font-semibold text-xs truncate" title="${escapeHtml(n.pattern)}">${escapeHtml(n.pattern)}</span>
          ${(flow.entries || []).includes(n.id) ? `<span class="ov-pill text-10 text-accent shrink-0">${escapeHtml(t('pf.entryBadge'))}</span>` : ''}
        </div>
        <div class="flex flex-wrap items-center gap-1">${accessPillHtml(n)}${issueBadges}</div>
        ${blockLine}
        <div class="flex items-center gap-1 flex-wrap pt-0-5">
          ${n.file ? `<button class="ov-ctrl ov-ctrl-sm ${showCode ? 'is-on' : ''}" data-pf-code-toggle="${escapeHtml(n.id)}" data-pf-file="${escapeHtml(n.file)}">${escapeHtml(t('pf.btnCode'))}</button>` : ''}
          ${n.file ? `<button class="ov-ctrl ov-ctrl-sm" data-pf-src="${escapeHtml(n.file)}" data-pf-line="${normalizeSafeInt(n.line, 1)}">${escapeHtml(t('pf.btnSource'))}</button>` : ''}
          ${n.file && n.kind !== 'broken' ? `<button class="ov-ctrl ov-ctrl-sm" data-pf-bp="${escapeHtml(n.file)}">${escapeHtml(t('pf.btnBlueprint'))}</button>` : ''}
          ${canPreview ? `<button class="ov-ctrl ov-ctrl-sm" data-pf-visit="${escapeHtml(n.pattern)}">${escapeHtml(t('pf.btnVisit'))}</button>` : ''}
        </div>
      </div>
      ${showCode ? `<div class="ov-pf-inline-code ov-code-block" data-code-theme="${state.codeTheme}">${cachedCode || `<span class="text-muted">${escapeHtml(t('source.loading'))}</span>`}</div>` : ''}
    </div>`;
  }).join('');

  // Render SVG edges
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const defs = `<defs>
    <marker id="pf-arr-both" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#38bdf8"/></marker>
    <marker id="pf-arr-static" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#71717a"/></marker>
    <marker id="pf-arr-obs" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#e5a93c"/></marker>
    <marker id="pf-arr-err" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#e5484d"/></marker>
  </defs>`;
  const loopPageIds = new Set((flow.findings || []).filter((f) => f.kind === 'redirect-loop').flatMap((f) => f.pageIds || []));

  svg.innerHTML = defs + edges.map((e, idx) => {
    const a = nodeMap.get(e.source);
    const b = nodeMap.get(e.target);
    if (!a || !b) return '';
    const isErr = b.kind === 'broken' || (e.via === 'redirect' && loopPageIds.has(e.source) && loopPageIds.has(e.target));
    const isSel = state.pfSelectedEdgeId === e.id || state.pfSelectedPageId === e.source || state.pfSelectedPageId === e.target;
    const w = 220;
    const h = 148;
    let d;
    let lx;
    let ly;
    if (b.x > a.x + 120) {
      const x1 = a.x + w, y1 = a.y + h * 0.45, x2 = b.x, y2 = b.y + h * 0.45;
      const dx = Math.max(36, (x2 - x1) * 0.44);
      d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      lx = (x1 + x2) / 2; ly = (y1 + y2) / 2 - 6;
    } else if (b.x < a.x - 120) {
      const x1 = a.x, y1 = a.y + h * 0.72, x2 = b.x + w, y2 = b.y + h * 0.72;
      const arcY = Math.max(y1, y2) + 28 + (idx % 2) * 14;
      d = `M ${x1} ${y1} C ${x1 - 28} ${arcY}, ${x2 + 28} ${arcY}, ${x2} ${y2}`;
      lx = (x1 + x2) / 2; ly = arcY - 6;
    } else {
      const x1 = a.x + w * 0.5, y1 = a.y + h, x2 = b.x + w * 0.5, y2 = b.y;
      d = `M ${x1} ${y1} L ${x2} ${y2}`;
      lx = x1 + 36; ly = (y1 + y2) / 2;
    }
    const col = isErr ? '#e5484d' : e.basis === 'both' ? '#38bdf8' : e.basis === 'observed' ? '#e5a93c' : '#71717a';
    const marker = isErr ? 'pf-arr-err' : e.basis === 'both' ? 'pf-arr-both' : e.basis === 'observed' ? 'pf-arr-obs' : 'pf-arr-static';
    const dash = e.basis === 'observed' || b.kind === 'broken' ? 'stroke-dasharray="6 4"' : '';
    const op = isSel || isErr ? 0.95 : 0.46;
    const lbl = e.via + (e.observed?.count ? ` (${e.observed.count})` : '');
    return `<g data-pf-edge="${escapeHtml(e.id)}" style="cursor:pointer;">
      <path d="${d}" fill="none" stroke="transparent" stroke-width="14" />
      <path d="${d}" fill="none" stroke="${col}" stroke-width="${isSel || isErr ? 2.2 : 1.5}" ${dash} marker-end="url(#${marker})" opacity="${op}" />
      ${(isSel || isErr || e.basis === 'observed') ? `<text x="${lx}" y="${ly}" text-anchor="middle" fill="${col}" font-size="11" font-family="ui-monospace,monospace">${escapeHtml(lbl)}</text>` : ''}
    </g>`;
  }).join('');

  // Bind lazy thumbnail IntersectionObserver
  if (showThumbs && typeof IntersectionObserver !== 'undefined') {
    const vp = $('pf-viewport');
    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const ent of entries) {
          if (ent.isIntersecting) {
            const pid = ent.target.getAttribute('data-pf-thumb-id');
            if (pid) mountThumbIframe(ent.target, pid);
          }
        }
      },
      { root: vp || null, rootMargin: '120px' },
    );
    nodesLayer.querySelectorAll('[data-pf-thumb-id]').forEach((el) => thumbObserver.observe(el));
  }

  // Bind card & edge clicks
  nodesLayer.querySelectorAll('[data-pf-page]').forEach((card) => {
    card.addEventListener('click', (ev) => {
      if (ev.target.closest('button')) return;
      state.pfSelectedPageId = card.dataset.pfPage;
      state.pfSelectedEdgeId = null;
      renderPageFlowTab();
    });
  });
  nodesLayer.querySelectorAll('[data-pf-code-toggle]').forEach((btn) => {
    btn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const pid = btn.dataset.pfCodeToggle;
      const file = btn.dataset.pfFile;
      if (state.pfOpenCodeIds.has(pid)) {
        state.pfOpenCodeIds.delete(pid);
        renderPageFlowTab();
        return;
      }
      state.pfOpenCodeIds.add(pid);
      renderPageFlowTab();
      if (file && !inlineCodeCache.has(file)) {
        try {
          const src = await ensureSourceLoaded(file);
          const snippet = (src.entries || []).slice(0, 20).map((ln) =>
            `<div class="whitespace-pre"><span class="text-muted mr-2 tnum">${String(ln.n).padStart(2, ' ')}</span>${highlightLine(ln.text, src.language || 'ts')}</div>`,
          ).join('');
          inlineCodeCache.set(file, snippet);
          if (state.activeTab === 'pages') renderPageFlowTab();
        } catch {}
      }
    });
  });
  nodesLayer.querySelectorAll('[data-pf-src]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hooks.openSourceFile?.(btn.dataset.pfSrc, { lockedByUser: true, focusLine: Number(btn.dataset.pfLine) || 1 });
      hooks.setTab?.('source');
    });
  });
  nodesLayer.querySelectorAll('[data-pf-bp]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      state.bpScope = btn.dataset.pfBp;
      hooks.setTab?.('flowmap');
    });
  });
  nodesLayer.querySelectorAll('[data-pf-visit]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const route = btn.dataset.pfVisit;
      if (route) {
        hooks.syncRoute?.(route, { allowAutoFile: false });
        hooks.loadActiveProxyFrames?.({ includeHiddenSecondary: false });
      }
    });
  });
  svg.querySelectorAll('[data-pf-edge]').forEach((g) => {
    g.addEventListener('click', () => {
      state.pfSelectedEdgeId = g.dataset.pfEdge;
      state.pfSelectedPageId = null;
      renderPageFlowTab();
    });
  });

  applyPfTransform();
  renderFlowInspector(flow, nodes, edges);
  renderFlowTerminal();
}

export function onFlowStreamMessage(msg) {
  if (!msg) return;
  if (msg.kind === 'flow-log' && msg.entry) {
    state.flowLogs = state.flowLogs || [];
    state.flowLogs.push(msg.entry);
    if (state.flowLogs.length > 250) state.flowLogs.splice(0, state.flowLogs.length - 250);
    if (state.activeTab === 'pages') renderFlowTerminal();
    return;
  }
  if (msg.kind === 'page-snapshot') {
    thumbHtmlCache.clear();
    refreshPageFlow({ refresh: false });
    return;
  }
  if (msg.kind === 'flow-updated') {
    refreshPageFlow({ refresh: false });
  }
}

export function initPageFlowControls() {
  $('pf-cluster-btn')?.addEventListener('click', (e) => {
    state.pfClusterGroups = !state.pfClusterGroups;
    e.currentTarget.classList.toggle('is-on', state.pfClusterGroups);
    renderPageFlowTab();
  });
  $('pf-search')?.addEventListener('input', (e) => {
    state.pfSearch = e.target.value;
    renderPageFlowTab();
  });
  $('pf-persona-select')?.addEventListener('change', (e) => {
    const label = e.target.value;
    state.pfPersona = label;
    apiJson('/api/flow/persona', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    }).then(() => refreshPageFlow({ refresh: false })).catch(() => {});
  });
  $('pf-refresh-btn')?.addEventListener('click', () => {
    thumbHtmlCache.clear();
    inlineCodeCache.clear();
    refreshPageFlow({ refresh: true });
    if (state.config.proxyRunning) hooks.postToProxyFrames?.('pf:capture', {});
  });
  $('pf-zoom-in')?.addEventListener('click', () => {
    state.pfScale = Math.min(1.4, Math.round(state.pfScale * 1.15 * 100) / 100);
    renderPageFlowTab();
  });
  $('pf-zoom-out')?.addEventListener('click', () => {
    state.pfScale = Math.max(0.35, Math.round(state.pfScale * 0.87 * 100) / 100);
    renderPageFlowTab();
  });
  $('pf-zoom-fit')?.addEventListener('click', () => {
    state.pfScale = 0.8;
    state.pfPanX = 12;
    state.pfPanY = 12;
    renderPageFlowTab();
  });

  const vp = $('pf-viewport');
  if (vp) {
    let pendingScale = null;
    vp.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const next = computeBpWheelZoom(e, vp.clientHeight, state.pfScale, pendingScale);
      pendingScale = next;
      state.pfScale = next;
      applyPfTransform();
    }, { passive: false });
    vp.addEventListener('mousedown', (e) => {
      if (e.target.closest('.ov-pf-card') || e.button !== 0) return;
      const sx = e.clientX, sy = e.clientY, bx = state.pfPanX, by = state.pfPanY;
      const onMove = (ev) => {
        state.pfPanX = bx + (ev.clientX - sx);
        state.pfPanY = by + (ev.clientY - sy);
        applyPfTransform();
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  document.querySelectorAll('#pf-term-filters [data-pft]').forEach((b) => {
    b.addEventListener('click', () => {
      state.pfTermFilter = b.dataset.pft;
      document.querySelectorAll('#pf-term-filters [data-pft]').forEach((x) => x.classList.toggle('is-on', x === b));
      renderFlowTerminal();
    });
  });
  $('pf-term-search')?.addEventListener('input', (e) => {
    state.pfTermSearch = e.target.value;
    renderFlowTerminal();
  });
  $('pf-term-clear')?.addEventListener('click', () => {
    state.flowLogs = [];
    renderFlowTerminal();
  });
  $('pf-term-toggle')?.addEventListener('click', () => {
    state.pfTermOpen = !state.pfTermOpen;
    renderFlowTerminal();
  });
}
