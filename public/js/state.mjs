// Shared Studio state, preferences, helpers, and cross-module hook registry.
import { normalizeLocale, setActiveLocaleValue, t } from './i18n.mjs';
export const hooks = {};

const ROLE_META = {
  container: { badge: "컨테이너", accent: "#2dd4bf" },
  text: { badge: "텍스트", accent: "#818cf8" },
  interactive: { badge: "버튼·입력", accent: "#38bdf8" },
  warn: { badge: "주의", accent: "#e5a93c" },
};

export function getRoleBadge(role) {
  const key = role === "container" || role === "text" || role === "interactive" || role === "warn" ? role : "container";
  return t(`role.${key}`);
}

const VP_PRESETS = {
  fill: { label: "채우기", w: 1200, h: 720 },
  mobile: { label: "모바일", w: 390, h: 844 },
  tablet: { label: "태블릿", w: 820, h: 1180 },
  laptop: { label: "노트북", w: 1366, h: 768 },
  desktop: { label: "PC", w: 1920, h: 1080 },
  dual: { label: "나란히", w: 390, h: 844 },
};

const TAG_ALIASES = {
  a: ["a", "link"], link: ["a", "link"], button: ["button", "link"],
  input: ["input"], textarea: ["textarea"], select: ["select"],
  h1: ["h1", "heading"], h2: ["h2", "heading"], h3: ["h3", "heading"],
  p: ["p", "text"], span: ["span"], div: ["div", "section", "main"],
  section: ["section", "div"], label: ["label"], form: ["form"],
};

function loadSavedPref(key, fallback) {
  try {
    if (typeof window === "undefined" || typeof localStorage === "undefined") return fallback;
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) { return fallback; }
}
function savePref(key, val) {
  try {
    if (typeof window === "undefined" || typeof localStorage === "undefined") return;
    localStorage.setItem(key, JSON.stringify(val));
  } catch (_) {}
}

const hasSavedVp = (() => {
  try { return typeof window !== "undefined" && typeof localStorage !== "undefined" && localStorage.getItem("ov_vp_v2") !== null; } catch { return false; }
})();
const savedVp = loadSavedPref("ov_vp_v2", { preset: "fill", w: 390, h: 844, scaleMode: "fit" });
const savedViewerMode = loadSavedPref("ov_viewer_mode_v1", null);
const savedDims = loadSavedPref("ov_studio_dims_v2", { workspaceH: 760, sourceH: 360, bpH: 460, rightPct: 54 });
const savedTheme = loadSavedPref("ov_ui_theme_v2", "dark");
const savedEditor = loadSavedPref("ov_ide_editor_v1", "vscode");
const savedLocale = normalizeLocale(loadSavedPref("ov_ui_locale_v1", "ko"));
setActiveLocaleValue(savedLocale);

