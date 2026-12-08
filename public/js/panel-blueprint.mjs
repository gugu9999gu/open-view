import {
  state, $, hooks, savePref, escapeHtml, normalizeSafeInt, highlightLine,
  getSortedRoutes, matchRouteNode,
} from './state.mjs';
import {
  nodeOf, isDomNodeId, collectDomNodes, domHandlersOf, matchDomNodeForHover, elementsForNode,
} from './exec-path.mjs';
import { t } from './i18n.mjs';

// Blueprint selection → highlight the matching elements inside the page on the left.
export function syncPageHighlight(nodeId) {
  state.bpSyncedNodeId = nodeId;
  if (!nodeId) { hooks.sendBridgeControl?.("ov:clear-sync"); return; }
  state.bpSyncLabel = (isDomNodeId(nodeId) ? state.bpDomNodes?.get(nodeId)?.title : nodeOf(nodeId)?.label) || "";
  const targets = elementsForNode(nodeId);
  if (!targets.length) {
    hooks.sendBridgeControl?.("ov:clear-sync");
    hooks.updatePipeline?.(undefined, t("bp.syncNone", { label: state.bpSyncLabel }));
    return;
  }
  hooks.sendBridgeControl?.("ov:sync-highlight", { targets });
}

export function buildLiveBlueprintGraph() {
  const g = state.graph;
  if (!g || !Array.isArray(g.nodes)) return { nodes: [], edges: [] };

  const scopes = getSortedRoutes();
  const sel = $("bp-scope-select");
  const prevScope = state.bpScope;
  const scopeList = scopes.slice(0, 35);
  if (prevScope && prevScope !== "all" && !scopeList.some((s) => s.path === prevScope)) {
    const foundScope = scopes.find((s) => s.path === prevScope);
    if (foundScope) scopeList.push(foundScope);
  }
  sel.innerHTML = `<option value="all">${escapeHtml(t("bp.allSummary"))}</option>` +
    `<option value="live">${escapeHtml(t("bp.liveScope"))}</option>` +
    scopeList.map((s) => `<option value="${escapeHtml(s.path)}">${escapeHtml(s.label)}</option>`).join("");
  if (prevScope && (prevScope === "all" || prevScope === "live" || scopeList.some((s) => s.path === prevScope))) sel.value = prevScope;
  else { state.bpScope = "all"; sel.value = "all"; }

  const nodeMap = state.allNodeById;
  const pickedIds = new Set();
  if (state.bpScope === "live") {
    const heatMap = state.liveHeat?.fnHeatByNodeId;
    if (heatMap && heatMap.size) {
      [...heatMap.entries()]
        .sort((a, b) => (b[1].heat || 0) - (a[1].heat || 0))
        .slice(0, 32)
        .forEach(([id]) => { if (nodeMap.has(id)) pickedIds.add(id); });
    }
    if (!pickedIds.size) {
      for (const n of g.nodes) {
        if (["route", "screen", "state", "function", "api"].includes(n.kind)) { pickedIds.add(n.id); if (pickedIds.size >= 24) break; }
      }
    }
  } else if (state.bpScope !== "all") {
    for (const n of g.nodes) if (n.path === state.bpScope && n.kind !== "project" && n.kind !== "file") pickedIds.add(n.id);
    for (let hop = 0; hop < 2; hop++) {
      for (const e of g.edges || []) {
        if (pickedIds.has(e.source)) { const t = nodeMap.get(e.target); if (t && t.kind !== "project") pickedIds.add(t.id); }
        if (pickedIds.has(e.target)) { const s = nodeMap.get(e.source); if (s && s.kind !== "project") pickedIds.add(s.id); }
      }
    }
  } else {
    for (const n of g.nodes) {
      if (["route", "screen", "state", "api", "db-op", "resource", "function"].includes(n.kind)) { pickedIds.add(n.id); if (pickedIds.size >= 36) break; }
    }
  }

  // DOM/JSX element candidates are chosen first so their handler targets can join the graph selection.
  let domFiles = [];
  let domCap = 0;
  if (state.bpShowDom) {
    if (state.bpScope !== "all") { domFiles = [state.bpScope]; domCap = 24; }
    else {
      const routeNode = matchRouteNode(state.currentRoute) || g.nodes.find((n) => n && n.kind === "route" && n.path && (n.route === state.currentRoute || n.label === state.currentRoute));
      if (routeNode) { domFiles = [routeNode.path]; domCap = 12; }
    }
  }
  const domRecs = state.bpShowDom ? collectDomNodes(domFiles, domCap) : [];
  if (!state.bpShowDom) state.bpDomNodes = new Map();
  const domHandlerTargets = [];
  for (const r of domRecs) {
    for (const h of domHandlersOf(r.item)) {
      if (domHandlerTargets.length >= 8) break;
      const tid = h.targetNodeId;
      if (typeof tid === "string" && nodeMap.get(tid) && nodeMap.get(tid).kind !== "project" && !domHandlerTargets.includes(tid)) domHandlerTargets.push(tid);
    }
  }
  // Nodes on the element's execution path come first so the board always shows what the page is doing.
  const ordered = new Set([...state.bpActiveNodeIds].filter((id) => !isDomNodeId(id) && nodeMap.get(id)?.kind !== "project").concat(domHandlerTargets, [...pickedIds]));
  const allSelected = [...ordered].map((id) => nodeMap.get(id)).filter(Boolean);
  const selectedNodes = allSelected.slice(0, 40);
  const selectedIdSet = new Set(selectedNodes.map((n) => n.id));
  const hasDom = domRecs.length > 0;
  state.bpColCount = hasDom ? 6 : 5;
  const colShift = hasDom ? 1 : 0;
  const cols = hasDom ? [[], [], [], [], [], []] : [[], [], [], [], []];
  for (const n of selectedNodes) {
    if (n.kind === "route" || n.kind === "screen") cols[0].push(n);
    else if (n.kind === "state") cols[1 + colShift].push(n);
    else if (n.kind === "function" || n.kind === "file") cols[2 + colShift].push(n);
    else if (n.kind === "api") cols[3 + colShift].push(n);
    else cols[4 + colShift].push(n);
  }

  const bpNodes = [];
  const catOf = (k) => (k === "route" || k === "screen" ? "ui" : k === "state" ? "state" : k === "api" ? "api" : k === "db-op" || k === "resource" ? "db" : "fn");
  cols.forEach((arr, colIdx) => {
    arr.forEach((n, rowIdx) => {
      const badgeBase = n.kind === "screen" ? t("bp.kind.screen") : n.kind.toUpperCase();
      const badge = n.platform ? `${badgeBase} · ${n.platform}` : badgeBase;
      bpNodes.push({
        id: n.id, col: colIdx, y: 28 + rowIdx * 168, cat: catOf(n.kind),
        title: n.label, fileKey: n.path || "", line: n.line || 1, badge, unused: Boolean(n.unused),
        summary: n.path ? n.path.split("/").slice(-2).join("/") : (n.status || "resource"),
        code: n.path ? `${n.label} (${n.path}:${n.line || 1})` : `${n.label} [${n.status || "sdk"}]`,
      });
    });
  });

  const bpEdges = [];
  for (const e of g.edges || []) {
    if (!selectedIdSet.has(e.source) || !selectedIdSet.has(e.target)) continue;
    if (e.kind === "contains" || e.kind === "declares" || e.kind === "declares-state") continue;
    const isExec = e.kind === "calls" || e.kind === "fetches-api" || e.kind === "queries-db" || e.kind.startsWith("handler:");
    bpEdges.push({ from: e.source, to: e.target, kind: isExec ? "exec" : "ref", label: e.kind });
  }
  if (hasDom) {
    const edgeSeen = new Set();
    for (const r of domRecs) {
      bpNodes.push(r.bpNode);
      let owner = g.nodes.find((n) => n && n.kind === "route" && n.path === r.fileKey);
      if (!owner) {
        for (const n of g.nodes) {
          if (!n || n.kind !== "function" || n.path !== r.fileKey || !((n.line || 0) <= r.line)) continue;
          if (!owner || (n.line || 0) > (owner.line || 0)) owner = n;
        }
      }
      if (owner && selectedIdSet.has(owner.id) && !edgeSeen.has(`${owner.id}>${r.id}`)) {
        edgeSeen.add(`${owner.id}>${r.id}`);
        bpEdges.push({ from: owner.id, to: r.id, kind: "ref", label: "renders" });
      }
      for (const h of domHandlersOf(r.item)) {
        const tid = h.targetNodeId;
        if (typeof tid !== "string" || !selectedIdSet.has(tid)) continue;
        const key = `${r.id}>${tid}`;
        if (edgeSeen.has(key)) continue;
        edgeSeen.add(key);
        bpEdges.push({ from: r.id, to: tid, kind: "exec", label: "handler:" + (h.event || h.prop || "on") });
      }
    }
  }
  if (state.bpScope === "live" && Array.isArray(state.liveHeat?.rtSources)) {
    state.liveHeat.rtSources.slice(0, 6).forEach((src, i) => {
      const sid = `rt-src:${src.id}`;
      bpNodes.push({
        id: sid,
        col: 0,
        y: 28 + (cols[0].length + i) * 168,
        cat: "ui",
        title: src.label || src.type,
        fileKey: src.resolved?.file || "",
        line: src.resolved?.line || 1,
        badge: `${String(src.type || "rt").toUpperCase()} · ${src.hz}/s`,
        unused: false,
        summary: `${src.hz}/s · ${src.ms ?? 0}ms`,
        code: `${src.type}: ${src.label} (${src.hz}/s)`,
      });
      if (src.targetNodeId && selectedIdSet.has(src.targetNodeId)) {
        bpEdges.push({ from: sid, to: src.targetNodeId, kind: "exec", label: `drives ${src.hz}/s` });
      }
    });
  }
  return { nodes: bpNodes, edges: bpEdges, totalAvailable: allSelected.length + domRecs.length };
}

