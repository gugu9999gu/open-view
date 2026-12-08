import {
  state, $, hooks, apiJson, applyConfig, mergeTraceSnapshot, capPush, upsertByKey, matchRouteNode,
} from './state.mjs';
import { t } from './i18n.mjs';

export async function connectTargetProxy(targetUrl) {
  $("ov-target-status").textContent = t("target.connecting");
  const res = await apiJson("/api/target", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ targetUrl }) });
  applyConfig(res.config);
  hooks.updateModeChrome?.();
  if (state.config.proxyRunning && state.config.proxyUrl) {
    hooks.loadActiveProxyFrames?.({ includeHiddenSecondary: true });
    $("ov-target-popover").classList.add("ov-hidden");
  }
  hooks.renderBlueprintBoard?.();
}

export async function loadLiveData(forceScan = false) {
  const [config, traces] = await Promise.all([
    apiJson("/api/config"),
    apiJson("/api/traces"),
  ]);
  const connChanged = applyConfig(config);
  hooks.renderGitHeaderBadge?.();
  if (config?.mobile?.webPreview?.available && config.proxyRunning && !state.hasSavedVp) {
    state.vpPreset = "mobile";
    state.vpW = 390;
    state.vpH = 844;
  }
  state.chaosRules = Array.isArray(config.chaosRules) ? config.chaosRules : [];
  mergeTraceSnapshot(traces);
  state.sourceCache.clear();
  hooks.updateModeChrome?.();
  if (config?.mobile?.detected || config?.mobile?.selectedDevice || state.viewerMode === "device") {
    hooks.refreshMobileStatus?.({ refreshDevices: false });
  }
  hooks.renderChaosBannerAndList?.();
  hooks.refreshSessionsList?.();
  hooks.renderDbTab?.();
  hooks.renderLogsTab?.();
  hooks.renderProjectTab?.();

  if (config.proxyRunning && config.proxyUrl) {
    const frame = $("live-proxy-frame");
    if (connChanged || !frame.src || frame.src === "about:blank") hooks.loadActiveProxyFrames?.({ includeHiddenSecondary: connChanged });
  }

  const envPromise = apiJson("/api/env")
    .then((envData) => {
      if (envData) {
        state.envData = envData;
        hooks.renderEnvTab?.();
        hooks.renderDbTab?.();
        hooks.renderProjectTab?.();
      }
    })
    .catch(() => null);

  const graphPromise = apiJson(`/api/graph${forceScan ? "?refresh=1" : ""}`).then(async (graph) => {
    state.graph = graph;
    state.allNodeById = new Map((graph.nodes || []).map((n) => [n.id, n]));
    const rootRoute = matchRouteNode(state.currentRoute);
    if (!state.activeSourceFile && rootRoute?.path) {
      state.activeSourceFile = rootRoute.path;
      state.bpScope = rootRoute.path;
    }
    hooks.renderStaticLauncher?.();
    hooks.renderSourceFileTabs?.();
    if (state.activeSourceFile) await hooks.renderSourceCodeViewer?.();
    hooks.renderSourceAccessBanner?.();
    hooks.renderBlueprintBoard?.();
    hooks.renderUnusedTab?.();
    hooks.renderProjectTab?.();
  });

  const designPromise = apiJson(`/api/design-sources${forceScan ? "?refresh=1" : ""}`)
    .then((designData) => {
      if (designData) {
        state.designData = designData;
        hooks.renderDesignTab?.();
        hooks.requestDesignCapture?.();
      }
    })
    .catch(() => null);

  const provPromise = apiJson("/api/provenance")
    .then((provData) => {
      if (provData) {
        state.provenanceData = provData;
        updateLiveBadgesOnly();
        if (state.activeTab === "logs") hooks.renderLogsTab?.();
      }
    })
    .catch(() => null);

  const flowPromise = hooks.refreshPageFlow ? hooks.refreshPageFlow({ refresh: forceScan }).catch(() => null) : Promise.resolve(null);
  await Promise.all([envPromise, graphPromise, designPromise, provPromise, flowPromise]);
}

