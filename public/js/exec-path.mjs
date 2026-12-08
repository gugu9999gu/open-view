import { state as defaultState, matchRouteNode as defaultMatchRouteNode } from './state.mjs';
import { t } from './i18n.mjs';

let state = defaultState;
let matchRouteNode = defaultMatchRouteNode;

export function setExecPathContext(customState, customMatchRouteNode) {
  state = customState || defaultState;
  matchRouteNode = customMatchRouteNode || defaultMatchRouteNode;
}

// ov:exec-path:start — pure graph walk, also loaded by test/exec-path.test.mjs
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const ANON_FN = new Set(["inline handler", "anonymous"]);

function graphIndex() {
  const g = state.graph;
  if (!g) return null;
  if (state.graphIndexFor !== g) {
    const out = new Map();
    for (const e of g.edges || []) {
      if (!out.has(e.source)) out.set(e.source, []);
      out.get(e.source).push(e);
    }
    state.graphIndexFor = g;
    state.graphIndex = { out };
  }
  return state.graphIndex;
}

const edgesOut = (idx, id, kinds) => (idx.out.get(id) || []).filter((e) => kinds.includes(e.kind));
const nodeOf = (id) => state.allNodeById.get(id);
const dbOpLabel = (d) => `${String(d.opKind || "query").toUpperCase()}${d.tableHint ? " " + d.tableHint : ""}`;
const fnsInFile = (fileKey) => (state.graph?.nodes || []).filter((n) => n.kind === "function" && n.path === fileKey);
const within = (fn, line) => (fn.line || 0) <= line && line <= (fn.endLine || fn.line || 0);

function enclosingComponent(fileKey, line) {
  const named = fnsInFile(fileKey).filter((f) => !ANON_FN.has(f.label) && (f.line || 0) <= line);
  const inside = named.filter((f) => f.endLine && within(f, line));
  const pool = inside.length ? inside : named;
  return pool.sort((a, b) => (b.line || 0) - (a.line || 0))[0] || null;
}

// A route file runs the method handler plus callbacks nested inside it (e.g. db.transaction(async (tx) => ...)).
function serverFunctionsFor(idx, fileId, method) {
  const fns = edgesOut(idx, fileId, ["declares"]).map((e) => nodeOf(e.target)).filter(Boolean);
  const handlers = fns.filter((f) => HTTP_METHODS.has(f.label));
  const picked = method && handlers.some((h) => h.label === method) ? handlers.filter((h) => h.label === method) : handlers;
  return fns.filter((f) => picked.includes(f) || (!HTTP_METHODS.has(f.label) && picked.some((h) => h.endLine && within(h, f.line || 0))));
}

function collectDbOps(idx, fnIds, depth = 0, seen = new Set()) {
  const ops = [];
  for (const id of fnIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of edgesOut(idx, id, ["queries-db"])) { const d = nodeOf(e.target); if (d) ops.push(d); }
    if (depth < 2) ops.push(...collectDbOps(idx, edgesOut(idx, id, ["calls"]).map((e) => e.target), depth + 1, seen));
  }
  return [...new Map(ops.map((d) => [d.id, d])).values()]
    .sort((a, b) => String(a.path).localeCompare(String(b.path)) || (a.line || 0) - (b.line || 0));
}

function dbSteps(ops, apiPath, dbLabel = "DB") {
  const steps = [];
  const tx = ops.find((d) => d.opKind === "transaction");
  const inTx = ops.filter((d) => d.inTransaction && d.opKind !== "transaction");
  const outside = ops.filter((d) => !d.inTransaction && d.opKind !== "transaction");
  const before = outside.filter((d) => !tx || d.path !== tx.path || (d.line || 0) < (tx.line || 0));
  const after = outside.filter((d) => !before.includes(d));
  const add = (kind, label, list) => {
    if (!list.length) return;
    steps.push({ kind, label, apiPath, nodeIds: list.map((d) => d.id), fileKey: list[0].path, line: list[0].line, tab: "db",
      title: list.map((d) => `${dbOpLabel(d)} · ${d.path}:${d.line}`).join("\n") });
  };
  add("db", `${dbLabel} ${before.map(dbOpLabel).join("·")}`, before);
  if (tx || inTx.length) add("db-tx", t("exec.tx", { ops: inTx.map(dbOpLabel).join("·") || "BEGIN…COMMIT" }, state.locale || null), tx ? [tx, ...inTx] : inTx);
  add("db-post", t("exec.postTx", { ops: after.map(dbOpLabel).join("·") }, state.locale || null), after);
  return steps;
}

function observedMethod(api) {
  const r = [...(state.traces?.requests || [])].reverse().find((x) => x.matchedApiRoute === api.label || x.path === api.label);
  return r?.method || null;
}