/** Updates Blueprint node heat overlays in-place without rebuilding DOM on every 5Hz tick. */
export function applyBlueprintLiveHeat(heat) {
  const layer = $("bp-nodes-layer");
  if (!layer) return;
  const fnMap = heat?.fnHeatByNodeId;
  layer.querySelectorAll(".bp-node").forEach((el) => {
    const bid = el.dataset.bpId;
    const info = fnMap && bid ? fnMap.get(bid) : null;
    if (!info || !info.heat) {
      el.classList.remove("is-live", "is-live-steady", "is-live-pulse");
      el.style.removeProperty("--ov-heat");
      el.querySelector(".bp-live-stat")?.remove();
      return;
    }
    el.classList.add("is-live");
    el.classList.toggle("is-live-steady", (info.hz || 0) > 20);
    el.classList.toggle("is-live-pulse", (info.hz || 0) <= 20);
    el.style.setProperty("--ov-heat", String(Math.min(1, Math.max(0.15, info.heat)).toFixed(2)));
    const head = el.querySelector(".bp-node-head");
    if (head) {
      let badge = head.querySelector(".bp-live-stat");
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "bp-live-stat ov-pill text-10 font-mono tnum shrink-0";
        head.appendChild(badge);
      }
      badge.textContent = `${info.hz}/s${info.ms !== null && info.ms !== undefined ? ` · ${info.ms}ms` : ""}`;
    }
  });
}