export function updateLiveBadgesOnly() {
  hooks.renderRuntimeIssueBanner?.();
  const proxyIds = new Set((state.traces.requests || []).map((r) => r.traceId).filter(Boolean));
  const uniqEvs = (state.traces.events || []).filter((e) => !(e.kind === "network" && e.traceId && proxyIds.has(e.traceId)));
  const logCount = (state.traces.requests?.length || 0) + uniqEvs.length;
  $("badge-logs").textContent = String(logCount);
  const dbCount = (state.traces.transactions?.length || 0) + (state.traces.remoteDbOps?.length || 0);
  $("badge-db").textContent = String(dbCount);
  const provEl = $("badge-provenance");
  if (provEl) {
    const obsCount = (state.traces.provenanceAlerts || []).length;
    const staticCount = (state.provenanceData?.items || []).filter((i) => i.basis === "STATIC").length;
    provEl.textContent = String(obsCount + staticCount);
  }
}

export function scheduleSseRender() {
  if (state.sseRenderRaf) return;
  state.sseRenderRaf = requestAnimationFrame(() => {
    state.sseRenderRaf = null;
    updateLiveBadgesOnly();
    if (state.activeTab === "logs") hooks.renderLogsTab?.();
    else if (state.activeTab === "db") hooks.renderDbTab?.();
    else if (state.activeTab === "env") hooks.renderEnvTab?.();
    if (state.execPinnedAt) hooks.updatePipeline?.();
  });
}

