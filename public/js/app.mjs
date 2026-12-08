import {
  state, $, hooks, savePref, escapeHtml, apiJson, ensureSourceLoaded,
  proxyFrameUrl, normalizePathPattern, getSortedRoutes,
} from './state.mjs';
import {
  openSourceFile, renderSourceFileTabs, renderSourceAccessBanner, renderSourceCodeViewer,
  updatePipeline, clearResultPin, updateToastSettingsButtons, showHoverToast, unpinHoverToast,
  setExecPath, renderMiniChipStrip, stepRuntime, applySourceLiveHeat,
} from './panel-source.mjs';
import {
  renderBlueprintBoard, clearBpForcedTimer, setBpHoveredDom, updateBpDomHover,
  syncPageHighlight, initBlueprintControls, stopBpReplay, syncBlueprintToggleLabels, applyBlueprintLiveHeat,
} from './panel-blueprint.mjs';
import { renderRuntimeIssueBanner, renderLogsTab } from './panel-logs.mjs';
import { renderEnvTab, renderDbTab } from './panel-db-env.mjs';
import { renderUnusedTab, renderProjectTab, renderDesignTab } from './panel-design-unused.mjs';
import {
  loadActiveProxyFrames, reloadProxyFrames, setIframePointerLock, applyViewportLayout,
  syncRoute, sendBridgeControl, postToProxyFrames, requestDesignCapture,
  resetBridgeReadyTimer, initViewportControls, initBridgeMessageListener,
} from './preview-bridge.mjs';
import { connectTargetProxy, loadLiveData, subscribeStream } from './api.mjs';
import { refreshGitWorkspace, renderGitHeaderBadge, renderGitPopover, initGitControls, onGitSwitched } from './panel-git.mjs';
import { copyAiContextToClipboard, openSourceInIde } from './ai-context.mjs';
import { renderChaosBannerAndList, refreshSessionsList, renderSessionsList, initChaosAndSessionControls } from './panel-sessions.mjs';
import {
  refreshMobileStatus, renderMobileViewer, initMobileControls, onMobileStreamMessage, syncMobilePolling,
} from './panel-mobile.mjs';
import {
  refreshPageFlow, renderPageFlowTab, initPageFlowControls, onFlowStreamMessage,
} from './panel-pageflow.mjs';
import {
  renderLiveDock, initLiveControls, onLiveBatch,
} from './panel-live.mjs';
import { t, normalizeLocale, setActiveLocaleValue, applyDomTranslations } from './i18n.mjs';

const studioDesktopMq = window.matchMedia("(min-width: 960px) and (min-height: 521px)");

function applyStudioDims() {
  const desktop = studioDesktopMq.matches;
  $("split-workspace").style.height = "";
  $("bp-viewport").style.height = desktop ? "" : `${state.dims.bpH}px`;
  $("bp-viewport").style.flex = desktop ? "" : "none";
  $("source-code-scroller").style.height = `${state.dims.sourceH}px`;
  $("right-pane").style.width = window.innerWidth >= 960 ? `${state.dims.rightPct}%` : "";
  $("panel-size-readout").textContent = `${state.dims.rightPct}%`;
  savePref("ov_studio_dims_v2", state.dims);
}

let studioResizeRaf = 0;
function onStudioViewportChange() {
  if (studioResizeRaf) return;
  studioResizeRaf = requestAnimationFrame(() => {
    studioResizeRaf = 0;
    applyStudioDims();
    if (state.config.proxyRunning) applyViewportLayout();
  });
}
if (studioDesktopMq.addEventListener) studioDesktopMq.addEventListener("change", onStudioViewportChange);
window.addEventListener("resize", onStudioViewportChange);

function applyUiTheme() {
  if (state.uiTheme === "light") document.documentElement.setAttribute("data-ui-theme", "light");
  else document.documentElement.removeAttribute("data-ui-theme");
  savePref("ov_ui_theme_v2", state.uiTheme);
  document.querySelectorAll(".ui-theme-btn").forEach((b) => {
    b.classList.toggle("is-on", b.dataset.uiTheme === state.uiTheme);
    b.style.borderColor = b.dataset.uiTheme === state.uiTheme ? "var(--accent)" : "";
  });
}