let bpForcedRenderAt = 0;
let bpForcedTimer = null;
export function clearBpForcedTimer() {
  if (bpForcedTimer) { clearTimeout(bpForcedTimer); bpForcedTimer = null; }
}
// 휠 통과: 인스펙터·명시적 통과 영역·스크롤 가능한 자식 위에서는 줌 대신 기본 스크롤을 허용
export function bpWheelPassThrough(target, root) {
  for (let el = target; el && el !== root; el = el.parentElement) {
    if (el.id === "bp-ref-inspector" || el.hasAttribute?.("data-bp-wheel-pass")) return true;
    const oy = getComputedStyle(el).overflowY;
    if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 1) return true;
  }
  return false;
}
// 휠 줌 배율 계산: deltaMode 정규화, 핀치 감도, 단계 클램프, 미세 delta 누적(pendingScale) 후 0.35–1.65 클램프
export function computeBpWheelZoom(e, vpHeight, currentScale, pendingScale) {
  let dy = e.deltaY;
  if (e.deltaMode === 1) dy *= 16; else if (e.deltaMode === 2) dy *= vpHeight;
  const k = e.ctrlKey || e.metaKey ? 0.01 : 0.0015;
  const factor = Math.min(1.25, Math.max(0.8, Math.exp(-dy * k)));
  const base = pendingScale !== null && Math.abs(pendingScale - currentScale) <= 0.006 ? pendingScale : currentScale;
  return Math.min(1.65, Math.max(0.35, base * factor));
}
export function setBpHoveredDom(id) {
  const next = id || null;
  if (!next) clearBpForcedTimer();
  if (state.bpHoveredDomId === next) return;
  state.bpHoveredDomId = next;
  document.querySelectorAll("#bp-nodes-layer .bp-node").forEach((el) => {
    const bid = el.dataset.bpId;
    if (!isDomNodeId(bid) || state.bpActiveNodeIds.has(bid)) return;
    el.classList.toggle("is-active-ok", Boolean(next) && bid === next);
  });
}
export function ensureBpNodeVisible(id) {
  const n = state.boardNodeById?.get(id);
  const vp = $("bp-viewport");
  if (!n || !vp) return;
  const p = getNodeXY(n);
  const s = state.bpScale;
  const x = p.x * s + state.bpPanX, y = p.y * s + state.bpPanY;
  const w = 360 * s, h = 90 * s, W = vp.clientWidth, H = vp.clientHeight;
  if (x >= 0 && y >= 0 && x + w <= W && y + h <= H) return;
  if (x < 0 || x + w > W) state.bpPanX = Math.round(W / 2 - (p.x + 180) * s);
  if (y < 0 || y + h > H) state.bpPanY = Math.round(H / 2 - (p.y + 45) * s);
  applyBpTransform();
}
// Preview hover → blueprint DOM node highlight. Never calls syncPageHighlight/sendBridgeControl (loop guard).
export function updateBpDomHover(payload, meta, pinned) {
  if (state.activeTab !== "flowmap" || !state.bpShowDom) { clearBpForcedTimer(); return; }
  let id = matchDomNodeForHover(payload, meta);
  if (id) clearBpForcedTimer();
  const line = Number(meta?.line);
  if (!id && typeof meta?.fileKey === "string" && Number.isInteger(line)) {
    const list = state.graph?.uiElements?.[meta.fileKey];
    const key = `${meta.fileKey}:${line}`;
    if (Array.isArray(list) && list.some((it) => it && it.line === line) && state.bpForcedDomKey !== key) {
      const now = Date.now();
      const wait = 150 - (now - bpForcedRenderAt);
      clearBpForcedTimer();
      if (wait > 0 && !pinned) {
        const last = { payload, meta, pinned };
        bpForcedTimer = setTimeout(() => {
          bpForcedTimer = null;
          bpForcedRenderAt = 0;
          updateBpDomHover(last.payload, last.meta, last.pinned);
        }, wait);
        return;
      }
      state.bpForcedDomKey = key;
      bpForcedRenderAt = now;
      renderBlueprintBoard();
      id = matchDomNodeForHover(payload, meta);
    }
  }
  setBpHoveredDom(id);
  if (pinned && id) ensureBpNodeVisible(id);
}