export const state = {
  uiTheme: savedTheme === "light" ? "light" : "dark",
  locale: savedLocale,
  ideEditor: savedEditor === "cursor" ? "cursor" : "vscode",
  config: { project: "", projectName: "open-view", mode: "static", targetUrl: null, proxyUrl: null, proxyRunning: false, bridgeNonce: "", remoteDb: { detected: false, providers: [] }, mobile: { detected: false, primary: null, stacks: [], webPreview: { available: false, kind: null }, selectedDevice: null } },
  hasSavedVp,
  viewerMode: savedViewerMode === "device" ? "device" : "web",
  viewerModeUserSet: savedViewerMode === "web" || savedViewerMode === "device",
  mobileStatus: null,
  mobileMode: "operate",
  mobileScreen: { w: 1080, h: 2400, etag: "" },
  mobileUiTree: null,
  mobileHoveredNodeId: null,
  graph: null,
  provenanceData: null,
  gitData: null,
  chaosRules: [],
  savedSessions: [],
  envData: { envFilesDetected: [], variables: [], dbConnections: [], envDiagnostics: [] },
  designData: null,
  pageFlow: null,
  pfLens: "all",
  pfPersona: "unlabeled",
  pfIssueFilter: null,
  pfClusterGroups: false,
  pfSearch: "",
  pfScale: 0.85,
  pfPanX: 12,
  pfPanY: 12,
  pfSelectedPageId: null,
  pfSelectedEdgeId: null,
  pfOpenCodeIds: new Set(),
  flowLogs: [],
  pfTermFilter: "all",
  pfTermSearch: "",
  pfTermOpen: true,
  liveActive: false,
  livePausedView: false,
  liveScrubIdx: null,
  liveHoverEntityId: null,
  liveSelectedEventId: null,
  liveRing: [],
  liveHeat: null,
  liveTermFilter: "all",
  liveTermSearch: "",
  liveTermOpen: true,
  dsReuseFilter: "all",
  dsKindFilter: "all",
  dsStyleFilter: "all",
  dsSearch: "",
  dsActiveHighlightId: null,
  dsCompareItemId: null,
  traces: { events: [], requests: [], transactions: [], raceAlerts: [], remoteDbOps: [], runtimeIssues: [], provenanceAlerts: [], queryDiagnostics: [], streamFrames: [], mobileLogs: [], observedEnvKeys: [] },
  sourceCache: new Map(),

  currentRoute: "/",
  bridgeReadyReceived: false,
  bridgeWarnTimer: null,
  proxyOrigin: "",
  frameOrigins: new WeakMap(),
  authTabPendingUntil: 0,
  lastAuthReloadAt: 0,
  proxyFallbackTried: false,
  proxyOriginWarn: false,

  activeTab: "source",
  activeSourceFile: "",
  userLockedFile: false,
  resultPinned: false,
  pinnedMeta: null,
  sourceReqSeq: 0,
  sourceExpandAll: false,
  secondaryRoute: "/",
  sseEverConnected: false,
  es: null,

  lineFocus: { file: null, hover: null, exec: [] },
  findQuery: "",
  findIndex: 0,

  hoverEnabled: true,
  hoverMode: "compact",
  hoverPosMode: "element",
  logHoverEvents: false,
  collapsePolling: true,
  logSearch: "",
  expandedNetIds: new Set(),
  expandedWaterfallIds: new Set(),
  waterfallCache: new Map(),
  replayOpenId: null,
  replayStatusMap: new Map(),
  replayConfirmMap: new Map(),
  replayRemoteRaceConfirmMap: new Map(),
  resolvedStacks: new Map(),
  hoverPinned: false,
  lastHoverMeta: null,
  bpShowDom: (() => { try { if (typeof window === "undefined" || typeof localStorage === "undefined") return true; const v = localStorage.getItem("ov_bp_show_dom"); return v !== "0" && v !== "false" && v !== '"0"'; } catch { return true; } })(),
  bpDomNodes: new Map(),
  bpHoveredDomId: null,
  bpForcedDomKey: null,
  bpColCount: 5,

  codeTheme: "vs-dark",
  autoScrollSource: true,
  impactDockOpen: true,
  logFilter: "all",

  vpPreset: savedVp.preset || "fill",
  vpW: Math.max(320, Math.min(3840, Number(savedVp.w) || 390)),
  vpH: Math.max(320, Math.min(3840, Number(savedVp.h) || 844)),
  vpScaleMode: savedVp.scaleMode === "100" ? "100" : "fit",
  vpScale: 1,

  dims: {
    workspaceH: Math.max(480, Math.min(1400, Number(savedDims.workspaceH) || 760)),
    sourceH: Math.max(180, Math.min(920, Number(savedDims.sourceH) || 360)),
    bpH: Math.max(280, Math.min(1000, Number(savedDims.bpH) || 460)),
    rightPct: Math.max(22, Math.min(78, Number(savedDims.rightPct) || 54)),
  },

  bpDirection: "ltr",
  bpShowRefs: true,
  bpFocusExec: true,
  bpForceExpandCode: false,
  bpSelectedNodeId: null,
  bpScope: "all",
  bpFilter: "",
  bpScale: 0.60,
  bpPanX: 16,
  bpPanY: 16,
  bpNodeOffsets: {},
  bpActiveNodeIds: new Set(),
  bpSyncedNodeId: null,
  execPath: [],
  execPinnedAt: null,
  execActiveKind: null,
  execStatusMsg: "",
  allNodeById: new Map(),
  boardNodeById: new Map(),
  sseRenderRaf: null,
};

export const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);

export const isLoopbackHost = (h) => h === "localhost" || h === "127.0.0.1";

export function alignedProxyUrl(raw, host = (typeof location !== "undefined" ? location.hostname : "127.0.0.1")) {
  try {
    const u = new URL(raw);
    if (isLoopbackHost(u.hostname) && isLoopbackHost(host)) u.hostname = host;
    return u.origin;
  } catch { return raw || ""; }
}

export function isAllowedProxyOrigin(origin) {
  const raw = state.config.proxyUrl;
  if (!raw || !origin || origin === "null") return false;
  try {
    const a = new URL(origin), b = new URL(raw);
    if (a.origin === b.origin) return true;
    return isLoopbackHost(a.hostname) && isLoopbackHost(b.hostname)
      && a.protocol === b.protocol && a.port === b.port;
  } catch { return false; }
}