function syncToggleButtonLabels() {
  const hoverLbl = $("hover-label");
  if (hoverLbl) hoverLbl.textContent = state.hoverEnabled ? t("inspect.on") : t("inspect.off");
  const dockBtn = $("toggle-impact-dock-btn");
  if (dockBtn) dockBtn.textContent = state.impactDockOpen ? t("source.chipsOn") : t("source.chipsOff");
  const scrollBtn = $("toggle-autoscroll-btn");
  if (scrollBtn) scrollBtn.textContent = state.autoScrollSource ? t("source.autoScrollOn") : t("source.autoScrollOff");
  syncBlueprintToggleLabels();
}

function applyUiLocale(nextLocale = state.locale, { rerender = true } = {}) {
  const loc = normalizeLocale(nextLocale);
  state.locale = loc;
  setActiveLocaleValue(loc);
  savePref("ov_ui_locale_v1", loc);

  const sel = $("ov-locale-select");
  if (sel && sel.value !== loc) sel.value = loc;
  document.querySelectorAll(".ui-locale-btn").forEach((b) => {
    const active = b.dataset.uiLocale === loc;
    b.classList.toggle("is-on", active);
    b.style.borderColor = active ? "var(--accent)" : "";
  });

  applyDomTranslations(document);
  syncToggleButtonLabels();

  if (!rerender) return;
  updateModeChrome();
  renderStaticLauncher();
  renderChaosBannerAndList();
  renderSessionsList();
  renderRuntimeIssueBanner();
  renderGitHeaderBadge();
  renderGitPopover();
  renderSourceFileTabs();
  renderSourceAccessBanner();
  if (state.activeSourceFile) renderSourceCodeViewer();
  if (state.pinnedMeta || state.lastHoverMeta) {
    setExecPath(state.pinnedMeta || state.lastHoverMeta, { pin: state.resultPinned });
  } else {
    renderMiniChipStrip();
    updatePipeline(undefined, state.config.proxyRunning ? t("pipeline.proxyReady") : t("pipeline.staticReady"));
  }
  applyViewportLayout();
  renderBlueprintBoard();
  renderLogsTab();
  renderEnvTab();
  renderDbTab();
  renderUnusedTab();
  renderDesignTab();
  renderProjectTab();
  renderMobileViewer();
  renderPageFlowTab();
  renderLiveDock();
}

function dismissOnboarding() {
  const card = $("ov-onboarding-card");
  if (card) card.classList.add("ov-hidden");
}

function setTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".tab-btn").forEach((b) => {
    const active = b.dataset.tab === tab;
    b.style.borderBottomColor = active ? "var(--accent)" : "transparent";
    b.style.color = active ? "var(--ink)" : "var(--sub)";
  });
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("ov-hidden", p.id !== `panel-${tab}`));
  if (tab !== "flowmap") clearBpForcedTimer();
  if (tab === "flowmap") renderBlueprintBoard();
  else if (tab === "pages") renderPageFlowTab();
  else if (tab === "logs") renderLogsTab();
  else if (tab === "env") renderEnvTab();
  else if (tab === "db") renderDbTab();
  else if (tab === "unused") renderUnusedTab();
  else if (tab === "design") renderDesignTab();
  else if (tab === "project") renderProjectTab();
}