export function getNodeXY(n) {
  const colWidths = [24, 414, 804, 1194, 1584, 1974];
  const colIdx = state.bpDirection === "rtl" ? state.bpColCount - 1 - n.col : n.col;
  const off = state.bpNodeOffsets[n.id] || { dx: 0, dy: 0 };
  return { x: (colWidths[colIdx] || 24) + off.dx, y: n.y + off.dy };
}

export function zoomBpAroundPoint(nextScale, px, py) {
  const clamped = Math.max(0.35, Math.min(1.65, Math.round(nextScale * 1000) / 1000));
  const worldX = (px - state.bpPanX) / state.bpScale;
  const worldY = (py - state.bpPanY) / state.bpScale;
  state.bpScale = clamped;
  state.bpPanX = px - worldX * clamped;
  state.bpPanY = py - worldY * clamped;
  applyBpTransform();
}

export function applyBpTransform() {
  $("bp-world").style.transform = `translate(${state.bpPanX}px, ${state.bpPanY}px) scale(${state.bpScale})`;
  $("bp-zoom-label").textContent = `${Math.round(state.bpScale * 100)}%`;
  const isCompact = state.bpScale < 0.78 && !state.bpForceExpandCode;
  document.querySelectorAll("#bp-nodes-layer .bp-node").forEach((el) => {
    const sel = state.bpSelectedNodeId && el.dataset.bpId === state.bpSelectedNodeId;
    el.classList.toggle("is-zoom-compact", isCompact && !sel);
  });
}

export function renderBlueprintBoard() {
  if (state.bpReplayTimer) stopBpReplay();
  const graph = buildLiveBlueprintGraph();
  const stepNums = new Map();
  (state.execPath || []).forEach((s, i) => s.nodeIds.forEach((id) => {
    if (!stepNums.has(id)) stepNums.set(id, []);
    if (!stepNums.get(id).includes(i + 1)) stepNums.get(id).push(i + 1);
  }));
  state.boardNodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  $("badge-nodes").textContent = String(state.graph?.nodes ? state.graph.nodes.length : graph.nodes.length);
  $("flowmap-badge").textContent = graph.totalAvailable > graph.nodes.length
    ? `${graph.nodes.length}/${graph.totalAvailable} NODES`
    : `${graph.nodes.length} NODES`;

  const layer = $("bp-nodes-layer");
  const isCompactDefault = state.bpScale < 0.78 && !state.bpForceExpandCode;
  const filterLower = state.bpFilter.trim().toLowerCase();

  layer.innerHTML = graph.nodes.map((n) => {
    const pos = getNodeXY(n);
    const sel = state.bpSelectedNodeId === n.id;
    const active = state.bpActiveNodeIds.has(n.id) || n.id === state.bpHoveredDomId;
    const filterMismatch = filterLower && !(n.title + " " + n.fileKey + " " + n.code).toLowerCase().includes(filterLower);
    const dim = filterMismatch || (state.bpFocusExec && state.bpActiveNodeIds.size > 0 && !active && !sel);
    return `<div class="bp-node ${isCompactDefault && !sel ? "is-zoom-compact" : ""} ${active ? "is-active-ok" : ""} ${sel ? "is-selected" : ""} ${dim ? "is-dim" : ""} ${n.isDom ? "bp-node-dom" : ""}" data-bp-id="${escapeHtml(n.id)}" style="left:${pos.x}px;top:${pos.y}px;">
      <div class="bp-node-head bp-cat-${n.cat}" data-drag-node="${escapeHtml(n.id)}">
        ${stepNums.has(n.id) ? `<span class="bp-step-badge" title="${escapeHtml(t("bp.stepOrderTitle"))}">${stepNums.get(n.id).join("·")}</span>` : ""}
        <span class="truncate">${escapeHtml(n.title)}</span>
        ${n.unused ? `<span class="ov-pill text-10 shrink-0" style="color:var(--warning);border-color:var(--warning);" title="${escapeHtml(t("bp.unusedTitle"))}">${escapeHtml(t("bp.unused"))}</span>` : ""}
        <span class="ov-pill text-10 shrink-0">${escapeHtml(n.badge)}</span>
      </div>
      <div class="bp-compact-summary">
        <span class="truncate text-sub">${escapeHtml(n.summary)}</span>
        <span class="text-10 font-mono text-accent shrink-0">${escapeHtml(n.fileKey ? `${n.fileKey.split("/").pop()}:${n.line}` : "")}</span>
      </div>
      <div class="bp-code-wrap">
        <div class="bp-pin-row">
          <span class="truncate text-sub">${escapeHtml(n.fileKey ? `${n.fileKey}:${n.line}` : n.summary)}</span>
          ${n.fileKey ? `<button class="ov-ctrl ov-ctrl-sm" style="height:20px;font-size:10px;" data-open-file="${escapeHtml(n.fileKey)}" data-open-line="${normalizeSafeInt(n.line, 1)}">${escapeHtml(t("bp.codeLink"))}</button>` : ""}
        </div>
        <div class="p-2 ov-code-block" data-code-theme="${state.codeTheme}" style="border:0;border-radius:0;">
          <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${highlightLine(n.code, "ts")}</div>
        </div>
      </div>
    </div>`;
  }).join("");

  layer.querySelectorAll("[data-open-file]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      hooks.openSourceFile?.(b.dataset.openFile, { lockedByUser: true, focusLine: Number(b.dataset.openLine) || 1 });
      hooks.setTab?.("source");
    });
  });

  layer.querySelectorAll(".bp-node").forEach((card) => {
    card.addEventListener("click", (e) => {
      if (e.target.closest("[data-open-file]")) return;
      if (card.dataset.justDragged === "1") { delete card.dataset.justDragged; return; }
      e.stopPropagation();
      const nid = card.dataset.bpId;
      state.bpSelectedNodeId = state.bpSelectedNodeId === nid ? null : nid;
      renderBlueprintBoard();
    });
  });

  layer.querySelectorAll("[data-drag-node]").forEach((head) => {
    head.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      const nid = head.dataset.dragNode;
      const cardEl = head.closest(".bp-node");
      const startX = e.clientX, startY = e.clientY;
      const baseOff = state.bpNodeOffsets[nid] || { dx: 0, dy: 0 };
      let dragged = false;
      const onMove = (ev) => {
        if (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3) dragged = true;
        state.bpNodeOffsets[nid] = { dx: baseOff.dx + (ev.clientX - startX) / state.bpScale, dy: baseOff.dy + (ev.clientY - startY) / state.bpScale };
        const el = [...layer.querySelectorAll(".bp-node")].find((x) => x.dataset.bpId === nid);
        const node = graph.nodes.find((x) => x.id === nid);
        if (el && node) { const p = getNodeXY(node); el.style.left = `${p.x}px`; el.style.top = `${p.y}px`; renderBlueprintEdges(graph); }
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (dragged && cardEl) cardEl.dataset.justDragged = "1";
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  });

  renderBlueprintEdges(graph);
  renderBpRefInspector(graph);
  applyBpTransform();
  if (state.bpSyncedNodeId !== state.bpSelectedNodeId) syncPageHighlight(state.bpSelectedNodeId);
}