// Steps of what actually runs for one element, in source order. Length depends on the element.
function buildExecPath(meta, { forSync = false } = {}) {
  if (!meta) return [];
  const idx = graphIndex();
  const comp = meta.fileKey && state.graph ? enclosingComponent(meta.fileKey, meta.line || 1) : null;
  const routeNode = forSync ? null : matchRouteNode(state.currentRoute);
  const steps = [{
    kind: "ui", label: `${meta.tag || t("exec.element", null, state.locale || null)} ${String(meta.summary || "").slice(0, 24)}`.trim() + (meta.estimated ? t("exec.estimated", null, state.locale || null) : ""),
    nodeIds: [routeNode?.id, comp?.id].filter(Boolean), fileKey: meta.fileKey, line: meta.line, tab: "source",
  }];
  if (!idx) return steps;
  const seenFn = new Set();

  const pushApi = (api) => {
    if (!api) return;
    const method = observedMethod(api) || ((api.methods || []).length === 1 ? api.methods[0] : null);
    steps.push({ kind: "api", label: `${method || (api.methods || []).join("/") || t("exec.request", null, state.locale || null)} ${api.label}`, apiPath: api.label, nodeIds: [api.id], fileKey: api.path, line: 1, tab: "logs" });
    const fileId = edgesOut(idx, api.id, ["implemented-by"])[0]?.target;
    if (!fileId) return;
    const fns = serverFunctionsFor(idx, fileId, method);
    const handler = fns.find((f) => HTTP_METHODS.has(f.label)) || fns[0];
    if (handler) steps.push({ kind: "server", label: t("exec.server", { name: handler.label }, state.locale || null), apiPath: api.label, title: `${handler.path}:${handler.line}`, nodeIds: fns.map((f) => f.id), fileKey: handler.path, line: handler.line, tab: "source" });
    steps.push(...dbSteps(collectDbOps(idx, fns.map((f) => f.id)), api.label));
  };

  const expandFn = (fnId, depth) => {
    if (seenFn.has(fnId) || depth > 3) return;
    seenFn.add(fnId);
    const effects = edgesOut(idx, fnId, ["calls", "fetches-api", "updates-state", "queries-db"])
      .sort((a, b) => (Number(a.evidence?.line) || 0) - (Number(b.evidence?.line) || 0));
    const directDb = [];
    for (const e of effects) {
      const tNode = nodeOf(e.target);
      if (!tNode) continue;
      if (e.kind === "calls" && tNode.kind === "function") {
        steps.push({ kind: "fn", label: `${tNode.label}()`, nodeIds: [tNode.id], fileKey: tNode.path, line: tNode.line, tab: "source" });
        expandFn(tNode.id, depth + 1);
      } else if (e.kind === "fetches-api") pushApi(tNode);
      else if (e.kind === "updates-state") steps.push({ kind: "state", label: t("exec.state", { name: tNode.stateVar || tNode.label }, state.locale || null), title: `${tNode.label} · ${tNode.path}:${tNode.line}`, nodeIds: [tNode.id], fileKey: tNode.path, line: tNode.line, tab: "source" });
      else if (e.kind === "queries-db") directDb.push(tNode);
    }
    steps.push(...dbSteps(directDb, null));
  };

  const handlers = meta.handlers || [];
  for (const h of handlers) {
    const fn = (h.targetNodeId && nodeOf(h.targetNodeId)) || (h.targetName && meta.fileKey ? fnsInFile(meta.fileKey).find((f) => f.label === h.targetName) : null);
    steps.push({ kind: "handler", label: fn && !ANON_FN.has(fn.label) ? `${h.event} → ${fn.label}()` : h.event, title: `${h.event} → ${h.targetName}`,
      nodeIds: fn ? [fn.id] : [], fileKey: fn?.path || meta.fileKey, line: h.line || fn?.line || meta.line, tab: "source" });
    if (fn) expandFn(fn.id, 0);
  }
  if (!handlers.length && comp) {
    steps.push({ kind: "render", label: t("exec.render", { name: comp.label }, state.locale || null), title: `${comp.path}:${comp.line}`, nodeIds: [comp.id], fileKey: comp.path, line: comp.line, tab: "source" });
    for (const e of edgesOut(idx, comp.id, ["fetches-api"])) pushApi(nodeOf(e.target));
    steps.push(...dbSteps(collectDbOps(idx, [comp.id]), null, t("exec.renderData", null, state.locale || null)));
  }
  return steps.filter((s, i) => i === 0 || s.kind !== steps[i - 1].kind || s.label !== steps[i - 1].label).slice(0, 14);
}