function updateModeChrome() {
  const hasProxy = Boolean(state.config.proxyRunning);
  const mobileCfg = state.config?.mobile || {};
  const hasMobile = Boolean(mobileCfg.detected || (state.mobileStatus?.devices || []).length > 0);
  const showDevice = hasMobile && state.viewerMode === "device";

  $("mobile-view-switch")?.classList.toggle("ov-hidden", !hasMobile);
  $("viewer-mode-web")?.classList.toggle("is-on", !showDevice);
  $("viewer-mode-device")?.classList.toggle("is-on", showDevice);

  $("live-mobile-wrap")?.classList.toggle("ov-hidden", !showDevice);
  $("live-proxy-wrap").classList.toggle("ov-hidden", showDevice || !hasProxy);
  $("live-static-launcher").classList.toggle("ov-hidden", showDevice || hasProxy);
  $("open-auth-tab-btn")?.classList.toggle("ov-hidden", showDevice || !hasProxy);

  const dot = $("ov-mode-dot");
  const modeText = $("ov-mode-text");
  if (showDevice) {
    const hasCtrlDev = (state.mobileStatus?.devices || []).some((d) => d.controllable);
    dot.className = hasCtrlDev ? "ov-dot is-ok" : "ov-dot is-accent";
    modeText.textContent = "MOBILE LIVE";
    $("proxy-tag").textContent = "MOBILE";
    $("proxy-url").textContent = mobileCfg.primary ? `${mobileCfg.primary} · ${state.config.project || t("static.localProject")}` : (state.config.project || t("static.localProject"));
  } else if (hasProxy) {
    dot.className = "ov-dot is-ok";
    modeText.textContent = "LIVE PROXY";
    $("proxy-tag").textContent = "PROXY";
    $("proxy-url").textContent = proxyFrameUrl(state.currentRoute);
  } else {
    dot.className = "ov-dot is-accent";
    modeText.textContent = "STATIC AST";
    $("proxy-tag").textContent = "STATIC";
    $("proxy-url").textContent = state.config.project || t("static.localProject");
  }
  syncMobilePolling();
  $("ov-project-name").textContent = state.config.projectName || "project";
  $("ov-target-status").textContent = hasProxy
    ? `${t("target.connected", { proxy: state.proxyOrigin, target: state.config.targetUrl })}${state.proxyOriginWarn ? t("target.oauthWarn") : ""}`
    : t("target.disconnectedStatic");

  const remoteBadge = $("remote-db-badge");
  if (remoteBadge) {
    const remote = state.config?.remoteDb;
    const isRemote = Boolean(remote?.detected);
    remoteBadge.classList.toggle("ov-hidden", !isRemote);
    if (isRemote) {
      const hasProv = Array.isArray(remote.providers) && remote.providers.length;
      remoteBadge.textContent = hasProv
        ? t("header.remoteDbWithProv", { providers: remote.providers.join(", ") })
        : t("header.remoteDb");
    }
  }
  if (hasProxy) requestAnimationFrame(applyViewportLayout);
}

function renderStaticLauncher() {
  const g = state.graph;
  if (!g) return;
  const nodes = g.nodes || [], sortedRoutes = getSortedRoutes();
  const screens = nodes.filter((n) => n.kind === "screen");
  const routeAndScreens = [
    ...sortedRoutes.map((r) => ({ path: r.path, label: r.label, badge: r.kind.toUpperCase() })),
    ...screens.map((s) => ({ path: s.path, label: s.label, badge: s.platform ? `${t("static.screenBadge")} · ${s.platform}` : t("static.screenBadge") })),
  ];
  const resources = nodes.filter((n) => n.kind === "resource" || n.kind === "db-op");

  $("static-routes-count").textContent = t("static.countItems", { count: routeAndScreens.length });
  $("static-files-count").textContent = t("static.filesDb", { files: g.coverage?.files || 0, db: resources.length });
  $("static-coverage-note").textContent = t("static.coverageNote", {
    files: g.coverage?.files || 0,
    nodes: nodes.length,
    edges: (g.edges || []).length,
  });
  const truncEl = $("coverage-trunc-warn");
  if (truncEl) {
    if (g.coverage?.truncated) {
      truncEl.textContent = t("header.coverageTruncCount", { count: g.coverage.files });
      truncEl.classList.remove("ov-hidden");
    } else {
      truncEl.classList.add("ov-hidden");
    }
  }

  $("static-routes-list").innerHTML = routeAndScreens.slice(0, 24).map((r) => `
    <button data-launch-file="${escapeHtml(r.path)}" class="w-full text-left p-2 rounded-lg border bg-sidebar flex items-center justify-between gap-2">
      <span class="font-mono font-semibold truncate">${escapeHtml(r.label)}</span>
      <span class="ov-pill text-10 shrink-0">${escapeHtml(r.badge)}</span>
    </button>
  `).join("") || `<div class="text-muted">${escapeHtml(t("static.noRoutes"))}</div>`;

  $("static-resources-list").innerHTML = resources.slice(0, 24).map((r) => `
    <button data-launch-file="${escapeHtml(r.path || "")}" class="w-full text-left p-2 rounded-lg border bg-sidebar flex items-center justify-between gap-2">
      <span class="font-mono truncate">${escapeHtml(r.label)}</span>
      <span class="ov-pill text-10 shrink-0">${escapeHtml(r.hasLock ? "FOR UPDATE" : r.kind.toUpperCase())}</span>
    </button>
  `).join("") || `<div class="text-muted">${escapeHtml(t("static.noResources"))}</div>`;

  const routeSel = $("live-route-select");
  routeSel.innerHTML = sortedRoutes.map((r) => `<option value="${escapeHtml(r.label)}" data-file="${escapeHtml(r.path)}">${escapeHtml(r.label)}</option>`).join("") || `<option value="/">/</option>`;
  syncRoute(state.currentRoute, { allowAutoFile: false });

  $("static-limitations-box").innerHTML = `<div class="font-semibold text-ink">${escapeHtml(t("static.limitsTitle"))}</div>` + (g.coverage?.limitations || []).map((l) => `<div>• ${escapeHtml(l)}</div>`).join("");
  $("live-static-launcher").querySelectorAll("[data-launch-file]").forEach((btn) => {
    btn.addEventListener("click", () => { if (btn.dataset.launchFile) { openSourceFile(btn.dataset.launchFile, { lockedByUser: true, focusLine: null }); setTab("source"); } });
  });
}