export function renderBlueprintEdges(graph) {
  const svg = $("bp-edges-svg");
  const labelsSvg = $("bp-labels-svg");
  const nodeMap = state.boardNodeById;
  const wires = [], labels = [];
  const outCounts = new Map(), inCounts = new Map();

  graph.edges.forEach((e) => {
    if (!state.bpShowRefs && e.kind === "ref") return;
    outCounts.set(e.from, (outCounts.get(e.from) || 0) + 1);
    inCounts.set(e.to, (inCounts.get(e.to) || 0) + 1);
  });
  const outIdx = new Map(), inIdx = new Map();

  graph.edges.forEach((e, idx) => {
    if (!state.bpShowRefs && e.kind === "ref") return;
    const a = nodeMap.get(e.from), b = nodeMap.get(e.to);
    if (!a || !b) return;
    const posA = getNodeXY(a), posB = getNodeXY(b);
    const w = 256, hA = 114, hB = 114;
    const oi = outIdx.get(e.from) || 0; outIdx.set(e.from, oi + 1);
    const ii = inIdx.get(e.to) || 0; inIdx.set(e.to, ii + 1);
    const oFrac = 0.28 + ((oi + 0.5) / Math.max(1, outCounts.get(e.from) || 1)) * 0.50;
    const iFrac = 0.28 + ((ii + 0.5) / Math.max(1, inCounts.get(e.to) || 1)) * 0.50;
    const isForward = posB.x >= posA.x + w - 20;
    if (!isForward && e.kind === "ref" && state.bpSelectedNodeId !== e.from && state.bpSelectedNodeId !== e.to) return;

    const { d, lx, ly } = wireGeometry(posA, posB, oFrac, iFrac, idx);
    const isExecActive = state.bpActiveNodeIds.has(e.from) && state.bpActiveNodeIds.has(e.to);
    const isSel = state.bpSelectedNodeId === e.from || state.bpSelectedNodeId === e.to;
    const tone = isExecActive ? "active" : e.kind === "exec" ? "exec" : "ref";
    const dash = e.kind === "ref" ? 'stroke-dasharray="5 5"' : "";
    const anim = isExecActive ? 'class="bp-wire-glow"' : "";
    wires.push(`<path d="${d}" fill="none" stroke="${WIRE_COLORS[tone]}" stroke-width="${isExecActive || isSel ? 2.4 : 1.5}" ${dash} ${anim} marker-end="url(#bp-arrow-${tone})" opacity="${e.kind === "ref" && !isSel ? "0.55" : "0.92"}" />`);
    if ((isExecActive || isSel) && e.label) {
      labels.push(`<rect x="${lx - 38}" y="${ly - 10}" width="76" height="16" rx="5" fill="#19191b" stroke="${WIRE_COLORS[tone]}" stroke-width="1" />`);
      labels.push(`<text x="${lx}" y="${ly + 1}" text-anchor="middle" fill="#ededed" font-size="10" font-family="ui-monospace,monospace">${escapeHtml(e.label)}</text>`);
    }
  });

  // Execution order: one numbered arrow per step, drawn over the graph edges.
  const steps = state.execPath || [];
  const onBoard = (s) => s.nodeIds.filter((id) => nodeMap.has(id));
  state.bpPathSegments = [null];
  for (let i = 1; i < steps.length; i++) {
    const fromIds = onBoard(steps[i - 1]), toIds = onBoard(steps[i]);
    const a = nodeMap.get(fromIds[fromIds.length - 1]), b = nodeMap.get(toIds[0]);
    if (!a || !b || a.id === b.id) { state.bpPathSegments.push(null); continue; }
    const g = wireGeometry(getNodeXY(a), getNodeXY(b), 0.5, 0.5, i);
    state.bpPathSegments.push(g);
    wires.push(`<path d="${g.d}" fill="none" stroke="${WIRE_COLORS.path}" stroke-width="2.8" marker-end="url(#bp-arrow-path)" opacity="0.95" />`);
    labels.push(`<circle cx="${g.mx}" cy="${g.my}" r="10" fill="${WIRE_COLORS.path}" stroke="#0f0f10" stroke-width="2" />`);
    labels.push(`<text x="${g.mx}" y="${g.my + 4}" text-anchor="middle" fill="#0f0f10" font-size="11" font-weight="700" font-family="ui-monospace,monospace">${i + 1}</text>`);
  }

  const markers = Object.entries(WIRE_COLORS).map(([tone, color]) =>
    `<marker id="bp-arrow-${tone}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${color}" /></marker>`).join("");
  svg.innerHTML = `<defs>${markers}</defs>` + wires.join("");
  labelsSvg.innerHTML = labels.join("");
}