export function applyConfig(cfg) {
  const prev = state.config;
  const sameConn = Boolean(prev)
    && Boolean(prev?.proxyRunning) === Boolean(cfg?.proxyRunning)
    && (prev?.proxyUrl || "") === (cfg?.proxyUrl || "")
    && (prev?.bridgeNonce || "") === (cfg?.bridgeNonce || "");
  state.config = cfg;
  const devUrl = cfg?.targetUrl || cfg?.projectDevUrl || "";
  if (devUrl !== state.shownDevUrl) {
    state.shownDevUrl = devUrl;
    const tIn = $("ov-target-input");
    const qIn = $("quick-target-input");
    if (tIn) tIn.value = devUrl;
    if (qIn) qIn.value = devUrl;
  }
  if (sameConn && state.proxyOrigin) return false;
  state.proxyOrigin = cfg?.proxyUrl ? alignedProxyUrl(cfg.proxyUrl) : "";
  state.proxyFallbackTried = false;
  state.proxyOriginWarn = false;
  state.frameOrigins = new WeakMap();
  return true;
}

export function proxyFrameUrl(route) {
  const r = typeof route === "string" && route.startsWith("/") ? route : "/";
  return `${state.proxyOrigin}${r === "/" ? "" : r}`;
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function capPush(arr, item, limit) {
  arr.push(item);
  if (arr.length > limit) arr.splice(0, arr.length - limit);
}

export function upsertByKey(arr, item, keyName, limit) {
  const idx = arr.findIndex((x) => x[keyName] === item[keyName]);
  if (idx >= 0) arr[idx] = item;
  else capPush(arr, item, limit);
}

export function normalizeSafeInt(v, fallback = 1) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(1, Math.trunc(n)) : fallback;
}

export function mergeTraceSnapshot(snap) {
  if (!snap || typeof snap !== "object") return;
  const mergeById = (existing, incoming, key, limit) => {
    const map = new Map();
    for (const x of (Array.isArray(incoming) ? incoming : [])) if (x && x[key]) map.set(x[key], x);
    for (const x of (Array.isArray(existing) ? existing : [])) if (x && x[key] && !map.has(x[key])) map.set(x[key], x);
    return [...map.values()].slice(-limit);
  };
  state.traces = {
    events: mergeById(state.traces.events, snap.events, "id", 500),
    requests: mergeById(state.traces.requests, snap.requests, "traceId", 200),
    transactions: mergeById(state.traces.transactions, snap.transactions, "txId", 100),
    raceAlerts: mergeById(state.traces.raceAlerts, snap.raceAlerts, "id", 50),
    remoteDbOps: mergeById(state.traces.remoteDbOps, snap.remoteDbOps, "id", 120),
    runtimeIssues: mergeById(state.traces.runtimeIssues, snap.runtimeIssues, "fingerprint", 50),
    provenanceAlerts: mergeById(state.traces.provenanceAlerts, snap.provenanceAlerts, "id", 60),
    queryDiagnostics: mergeById(state.traces.queryDiagnostics, snap.queryDiagnostics, "id", 80),
    streamFrames: mergeById(state.traces.streamFrames, snap.streamFrames, "id", 80),
    mobileLogs: mergeById(state.traces.mobileLogs, snap.mobileLogs, "id", 500),
    observedEnvKeys: Array.isArray(snap.observedEnvKeys) ? snap.observedEnvKeys : (state.traces.observedEnvKeys || []),
  };
  if (Array.isArray(snap.flowLogs)) state.flowLogs = snap.flowLogs.slice(-250);
  if (typeof snap.flowPersona === "string") state.pfPersona = snap.flowPersona;
}

export function tokenizeSinglePass(line, regex, getCls) {
  let out = "";
  let lastIdx = 0;
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(line)) !== null) {
    if (m.index > lastIdx) out += escapeHtml(line.slice(lastIdx, m.index));
    const cls = getCls(m);
    const chunk = escapeHtml(m[0]);
    out += cls ? `<span class="${cls}">${chunk}</span>` : chunk;
    lastIdx = m.index + m[0].length;
    if (m[0].length === 0) regex.lastIndex++;
  }
  if (lastIdx < line.length) out += escapeHtml(line.slice(lastIdx));
  return out;
}