export function subscribeStream() {
  if (typeof EventSource === "undefined") return;
  if (state.es) { try { state.es.close(); } catch (_) {} }
  const es = new EventSource("/api/stream");
  state.es = es;
  es.onmessage = async (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.kind === "hello") {
        const wasConnected = state.sseEverConnected;
        state.sseEverConnected = true;
        hooks.updateModeChrome?.();
        if (wasConnected) {
          const snap = await apiJson("/api/traces").catch(() => null);
          if (snap) mergeTraceSnapshot(snap);
        }
      } else if (msg.kind === "reset") {
        state.traces = { events: [], requests: [], transactions: [], raceAlerts: [], remoteDbOps: [], runtimeIssues: [], provenanceAlerts: [], queryDiagnostics: [], streamFrames: [], mobileLogs: [], observedEnvKeys: [] };
        state.waterfallCache.clear();
      } else if (msg.kind === "event" && msg.event) {
        capPush(state.traces.events, msg.event, 500);
        if ((msg.event?.kind === "bridge-ready" || msg.event?.type === "bridge-ready") && (msg.event?.standalone || msg.event?.channel === "BROWSER (STANDALONE)") && Date.now() < state.authTabPendingUntil) {
          hooks.reloadProxyFrames?.("standalone-bridge-ready");
        }
      } else if (msg.kind === "request-start" && msg.request) {
        capPush(state.traces.requests, msg.request, 200);
        if (msg.raceAlert) {
          state.traces.raceAlerts = state.traces.raceAlerts || [];
          upsertByKey(state.traces.raceAlerts, msg.raceAlert, "id", 50);
        }
      } else if ((msg.kind === "request-end" || msg.kind === "request-meta") && msg.request) {
        upsertByKey(state.traces.requests, msg.request, "traceId", 200);
      } else if (msg.kind === "server-span" && msg.transaction) {
        upsertByKey(state.traces.transactions, msg.transaction, "txId", 100);
      } else if (msg.kind === "remote-db-op" && msg.op) {
        state.traces.remoteDbOps = state.traces.remoteDbOps || [];
        capPush(state.traces.remoteDbOps, msg.op, 120);
      } else if (msg.kind === "race-alert" && msg.raceAlert) {
        state.traces.raceAlerts = state.traces.raceAlerts || [];
        upsertByKey(state.traces.raceAlerts, msg.raceAlert, "id", 50);
      } else if (msg.kind === "race-revoked" && msg.alertId) {
        state.traces.raceAlerts = (state.traces.raceAlerts || []).filter((a) => a.id !== msg.alertId);
      } else if (msg.kind === "runtime-issue" && msg.issue) {
        state.traces.runtimeIssues = state.traces.runtimeIssues || [];
        const idx = state.traces.runtimeIssues.findIndex((i) => i.fingerprint === msg.issue.fingerprint || i.id === msg.issue.id);
        if (idx >= 0) state.traces.runtimeIssues[idx] = msg.issue;
        else capPush(state.traces.runtimeIssues, msg.issue, 50);
      } else if (msg.kind === "runtime-issue-resolved" && msg.fingerprint) {
        state.traces.runtimeIssues = (state.traces.runtimeIssues || []).filter((i) => i.fingerprint !== msg.fingerprint);
      } else if (msg.kind === "provenance-alert" && msg.alert) {
        state.traces.provenanceAlerts = state.traces.provenanceAlerts || [];
        upsertByKey(state.traces.provenanceAlerts, msg.alert, "id", 60);
      } else if (msg.kind === "query-diagnostic" && msg.diagnostic) {
        state.traces.queryDiagnostics = state.traces.queryDiagnostics || [];
        upsertByKey(state.traces.queryDiagnostics, msg.diagnostic, "id", 80);
      } else if (msg.kind === "stream-frame" && msg.frame) {
        state.traces.streamFrames = state.traces.streamFrames || [];
        capPush(state.traces.streamFrames, msg.frame, 120);
      } else if (msg.kind === "mobile-log" || msg.kind === "mobile-devices") {
        hooks.onMobileStreamMessage?.(msg);
      } else if (msg.kind === "flow-updated" || msg.kind === "flow-log" || msg.kind === "page-snapshot") {
        hooks.onFlowStreamMessage?.(msg);
      } else if (msg.kind === "live-digest" && msg.digest) {
        if (!state.liveActive) hooks.onLiveBatch?.(msg.digest);
      } else if (msg.kind === "chaos-updated" && Array.isArray(msg.rules)) {
        state.chaosRules = msg.rules;
        hooks.renderChaosBannerAndList?.();
      } else if (msg.kind === "design-snapshot" || msg.kind === "design-updated") {
        apiJson("/api/design-sources").then((ds) => { state.designData = ds; if (state.activeTab === "design") hooks.renderDesignTab?.(); else $("badge-design").textContent = String((ds.items || []).length); }).catch(() => {});
      } else if (msg.kind === "graph-updated") {
        state.sourceCache.clear();
        apiJson("/api/graph").then(async (graph) => {
          state.graph = graph;
          state.allNodeById = new Map((graph.nodes || []).map((n) => [n.id, n]));
          hooks.renderStaticLauncher?.();
          hooks.renderSourceFileTabs?.();
          if (state.activeSourceFile) await hooks.renderSourceCodeViewer?.();
          hooks.renderSourceAccessBanner?.();
          if (state.activeTab === "flowmap") hooks.renderBlueprintBoard?.();
          hooks.refreshPageFlow?.({ refresh: false });
          hooks.renderUnusedTab?.();
          hooks.renderProjectTab?.();
        }).catch(() => {});
      } else if (msg.kind === "git-switched") {
        if (msg.config?.project !== state.config?.project || msg.config?.targetUrl !== state.config?.targetUrl) {
          hooks.onGitSwitched?.(msg);
        } else {
          if (msg.config) applyConfig(msg.config);
          hooks.renderGitHeaderBadge?.();
        }
      } else if (msg.kind === "env-updated") {
        Promise.all([apiJson("/api/env"), apiJson("/api/config")]).then(([envData, cfg]) => {
          state.envData = envData;
          applyConfig(cfg);
          hooks.updateModeChrome?.();
          hooks.renderGitHeaderBadge?.();
          hooks.renderEnvTab?.();
          hooks.renderDbTab?.();
        }).catch(() => {});
      } else if (msg.kind === "env-observed" && msg.envKey) {
        if (!state.traces.observedEnvKeys.includes(msg.envKey)) state.traces.observedEnvKeys.push(msg.envKey);
        for (const v of state.envData.variables || []) {
          if (v.key === msg.envKey) v.observed = true;
        }
      }
      scheduleSseRender();
    } catch (_) {}
  };
  es.onerror = async () => {
    try {
      const checkRes = await fetch("/api/config", { credentials: "same-origin" });
      if (checkRes.status === 401 || checkRes.status === 403) {
        $("ov-mode-dot").className = "ov-dot is-err";
        $("ov-mode-text").textContent = t("pipeline.sessionExpired");
        hooks.updatePipeline?.("ui", t("pipeline.sessionExpiredMsg"));
        es.close();
        return;
      }
    } catch (_) {}
    $("ov-mode-dot").className = "ov-dot";
    $("ov-mode-text").textContent = t("pipeline.sseReconnecting");
  };
}