export const WIRE_COLORS = { active: "#4cc38a", exec: "#38bdf8", ref: "#71717a", path: "#4cc38a" };

// Bezier from node A to node B: forward wires leave the right edge, backward ones arc over the top.
export function wireGeometry(posA, posB, oFrac, iFrac, idx) {
  const w = 256, h = 114;
  let x1, y1, c1x, c1y, c2x, c2y, x2, y2, lx, ly;
  if (posB.x >= posA.x + w - 20) {
    x1 = posA.x + w; y1 = posA.y + h * oFrac; x2 = posB.x; y2 = posB.y + h * iFrac;
    const dx = Math.max(55, Math.abs(x2 - x1) * 0.45);
    c1x = x1 + dx; c1y = y1; c2x = x2 - dx; c2y = y2;
    lx = (x1 + x2) / 2; ly = (y1 + y2) / 2 - 6;
  } else {
    x1 = posA.x + w / 2; y1 = posA.y; x2 = posB.x + w / 2; y2 = posB.y;
    const arcY = Math.min(y1, y2) - 52 - (idx % 3) * 18;
    c1x = x1; c1y = arcY; c2x = x2; c2y = arcY;
    lx = (x1 + x2) / 2; ly = arcY - 6;
  }
  return {
    d: `M ${x1} ${y1} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${x2} ${y2}`, lx, ly,
    mx: (x1 + 3 * c1x + 3 * c2x + x2) / 8, my: (y1 + 3 * c1y + 3 * c2y + y2) / 8, // point at t = 0.5
  };
}

export function stopBpReplay() {
  clearTimeout(state.bpReplayTimer);
  state.bpReplayTimer = null;
  $("bp-replay-btn").textContent = t("bp.replay");
  $("bp-replay-btn").classList.remove("is-on");
  document.querySelectorAll("#bp-nodes-layer .bp-node").forEach((el) => el.classList.remove("is-replay-now", "is-replay-pending"));
  document.querySelectorAll("#bp-labels-svg .bp-replay-dot").forEach((el) => el.remove());
}

export function showReplayCaption(text, ms) {
  const cap = $("bp-replay-caption");
  cap.textContent = text;
  cap.classList.remove("ov-hidden");
  clearTimeout(state.bpCaptionTimer);
  if (ms) state.bpCaptionTimer = setTimeout(() => cap.classList.add("ov-hidden"), ms);
}

// Walk the execution path step by step: light each step's nodes and move a dot along the arrow into it.
export function startBpReplay() {
  const steps = state.execPath || [];
  if (steps.length < 2) { showReplayCaption(t("bp.replayNeedElement"), 2600); return; }
  if (state.activeTab !== "flowmap") hooks.setTab?.("flowmap");
  stopBpReplay();
  const stepMs = 950 / (Number($("bp-replay-speed").value) || 1);
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const nodesOf = (s) => s.nodeIds.map((id) => document.querySelector(`#bp-nodes-layer .bp-node[data-bp-id="${CSS.escape(id)}"]`)).filter(Boolean);
  steps.flatMap(nodesOf).forEach((el) => el.classList.add("is-replay-pending"));
  $("bp-replay-btn").textContent = t("bp.stop");
  $("bp-replay-btn").classList.add("is-on");
  let i = 0;
  const tick = () => {
    document.querySelectorAll("#bp-nodes-layer .bp-node.is-replay-now").forEach((el) => el.classList.remove("is-replay-now"));
    if (i >= steps.length) {
      showReplayCaption(t("bp.replayDone", { count: steps.length }), 2400);
      state.bpReplayTimer = setTimeout(stopBpReplay, 1200);
      return;
    }
    const st = steps[i];
    nodesOf(st).forEach((el) => { el.classList.remove("is-replay-pending"); el.classList.add("is-replay-now"); });
    const seg = state.bpPathSegments?.[i];
    if (seg && !reduced) animateReplayDot(seg.d, stepMs * 0.8);
    const rt = hooks.stepRuntime?.(st);
    showReplayCaption(`${i + 1}/${steps.length} · ${st.label}${rt ? ` · ${rt.text}` : ""}`);
    i += 1;
    state.bpReplayTimer = setTimeout(tick, stepMs);
  };
  tick();
}