export function highlightLine(rawLine, lang = "ts") {
  if (rawLine === null || rawLine === undefined) return "";
  const s = String(rawLine);
  if (lang === "sql") {
    const re = /(--.*$)|('[^']*')|\b(SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|BEGIN|COMMIT|ROLLBACK|FOR|UPDATE|AS|AND|OR|NOT|NULL|TRUE|FALSE)\b|\b(\d+(?:\.\d+)?)\b/gi;
    return tokenizeSinglePass(s, re, (m) => m[1] ? "tok-cmt" : m[2] ? "tok-str" : m[3] ? "tok-sql" : m[4] ? "tok-num" : null);
  }
  const re = /(\/\/.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(<\/?[A-Za-z][A-Za-z0-9.]*)|(\b(?:import|from|export|default|async|await|function|const|let|var|return|if|else|throw|try|catch|new|typeof|for|switch|case|break|class|struct|enum|fun|val|override|final|extends|implements|with|package|static|public|private|protected|suspend|some)\b)|(\b(?:useState|useEffect|useReducer|NextResponse|Promise|Error|Number|String|Boolean|JSON|Object|Array|Widget|State|View|StatelessWidget|StatefulWidget|Composable|Activity|Fragment)\b)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][A-Za-z0-9_$]*(?=\s*\())/g;
  return tokenizeSinglePass(s, re, (m) => m[1] ? "tok-cmt" : m[2] ? "tok-str" : m[3] ? "tok-tag" : m[4] ? "tok-kw" : m[5] ? "tok-type" : m[6] ? "tok-num" : m[7] ? "tok-fn" : null);
}

export async function apiJson(url, opts = {}) {
  const res = await fetch(url, { credentials: "same-origin", ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    if (data.code) err.code = data.code;
    throw err;
  }
  return data;
}

export async function ensureSourceLoaded(relPath) {
  if (!relPath) return null;
  if (state.sourceCache.has(relPath)) return state.sourceCache.get(relPath);
  try {
    const data = await apiJson(`/api/source?file=${encodeURIComponent(relPath)}`);
    const doc = { label: relPath.split("/").pop(), fullPath: data.file, lang: data.language || "ts", entries: data.entries || [] };
    state.sourceCache.set(relPath, doc);
    return doc;
  } catch (err) {
    return { label: relPath.split("/").pop(), fullPath: relPath, lang: "ts", entries: [{ n: 1, text: t("source.cannotLoad", { error: err.message }) }] };
  }
}

export function normalizePathPattern(p) {
  return String(p || "/").split("?")[0].replace(/\/+$/, "") || "/";
}

export function matchRouteNode(pathname) {
  const routes = (state.graph?.nodes || []).filter((n) => n.kind === "route");
  if (!routes.length) return null;
  const clean = normalizePathPattern(pathname);
  const exact = routes.find((r) => normalizePathPattern(r.label) === clean);
  if (exact) return exact;

  const cleanSegs = clean.split("/").filter(Boolean);
  for (const r of routes) {
    const segs = normalizePathPattern(r.label).split("/").filter(Boolean);
    if (segs.length !== cleanSegs.length) continue;
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      if ((segs[i].startsWith("[") && segs[i].endsWith("]")) || segs[i].startsWith(":")) continue;
      if (segs[i] !== cleanSegs[i]) { ok = false; break; }
    }
    if (ok) return r;
  }
  return null;
}

export function getSortedRoutes() {
  const routes = (state.graph?.nodes || []).filter((n) => n.kind === "route" || n.kind === "api");
  return [...routes].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "route" ? -1 : 1;
    const al = normalizePathPattern(a.label), bl = normalizePathPattern(b.label);
    if (al === "/" && bl !== "/") return -1;
    if (bl === "/" && al !== "/") return 1;
    const aDyn = al.includes("["), bDyn = bl.includes("[");
    if (aDyn !== bDyn) return aDyn ? 1 : -1;
    return al.localeCompare(bl);
  });
}

export function getAvailableSourceFiles() {
  const g = state.graph;
  if (!g || !Array.isArray(g.nodes)) return [];
  const priority = [];
  const seen = new Set();
  const pushPath = (p) => { if (p && !seen.has(p)) { seen.add(p); priority.push(p); } };
  if (state.activeSourceFile) pushPath(state.activeSourceFile);
  const matched = matchRouteNode(state.currentRoute);
  if (matched) pushPath(matched.path);
  for (const n of getSortedRoutes()) if (n.kind === "route") pushPath(n.path);
  for (const n of g.nodes) if (n.kind === "api" || n.kind === "db-op") pushPath(n.path);
  for (const n of g.nodes) { if (n.kind === "file") pushPath(n.path); if (priority.length >= 18) break; }
  return priority;
}

export { ROLE_META, VP_PRESETS, TAG_ALIASES, loadSavedPref, savePref };