// UI elements whose execution path passes through a blueprint node (for highlighting them in the page).
// ov:dom-nodes:start
const DOM_ID_PREFIX = "ovdom:";
const DOM_CLASS_TOKEN_RE = /^[A-Za-z0-9_\-:.\/\[\]%#()]{1,64}$/;
const DOM_ACTION_TAGS = new Set(["button", "a", "input", "select", "textarea", "form"]);
const DOM_LANDMARK_TAGS = new Set(["section", "main", "nav", "header", "footer", "article", "aside", "ul", "table", "dialog"]);
function isDomNodeId(id) { return typeof id === "string" && id.startsWith(DOM_ID_PREFIX); }
function classTokensOf(className) {
  if (className === null || className === undefined || typeof className === "object") return [];
  return String(className).split(/\s+/).filter((t) => DOM_CLASS_TOKEN_RE.test(t)).slice(0, 4);
}
function domHandlersOf(item) { return Array.isArray(item?.handlers) ? item.handlers.filter((h) => h && typeof h === "object") : []; }
function isDomEligible(item) {
  const tag = String(item.tag || "");
  const handlers = domHandlersOf(item);
  const hasInfo = Boolean(item.className) || Boolean(item.id) || handlers.length > 0 || Boolean(String(item.text || "").trim());
  if (!hasInfo) return false;
  if (/^[a-z]/.test(tag)) return true;
  return /^[A-Z]/.test(tag) && handlers.length > 0;
}
function domScore(item) {
  const tag = String(item.tag || "");
  let s = 0;
  if (domHandlersOf(item).length) s += 100;
  if (item.id) s += 40;
  if (DOM_ACTION_TAGS.has(tag)) s += 30;
  if (String(item.text || "").trim()) s += 15;
  if (DOM_LANDMARK_TAGS.has(tag)) s += 10;
  if (item.className) s += 5;
  return s;
}
function domHandlerProp(h) {
  const ev = String(h?.event || h?.prop || "").replace(/[^A-Za-z]/g, "");
  if (!ev) return "onX";
  return /^on[A-Z]/.test(ev) ? ev : "on" + ev[0].toUpperCase() + ev.slice(1);
}
function collectDomNodes(scopeFileKeys, cap = 24) {
  const out = new Map();
  state.bpDomNodes = out;
  const ui = state.graph && state.graph.uiElements;
  if (!ui || typeof ui !== "object") return [];
  const files = [...new Set((Array.isArray(scopeFileKeys) ? scopeFileKeys : []).filter((fk) => typeof fk === "string" && Array.isArray(ui[fk])))];
  const forced = typeof state.bpForcedDomKey === "string" ? state.bpForcedDomKey : null;
  const cands = [];
  const scan = (fk, onlyLine) => {
    const seen = new Map();
    const perLine = new Map();
    for (const item of ui[fk]) {
      if (!item || typeof item !== "object") continue;
      const line = Number.isInteger(item.line) && item.line > 0 ? item.line : 1;
      const k = perLine.get(line) || 0;
      perLine.set(line, k + 1);
      const isForced = forced === `${fk}:${line}`;
      if (onlyLine !== undefined && (line !== onlyLine || !isForced)) continue;
      if (!isForced && !isDomEligible(item)) continue;
      const c = { fk, item, line, k, score: domScore(item), forced: isForced, dupCount: 1, lines: new Set([line]) };
      if (!item.id && !domHandlersOf(item).length) {
        const key = `${item.tag}|${item.className || ""}|${String(item.text || "").trim()}`;
        const prev = seen.get(key);
        if (prev) {
          prev.dupCount += 1;
          prev.lines.add(line);
          if (isForced && !prev.forced) { prev.line = line; prev.item = item; prev.k = k; prev.forced = true; }
          continue;
        }
        seen.set(key, c);
      }
      cands.push(c);
      if (onlyLine !== undefined) break;
    }
  };
  for (const fk of files) scan(fk);
  if (forced) {
    const i = forced.lastIndexOf(":");
    const ffk = i > 0 ? forced.slice(0, i) : "";
    const fl = Number(forced.slice(i + 1));
    if (ffk && !files.includes(ffk) && Array.isArray(ui[ffk]) && Number.isInteger(fl)) scan(ffk, fl);
  }
  const limit = Math.max(0, Number(cap) || 0);
  const ranked = cands.filter((c) => !c.forced).sort((a, b) => b.score - a.score || a.line - b.line).slice(0, limit);
  const picked = cands.filter((c) => c.forced).concat(ranked)
    .sort((a, b) => a.line - b.line || a.k - b.k || (a.fk < b.fk ? -1 : a.fk > b.fk ? 1 : 0));
  return picked.map((c, row) => {
    const { fk, item, line } = c;
    const tag = String(item.tag || "div").replace(/[<>\s]/g, "").slice(0, 40) || "div";
    const classTokens = classTokensOf(item.className);
    const text = String(item.text || "").trim();
    const label = item.id ? `#${item.id}` : text ? text.slice(0, 24) : classTokens.length ? "." + classTokens.slice(0, 3).join(".") : "";
    const title = (label ? `<${tag}> ${label}` : `<${tag}>`) + (c.dupCount > 1 ? ` ×${c.dupCount}` : "");
    const attrs = [];
    if (item.id) attrs.push(`id="${String(item.id).slice(0, 40)}"`);
    if (item.className) attrs.push(`className="${String(item.className).slice(0, 60)}"`);
    for (const h of domHandlersOf(item).slice(0, 3)) attrs.push(`${domHandlerProp(h)}={${String(h.targetName || "fn").slice(0, 30)}}`);
    const code = `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}>`;
    const id = `${DOM_ID_PREFIX}${fk}:${line}:${c.k}`;
    const bpNode = { id, col: 1, y: 28 + row * 104, cat: "dom", title, fileKey: fk, line, badge: "DOM", unused: false, summary: String(item.className || "").slice(0, 60) || String(item.role || ""), code, isDom: true };
    const rec = { id, fileKey: fk, line, lines: [...(c.lines || [line])].sort((a, b) => a - b), item, tag, classTokens, title, dupCount: c.dupCount, bpNode };
    out.set(id, rec);
    return rec;
  });
}
function matchDomNodeForHover(payload, meta) {
  const p = payload && typeof payload === "object" ? payload : {};
  const recs = state.bpDomNodes instanceof Map ? [...state.bpDomNodes.values()] : [];
  if (!recs.length) return null;
  const tag = String(p.tag || "").replace(/[<>]/g, "").toLowerCase();
  const sameTag = (r) => String(r.item?.tag || "").toLowerCase() === tag;
  const fk = typeof meta?.fileKey === "string" ? meta.fileKey : "";
  const line = Number(meta?.line);
  if (fk && Number.isFinite(line)) {
    let hit = recs.filter((r) => r.fileKey === fk && (r.line === line || (Array.isArray(r.lines) && r.lines.includes(line))));
    if (hit.length > 1) hit = hit.filter(sameTag).concat(hit);
    if (hit[0]) return hit[0].id;
  }
  const eid = p.elementId || p.id;
  if (eid) { const r = recs.find((x) => x.item?.id && String(x.item.id) === String(eid)); if (r) return r.id; }
  const cls = new Set(String(p.className || "").split(/\s+/).filter(Boolean));
  if (!tag || !cls.size) return null;
  const r = recs.find((x) => sameTag(x) && x.classTokens.length && x.classTokens.every((t) => cls.has(t)));
  return r ? r.id : null;
}
function toSyncTarget(fk, item) {
  return {
    ovSrc: `${fk}:${item.line}`, id: item.id || null, name: item.name || null, placeholder: item.placeholder || null,
    tag: /^[a-z]/.test(String(item.tag || "")) ? item.tag : null,
    classTokens: classTokensOf(item.className),
    text: String(item.text || "").trim().slice(0, 40) || null,
    handlerNames: domHandlersOf(item).map((h) => (typeof h.targetNodeId === "string" ? nodeOf(h.targetNodeId)?.label : null)).filter((l) => l && !ANON_FN.has(l)),
  };
}
// ov:dom-nodes:end
function elementsForNode(nodeId) {
  if (isDomNodeId(nodeId)) { const r = state.bpDomNodes?.get(nodeId); return r ? [toSyncTarget(r.fileKey, r.item)] : []; }
  const node = nodeOf(nodeId);
  const out = [];
  for (const [fk, list] of Object.entries(state.graph?.uiElements || {})) {
    for (const item of list) {
      const hit = node?.kind === "route"
        ? fk === node.path
        : buildExecPath({ fileKey: fk, line: item.line, tag: `<${item.tag}>`, summary: item.text, handlers: item.handlers || [] }, { forSync: true })
            .some((s) => s.nodeIds.includes(nodeId));
      if (!hit) continue;
      out.push(toSyncTarget(fk, item));
    }
  }
  // Elements with their own handler or id are the precise matches; plain containers come last.
  return out.sort((a, b) => Number(Boolean(b.handlerNames.length || b.id)) - Number(Boolean(a.handlerNames.length || a.id))).slice(0, 12);
}
// ov:exec-path:end

export {
  HTTP_METHODS,
  ANON_FN,
  graphIndex,
  edgesOut,
  nodeOf,
  dbOpLabel,
  fnsInFile,
  within,
  enclosingComponent,
  serverFunctionsFor,
  collectDbOps,
  dbSteps,
  observedMethod,
  buildExecPath,
  DOM_ID_PREFIX,
  isDomNodeId,
  classTokensOf,
  domHandlersOf,
  isDomEligible,
  domScore,
  domHandlerProp,
  collectDomNodes,
  matchDomNodeForHover,
  toSyncTarget,
  elementsForNode,
};