export function animateReplayDot(d, ms) {
  const ns = "http://www.w3.org/2000/svg";
  const dot = document.createElementNS(ns, "circle");
  dot.setAttribute("r", "6");
  dot.setAttribute("fill", "#38bdf8");
  dot.setAttribute("class", "bp-replay-dot");
  const motion = document.createElementNS(ns, "animateMotion");
  motion.setAttribute("dur", `${Math.round(ms)}ms`);
  motion.setAttribute("path", d);
  motion.setAttribute("fill", "freeze");
  motion.setAttribute("begin", "indefinite");
  dot.appendChild(motion);
  $("bp-labels-svg").appendChild(dot);
  motion.beginElement();
  setTimeout(() => dot.remove(), ms + 150);
}

export function formatRefChip(nodeId, edgeLabel) {
  const domRec = isDomNodeId(nodeId) ? state.bpDomNodes?.get(nodeId) : null;
  const boardNode = state.boardNodeById?.get(nodeId) || domRec?.bpNode;
  const rawNode = domRec ? null : state.allNodeById?.get(nodeId);
  const title = boardNode?.title || rawNode?.label || String(nodeId || "").slice(0, 14);
  const fpath = boardNode?.fileKey || rawNode?.path || "";
  const line = boardNode?.line || rawNode?.line || 1;
  const loc = fpath ? `${fpath.split("/").pop()}:${line}` : "";
  return `<button class="ov-ctrl ov-ctrl-sm font-mono" data-jump-bp="${boardNode ? escapeHtml(nodeId) : ""}" data-jump-file="${escapeHtml(fpath)}" data-jump-line="${line}">
    <span>${escapeHtml(title)}</span>
    ${loc ? `<span class="text-muted">· ${escapeHtml(loc)}</span>` : ""}
    <span class="text-accent">(${escapeHtml(edgeLabel)})</span>
  </button>`;
}

export function renderBpRefInspector(graph) {
  const box = $("bp-ref-inspector");
  if (!state.bpSelectedNodeId || isDomNodeId(state.bpSelectedNodeId)) { box.classList.add("ov-hidden"); return; }
  const node = graph.nodes.find((n) => n.id === state.bpSelectedNodeId);
  if (!node) { box.classList.add("ov-hidden"); return; }
  const incoming = graph.edges.filter((e) => e.to === node.id);
  const outgoing = graph.edges.filter((e) => e.from === node.id);
  box.classList.remove("ov-hidden");
  box.innerHTML = `
    <div class="flex items-center justify-between gap-2 pb-1-5 border-b">
      <div class="flex items-center gap-2 min-w-0">
        <span class="ov-pill text-accent shrink-0">${escapeHtml(node.badge)}</span>
        <span class="font-semibold truncate">${escapeHtml(node.title)}</span>
        <span class="font-mono text-muted truncate">${escapeHtml(node.fileKey ? `${node.fileKey}:${node.line}` : "")}</span>
      </div>
      <div class="flex items-center gap-1-5 shrink-0">
        ${node.fileKey ? `<button id="bp-open-node-src" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t("bp.openSrc"))}</button>` : ""}
        <button id="bp-close-inspector" class="ov-ctrl ov-ctrl-sm">×</button>
      </div>
    </div>
    <div class="grid grid-cols-1 md-grid-cols-2 gap-2 pt-1-5 text-11">
      <div class="ov-stack-1"><div class="text-sub font-semibold">${escapeHtml(t("bp.incoming", { count: incoming.length }))}</div><div class="flex flex-wrap gap-1">${incoming.map((e) => formatRefChip(e.from, e.label)).join("") || `<span class="text-muted">${escapeHtml(t("bp.none"))}</span>`}</div></div>
      <div class="ov-stack-1"><div class="text-sub font-semibold">${escapeHtml(t("bp.outgoing", { count: outgoing.length }))}</div><div class="flex flex-wrap gap-1">${outgoing.map((e) => formatRefChip(e.to, e.label)).join("") || `<span class="text-muted">${escapeHtml(t("bp.none"))}</span>`}</div></div>
    </div>
  `;
  box.querySelectorAll("[data-jump-bp]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      if (b.dataset.jumpBp) { state.bpSelectedNodeId = b.dataset.jumpBp; renderBlueprintBoard(); }
      else if (b.dataset.jumpFile) { hooks.openSourceFile?.(b.dataset.jumpFile, { lockedByUser: true, focusLine: Number(b.dataset.jumpLine) || 1 }); hooks.setTab?.("source"); }
    });
  });
  $("bp-close-inspector")?.addEventListener("click", () => { state.bpSelectedNodeId = null; renderBlueprintBoard(); });
  $("bp-open-node-src")?.addEventListener("click", () => { hooks.openSourceFile?.(node.fileKey, { lockedByUser: true, focusLine: node.line }); hooks.setTab?.("source"); });
}