function bindVerticalResizer(handleId, getInitial, onDelta, onDblClick) {
  const handle = $(handleId);
  if (!handle) return;
  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    setIframePointerLock(true);
    const startY = e.clientY;
    const base = getInitial();
    let rafId = null;
    const onMove = (ev) => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        onDelta(base + (ev.clientY - startY));
        applyStudioDims();
        applyViewportLayout();
      });
    };
    const onUp = () => {
      setIframePointerLock(false);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
  });
  if (onDblClick) handle.addEventListener("dblclick", () => { onDblClick(); applyStudioDims(); applyViewportLayout(); });
}

function initAllResizers() {
  const splitResizer = $("split-resizer");
  splitResizer.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    splitResizer.setPointerCapture(e.pointerId);
    setIframePointerLock(true);
    const wsRect = $("split-workspace").getBoundingClientRect();
    const onMove = (ev) => {
      state.dims.rightPct = Math.max(22, Math.min(78, Math.round(((wsRect.right - ev.clientX) / wsRect.width) * 100)));
      applyStudioDims();
      applyViewportLayout();
    };
    const onUp = () => {
      setIframePointerLock(false);
      splitResizer.removeEventListener("pointermove", onMove);
      splitResizer.removeEventListener("pointerup", onUp);
    };
    splitResizer.addEventListener("pointermove", onMove);
    splitResizer.addEventListener("pointerup", onUp);
  });
  splitResizer.addEventListener("dblclick", () => { state.dims.rightPct = 54; applyStudioDims(); applyViewportLayout(); });

  bindVerticalResizer("workspace-height-resizer", () => state.dims.workspaceH, (v) => { state.dims.workspaceH = Math.max(480, Math.min(1400, Math.round(v))); }, () => { state.dims.workspaceH = 760; });
  bindVerticalResizer("vp-stage-height-resizer", () => state.dims.workspaceH, (v) => { state.dims.workspaceH = Math.max(480, Math.min(1400, Math.round(v))); });
  bindVerticalResizer("source-height-resizer", () => state.dims.sourceH, (v) => { state.dims.sourceH = Math.max(180, Math.min(920, Math.round(v))); }, () => { state.dims.sourceH = 360; });
  bindVerticalResizer("bp-height-resizer", () => state.dims.bpH, (v) => { state.dims.bpH = Math.max(280, Math.min(1000, Math.round(v))); }, () => { state.dims.bpH = 460; });
}

function restoreSnapshotFromHash() {
  const h = String(location.hash || "");
  const m = /snap=([^&]+)/.exec(h);
  if (!m) return;
  try {
    const snap = JSON.parse(decodeURIComponent(escape(atob(m[1]))));
    if (!snap || typeof snap !== "object") return;
    const allowedTabs = new Set(["source", "flowmap", "pages", "logs", "env", "db", "unused", "design", "project"]);
    const allowedFilters = new Set(["all", "state", "click", "issue", "provenance", "streams", "mobile", "hover"]);
    const allowedPresets = new Set(["fill", "mobile", "tablet", "laptop", "desktop", "dual", "custom"]);
    if (typeof snap.route === "string" && /^\/(?!\/)/.test(snap.route)) {
      state.currentRoute = normalizePathPattern(snap.route);
    }
    if (typeof snap.vpPreset === "string" && allowedPresets.has(snap.vpPreset)) {
      state.vpPreset = snap.vpPreset;
    }
    if (Number.isFinite(Number(snap.vpW))) {
      state.vpW = Math.max(320, Math.min(3840, Math.round(Number(snap.vpW))));
    }
    if (Number.isFinite(Number(snap.vpH))) {
      state.vpH = Math.max(320, Math.min(3840, Math.round(Number(snap.vpH))));
    }
    if (typeof snap.activeTab === "string" && allowedTabs.has(snap.activeTab)) {
      state.activeTab = snap.activeTab;
    }
    if (typeof snap.activeSourceFile === "string" && snap.activeSourceFile.length <= 240 && !snap.activeSourceFile.includes("..")) {
      state.activeSourceFile = snap.activeSourceFile;
    }
    if (typeof snap.logFilter === "string" && allowedFilters.has(snap.logFilter)) {
      state.logFilter = snap.logFilter;
    }
    if (typeof snap.lang === "string") {
      state.locale = normalizeLocale(snap.lang);
      setActiveLocaleValue(state.locale);
    }
  } catch (_) {}
}