export function syncBlueprintToggleLabels() {
  if ($("bp-toggle-refs")) $("bp-toggle-refs").textContent = state.bpShowRefs ? t("bp.refsOn") : t("bp.refsOff");
  if ($("bp-toggle-focus")) $("bp-toggle-focus").textContent = state.bpFocusExec ? t("bp.focusOn") : t("bp.focusOff");
  if ($("bp-toggle-code-expand")) $("bp-toggle-code-expand").textContent = state.bpForceExpandCode ? t("bp.codeOn") : t("bp.codeOff");
  if ($("bp-toggle-dom")) {
    $("bp-toggle-dom").textContent = state.bpShowDom ? t("bp.domOn") : t("bp.domOff");
    $("bp-toggle-dom").classList.toggle("is-on", state.bpShowDom);
  }
  if ($("bp-replay-btn")) $("bp-replay-btn").textContent = state.bpReplayTimer ? t("bp.stop") : t("bp.replay");
}

export function initBlueprintControls() {
  $("bp-replay-btn").addEventListener("click", () => (state.bpReplayTimer ? stopBpReplay() : startBpReplay()));
  const vp = $("bp-viewport");
  let bpWheelPendingScale = null;
  vp.addEventListener("wheel", (e) => {
    if (bpWheelPassThrough(e.target, vp)) return;
    e.preventDefault();
    const next = computeBpWheelZoom(e, vp.clientHeight, state.bpScale, bpWheelPendingScale);
    bpWheelPendingScale = next;
    const r = vp.getBoundingClientRect();
    zoomBpAroundPoint(next, e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  vp.addEventListener("mousedown", (e) => {
    if (e.target.closest(".bp-node") || e.target.closest("#bp-ref-inspector")) return;
    if (e.button !== 0) return;
    vp.classList.add("is-panning");
    const startX = e.clientX, startY = e.clientY, baseX = state.bpPanX, baseY = state.bpPanY;
    let moved = false;
    const onMove = (ev) => {
      if (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3) moved = true;
      state.bpPanX = baseX + (ev.clientX - startX); state.bpPanY = baseY + (ev.clientY - startY);
      applyBpTransform();
    };
    const onUp = () => {
      vp.classList.remove("is-panning");
      window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp);
      if (!moved && state.bpSelectedNodeId) { state.bpSelectedNodeId = null; renderBlueprintBoard(); }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  $("bp-zoom-in").addEventListener("click", () => { const r = vp.getBoundingClientRect(); zoomBpAroundPoint(state.bpScale * 1.15, r.width / 2, r.height / 2); });
  $("bp-zoom-out").addEventListener("click", () => { const r = vp.getBoundingClientRect(); zoomBpAroundPoint(state.bpScale * 0.87, r.width / 2, r.height / 2); });
  $("bp-fit-btn").addEventListener("click", () => { state.bpScale = 0.56; state.bpPanX = 16; state.bpPanY = 16; applyBpTransform(); });
  $("bp-reset-pos-btn").addEventListener("click", () => { state.bpNodeOffsets = {}; state.bpScale = 0.60; state.bpPanX = 16; state.bpPanY = 16; renderBlueprintBoard(); });
  document.querySelectorAll(".bp-dir-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.bpDirection = b.dataset.bpDir;
      document.querySelectorAll(".bp-dir-btn").forEach((x) => { x.style.borderColor = x.dataset.bpDir === state.bpDirection ? "var(--accent)" : ""; });
      renderBlueprintBoard();
    });
  });
  $("bp-toggle-refs").addEventListener("click", () => { state.bpShowRefs = !state.bpShowRefs; syncBlueprintToggleLabels(); renderBlueprintBoard(); });
  $("bp-toggle-focus").addEventListener("click", () => { state.bpFocusExec = !state.bpFocusExec; syncBlueprintToggleLabels(); renderBlueprintBoard(); });
  $("bp-toggle-code-expand").addEventListener("click", () => { state.bpForceExpandCode = !state.bpForceExpandCode; syncBlueprintToggleLabels(); renderBlueprintBoard(); });
  const domToggleBtn = $("bp-toggle-dom");
  syncBlueprintToggleLabels();
  domToggleBtn.addEventListener("click", () => {
    state.bpShowDom = !state.bpShowDom;
    syncBlueprintToggleLabels();
    if (typeof savePref === "function") savePref("ov_bp_show_dom", state.bpShowDom ? "1" : "0");
    if (!state.bpShowDom) {
      state.bpHoveredDomId = null;
      state.bpForcedDomKey = null;
      if (isDomNodeId(state.bpSelectedNodeId)) { state.bpSelectedNodeId = null; syncPageHighlight(null); }
    }
    renderBlueprintBoard();
  });
  $("bp-scope-select").addEventListener("change", (e) => { state.bpScope = e.target.value; state.bpSelectedNodeId = null; renderBlueprintBoard(); });
  $("bp-filter-input").addEventListener("input", (e) => { state.bpFilter = e.target.value; renderBlueprintBoard(); });
}