function bindChromeAndShortcuts() {
  document.querySelectorAll(".tab-btn").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
  $("ds-refresh-btn")?.addEventListener("click", async () => {
    const fresh = await apiJson("/api/design-sources?refresh=1").catch(() => state.designData);
    if (fresh) state.designData = fresh;
    renderDesignTab();
    if (state.config.proxyRunning) {
      const names = state.designData?.componentNames || [];
      postToProxyFrames("ds:capture", { names });
    }
  });
  document.querySelectorAll(".ds-reuse-btn").forEach((b) => b.addEventListener("click", () => { state.dsReuseFilter = b.dataset.dsReuse; renderDesignTab(); }));
  document.querySelectorAll(".ds-kind-btn").forEach((b) => b.addEventListener("click", () => { state.dsKindFilter = b.dataset.dsKind; renderDesignTab(); }));
  document.querySelectorAll(".ds-style-btn").forEach((b) => b.addEventListener("click", () => { state.dsStyleFilter = b.dataset.dsStyle; renderDesignTab(); }));
  $("ds-search-input")?.addEventListener("input", (e) => { state.dsSearch = e.target.value; renderDesignTab(); });
  document.querySelectorAll(".filter-btn").forEach((b) => b.addEventListener("click", () => { state.logFilter = b.dataset.filter; renderLogsTab(); }));
  document.querySelectorAll(".ui-theme-btn").forEach((b) => b.addEventListener("click", () => { state.uiTheme = b.dataset.uiTheme; applyUiTheme(); }));
  $("ov-locale-select")?.addEventListener("change", (e) => { applyUiLocale(e.target.value); });
  document.querySelectorAll(".ui-locale-btn").forEach((b) => b.addEventListener("click", () => { applyUiLocale(b.dataset.uiLocale); }));
  $("viewer-mode-web")?.addEventListener("click", () => {
    state.viewerMode = "web";
    state.viewerModeUserSet = true;
    savePref("ov_viewer_mode_v1", "web");
    updateModeChrome();
  });
  $("viewer-mode-device")?.addEventListener("click", () => {
    state.viewerMode = "device";
    state.viewerModeUserSet = true;
    savePref("ov_viewer_mode_v1", "device");
    updateModeChrome();
    refreshMobileStatus({ refreshDevices: false });
  });

  $("ov-snapshot-btn").addEventListener("click", (e) => { e.stopPropagation(); $("ov-snapshot-popover").classList.toggle("ov-hidden"); });
  $("ov-snapshot-close").addEventListener("click", () => $("ov-snapshot-popover").classList.add("ov-hidden"));
  $("ov-copy-snap-btn").addEventListener("click", async () => {
    const payload = { route: state.currentRoute, vpPreset: state.vpPreset, vpW: state.vpW, vpH: state.vpH, activeTab: state.activeTab, activeSourceFile: state.activeSourceFile, logFilter: state.logFilter, lang: state.locale };
    const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
    const url = `${location.origin}${location.pathname}#snap=${encoded}`;
    try { await navigator.clipboard.writeText(url); $("ov-snap-status").textContent = t("snap.copied"); }
    catch (_) { location.hash = `snap=${encoded}`; $("ov-snap-status").textContent = t("snap.hashUpdated"); }
  });
  $("ov-export-snap-btn").addEventListener("click", () => {
    const sanitizedTraces = {
      ...state.traces,
      requests: (state.traces.requests || []).map((r) => ({
        ...r,
        reqBody: r.reqBody ? "[REDACTED IN EXPORT]" : null,
        resBody: r.resBody ? "[REDACTED IN EXPORT]" : null,
      })),
    };
    const safeExport = {
      projectName: state.config.projectName,
      route: state.currentRoute,
      viewport: { preset: state.vpPreset, w: state.vpW, h: state.vpH },
      activeFile: state.activeSourceFile,
      envVariables: (state.envData.variables || []).map((v) => ({ key: v.key, maskedValue: v.maskedValue, configured: v.configured, observed: v.observed })),
      traces: sanitizedTraces,
      exportedAt: new Date().toISOString(),
    };
    const blob = new Blob([JSON.stringify(safeExport, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `open-view-snapshot-${state.config.projectName || "app"}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    $("ov-snap-status").textContent = t("snap.exported");
  });

  $("ov-target-btn").addEventListener("click", (e) => { e.stopPropagation(); $("ov-target-popover").classList.toggle("ov-hidden"); });
  $("ov-target-close").addEventListener("click", () => $("ov-target-popover").classList.add("ov-hidden"));
  $("ov-target-connect").addEventListener("click", async () => {
    try { await connectTargetProxy($("ov-target-input").value.trim()); } catch (err) { $("ov-target-status").textContent = t("target.error", { error: err.message }); }
  });
  $("quick-target-connect").addEventListener("click", async () => {
    const val = $("quick-target-input").value.trim();
    $("ov-target-input").value = val;
    try { await connectTargetProxy(val); } catch (err) { $("static-coverage-note").textContent = t("target.connectError", { error: err.message }); }
  });
  $("ov-target-disconnect").addEventListener("click", async () => { await connectTargetProxy(""); });
  $("ov-rescan-btn").addEventListener("click", async () => { await loadLiveData(true); });

  $("live-route-select").addEventListener("change", (e) => {
    const opt = e.target.selectedOptions[0];
    const r = opt?.value || "/";
    if (state.config.proxyRunning && state.config.proxyUrl && !r.includes("[")) {
      resetBridgeReadyTimer();
      $("live-proxy-frame").src = proxyFrameUrl(r);
      if (state.vpPreset === "dual") $("live-proxy-frame-2").src = proxyFrameUrl(r);
    }
    if (opt?.dataset.file) openSourceFile(opt.dataset.file, { lockedByUser: true, focusLine: null });
  });

  $("nav-refresh-btn").addEventListener("click", async () => {
    if (state.config.proxyRunning) {
      resetBridgeReadyTimer();
      $("live-proxy-frame").src = proxyFrameUrl(state.currentRoute && !state.currentRoute.includes("[") ? state.currentRoute : "/");
    } else {
      await loadLiveData(true);
    }
  });

  $("ov-oauth-go").addEventListener("click", () => {
    if (!state.oauthUrl) return;
    window.open(state.oauthUrl, "_blank", "noopener");
    state.authTabPendingUntil = Date.now() + 10 * 60_000;
    $("ov-oauth-prompt").classList.add("ov-hidden");
  });
  $("ov-oauth-close").addEventListener("click", () => $("ov-oauth-prompt").classList.add("ov-hidden"));

  $("open-auth-tab-btn")?.addEventListener("click", () => {
    if (!state.config.proxyRunning || !state.proxyOrigin) return;
    const route = state.currentRoute?.startsWith("/") && !state.currentRoute.includes("[") ? state.currentRoute : "/";
    window.open(state.proxyOrigin + route, "_blank", "noopener,noreferrer");
    state.authTabPendingUntil = Date.now() + 10 * 60_000;
  });

  $("toggle-hover-btn").addEventListener("click", () => {
    state.hoverEnabled = !state.hoverEnabled;
    $("hover-label").textContent = state.hoverEnabled ? t("inspect.on") : t("inspect.off");
    $("toggle-hover-btn").classList.toggle("is-on", state.hoverEnabled);
    $("hover-dot").className = state.hoverEnabled ? "ov-dot is-ok" : "ov-dot";
    sendBridgeControl("ov:set-inspect", { enabled: state.hoverEnabled });
    if (!state.hoverEnabled && !state.hoverPinned) $("hover-toast").classList.add("ov-hidden");
  });

  $("ov-settings-btn").addEventListener("click", (e) => { e.stopPropagation(); $("ov-settings-popover").classList.toggle("ov-hidden"); });
  $("ov-settings-close").addEventListener("click", () => $("ov-settings-popover").classList.add("ov-hidden"));
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#ov-settings-popover") && !e.target.closest("#ov-settings-btn")) $("ov-settings-popover").classList.add("ov-hidden");
    if (!e.target.closest("#ov-target-popover") && !e.target.closest("#ov-target-btn")) $("ov-target-popover").classList.add("ov-hidden");
    if (!e.target.closest("#ov-snapshot-popover") && !e.target.closest("#ov-snapshot-btn")) $("ov-snapshot-popover").classList.add("ov-hidden");
    if (!e.target.closest("#ov-chaos-popover") && !e.target.closest("#ov-chaos-btn")) $("ov-chaos-popover")?.classList.add("ov-hidden");
  });

  document.querySelectorAll(".hover-mode-btn").forEach((b) => b.addEventListener("click", () => { state.hoverMode = b.dataset.hoverMode; updateToastSettingsButtons(); }));
  document.querySelectorAll(".hover-pos-btn").forEach((b) => b.addEventListener("click", () => { state.hoverPosMode = b.dataset.hoverPos; updateToastSettingsButtons(); }));
  $("opt-log-hover").addEventListener("change", (e) => { state.logHoverEvents = Boolean(e.target.checked); });
  $("opt-collapse-polling").addEventListener("change", (e) => { state.collapsePolling = Boolean(e.target.checked); renderLogsTab(); });
  $("log-search-input").addEventListener("input", (e) => { state.logSearch = e.target.value; renderLogsTab(); });
  $("code-theme-select").addEventListener("change", (e) => { state.codeTheme = e.target.value; renderSourceCodeViewer(); renderBlueprintBoard(); });
  const ideSel = $("ide-editor-select");
  if (ideSel) {
    ideSel.value = state.ideEditor || "vscode";
    ideSel.addEventListener("change", (e) => {
      state.ideEditor = e.target.value === "cursor" ? "cursor" : "vscode";
      savePref("ov_ide_editor_v1", state.ideEditor);
    });
  }
  $("copy-ai-context-btn")?.addEventListener("click", () => { copyAiContextToClipboard(); });
  $("open-ide-btn")?.addEventListener("click", () => {
    const file = state.activeSourceFile;
    const line = state.lineFocus?.file === file ? (state.lineFocus.exec?.[0] || state.lineFocus.hover || 1) : 1;
    openSourceInIde(file, line, state.ideEditor || "vscode");
  });

  $("source-find-input").addEventListener("input", (e) => { state.findQuery = e.target.value; state.findIndex = 0; renderSourceCodeViewer(); });
  $("source-find-input").addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    const doc = await ensureSourceLoaded(state.activeSourceFile);
    const q = state.findQuery.trim().toLowerCase();
    if (!doc || !q) return;
    const hits = doc.entries.filter((en) => String(en.text || "").toLowerCase().includes(q));
    if (!hits.length) return;
    const pick = hits[state.findIndex % hits.length];
    state.findIndex++;
    renderSourceCodeViewer(pick.n);
  });

  $("toggle-impact-dock-btn").addEventListener("click", () => { state.impactDockOpen = !state.impactDockOpen; $("toggle-impact-dock-btn").textContent = state.impactDockOpen ? t("source.chipsOn") : t("source.chipsOff"); renderMiniChipStrip(); });
  $("toggle-autoscroll-btn").addEventListener("click", () => { state.autoScrollSource = !state.autoScrollSource; $("toggle-autoscroll-btn").textContent = state.autoScrollSource ? t("source.autoScrollOn") : t("source.autoScrollOff"); });
  $("open-full-flowmap-btn").addEventListener("click", () => setTab("flowmap"));
  $("diag-jump-db-btn").addEventListener("click", () => setTab("db"));
  $("clear-result-pin-btn").addEventListener("click", clearResultPin);
  $("unlock-file-btn")?.addEventListener("click", () => {
    state.userLockedFile = false;
    renderSourceAccessBanner();
  });
  $("toggle-guide-btn").addEventListener("click", () => $("ov-onboarding-card").classList.toggle("ov-hidden"));
  $("dismiss-onboarding-btn").addEventListener("click", dismissOnboarding);
  $("toast-close-pin").addEventListener("click", unpinHoverToast);

  $("hover-toast-head").addEventListener("mousedown", (e) => {
    if (!state.hoverPinned || e.target.closest("button")) return;
    setIframePointerLock(true);
    const toast = $("hover-toast"), r = toast.getBoundingClientRect();
    const ox = e.clientX - r.left, oy = e.clientY - r.top;
    const onMove = (ev) => { toast.style.left = `${Math.max(12, Math.min(ev.clientX - ox, window.innerWidth - r.width - 12))}px`; toast.style.top = `${Math.max(12, Math.min(ev.clientY - oy, window.innerHeight - 120))}px`; };
    const onUp = () => { setIframePointerLock(false); window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  $("runtime-issue-banner")?.addEventListener("click", () => {
    state.logFilter = "issue";
    setTab("logs");
    renderLogsTab();
  });

  $("reset-btn").addEventListener("click", async () => {
    unpinHoverToast(); clearResultPin();
    try {
      await apiJson("/api/traces/reset", { method: "POST" });
    } catch (err) {
      updatePipeline("ui", t("pipeline.resetFail", { error: err.message }));
      return;
    }
    state.execPath = [];
    state.execPinnedAt = null;
    state.execStatusMsg = "";
    state.lastHoverMeta = null;
    state.pinnedMeta = null;
    state.userLockedFile = false;
    state.bpActiveNodeIds = new Set();
    state.bpSelectedNodeId = null;
    state.expandedNetIds.clear();
    state.expandedWaterfallIds.clear();
    state.waterfallCache.clear();
    state.replayOpenId = null;
    state.replayStatusMap.clear();
    state.resolvedStacks.clear();
    state.traces = { events: [], requests: [], transactions: [], raceAlerts: [], remoteDbOps: [], runtimeIssues: [], provenanceAlerts: [], queryDiagnostics: [], streamFrames: [], mobileLogs: [], observedEnvKeys: [] };
    updatePipeline("ui", t("pipeline.resetOk"));
    renderSourceAccessBanner();
    renderLogsTab();
    renderDbTab();
    renderBlueprintBoard();
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      clearBpForcedTimer();
      if (state.hoverPinned) unpinHoverToast();
      else if (state.bpHoveredDomId) setBpHoveredDom(null);
      else if (state.bpSelectedNodeId) { state.bpSelectedNodeId = null; syncPageHighlight(null); renderBlueprintBoard(); }
      else if (state.resultPinned) clearResultPin();
    }
  });
}

async function boot() {
  restoreSnapshotFromHash();
  applyUiTheme();
  applyUiLocale(state.locale, { rerender: false });
  applyStudioDims();
  initAllResizers();
  initViewportControls();
  initBlueprintControls();
  bindChromeAndShortcuts();
  initChaosAndSessionControls();
  initMobileControls();
  initPageFlowControls();
  initLiveControls();
  initGitControls();
  updateToastSettingsButtons();
  applyViewportLayout();
  setTab(state.activeTab);
  updatePipeline("ui", t("pipeline.init"));

  const hash = String(location.hash || "");
  const m = /token=([A-Za-z0-9_-]+)/.exec(hash);
  if (m) {
    try {
      await apiJson("/api/session", { method: "POST", headers: { Authorization: `Bearer ${m[1]}` } });
      history.replaceState(null, "", location.pathname + location.search);
    } catch (err) {
      updatePipeline("ui", t("pipeline.authFail", { error: err.message }));
    }
  }

  try {
    subscribeStream();
    await loadLiveData(false);
    updatePipeline("ui", state.config.proxyRunning ? t("pipeline.proxyReady") : t("pipeline.staticReady"));
  } catch (err) {
    $("static-coverage-note").textContent = t("pipeline.authNote", { error: err.message });
    updateModeChrome();
    updatePipeline("ui", t("pipeline.authNeeded"));
  }
}

Object.assign(hooks, {
  openSourceFile,
  renderSourceFileTabs,
  renderSourceAccessBanner,
  renderSourceCodeViewer,
  renderBlueprintBoard,
  clearBpForcedTimer,
  setBpHoveredDom,
  updateBpDomHover,
  syncPageHighlight,
  updatePipeline,
  stepRuntime,
  stopBpReplay,
  clearResultPin,
  showHoverToast,
  unpinHoverToast,
  setExecPath,
  renderRuntimeIssueBanner,
  renderLogsTab,
  renderEnvTab,
  renderDbTab,
  renderUnusedTab,
  renderProjectTab,
  renderDesignTab,
  sendBridgeControl,
  postToProxyFrames,
  requestDesignCapture,
  loadActiveProxyFrames,
  reloadProxyFrames,
  setTab,
  dismissOnboarding,
  updateModeChrome,
  renderStaticLauncher,
  renderChaosBannerAndList,
  refreshSessionsList,
  refreshMobileStatus,
  renderMobileViewer,
  onMobileStreamMessage,
  refreshPageFlow,
  renderPageFlowTab,
  onFlowStreamMessage,
  renderLiveDock,
  onLiveBatch,
  applyBlueprintLiveHeat,
  applySourceLiveHeat,
  syncRoute,
  applyUiLocale,
  loadLiveData,
  refreshGitWorkspace,
  renderGitHeaderBadge,
  renderGitPopover,
  onGitSwitched,
});

initBridgeMessageListener();
boot();
