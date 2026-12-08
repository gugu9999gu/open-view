import {
  state, $, hooks, VP_PRESETS, TAG_ALIASES, savePref, apiJson,
  proxyFrameUrl, isAllowedProxyOrigin, normalizePathPattern, matchRouteNode,
} from './state.mjs';
import { t } from './i18n.mjs';

export function loadActiveProxyFrames({ includeHiddenSecondary = false } = {}) {
  if (!state.config.proxyRunning || !state.proxyOrigin) return;
  const route = state.currentRoute && !String(state.currentRoute).includes("[") ? state.currentRoute : "/";
  const r2 = state.secondaryRoute && !String(state.secondaryRoute).includes("[") ? state.secondaryRoute : route;
  resetBridgeReadyTimer();
  const f1 = $("live-proxy-frame");
  if (f1) f1.src = proxyFrameUrl(route);
  const f2 = $("live-proxy-frame-2");
  if (f2 && (state.vpPreset === "dual" || (includeHiddenSecondary && f2.src && f2.src !== "about:blank"))) f2.src = proxyFrameUrl(r2);
}

export function reloadProxyFrames(reason) {
  const now = Date.now();
  if (!state.config.proxyRunning || !state.proxyOrigin || now - state.lastAuthReloadAt < 1500) return;
  state.lastAuthReloadAt = now;
  loadActiveProxyFrames();
  hooks.updatePipeline?.(undefined, t("oauth.synced"));
}

export function maybeReloadAfterAuthTab(reason) {
  if (Date.now() < state.authTabPendingUntil) reloadProxyFrames(reason);
}
const OAUTH_NAMES = [[/google/, "Google"], [/kakao/, "Kakao"], [/naver/, "Naver"], [/apple/, "Apple"], [/github/, "GitHub"], [/microsoft|live\.com/, "Microsoft"], [/facebook/, "Facebook"]];
// The preview's OAuth page was stopped before the provider refused the frame; the login continues in a new tab.
export function showOAuthPrompt(raw) {
  let u = null;
  try { u = new URL(String(raw || "")); } catch {}
  if (!u || !/^https?:$/.test(u.protocol)) return;
  const hint = `${u.hostname} ${u.searchParams.get("provider") || ""}`.toLowerCase();
  const matchedName = (OAUTH_NAMES.find(([re]) => re.test(hint)) || [null, null])[1];
  const name = matchedName
    ? (state.locale === "ko" ? ({ Kakao: "카카오", Naver: "네이버" }[matchedName] || matchedName) : matchedName)
    : t("oauth.external");
  state.oauthUrl = u.href;
  $("ov-oauth-text").textContent = t("oauth.blocked", { name });
  $("ov-oauth-prompt").classList.remove("ov-hidden");
}

export function setIframePointerLock(locked) {
  ["live-proxy-frame", "live-proxy-frame-2"].forEach((id) => {
    const f = $(id);
    if (f) f.style.pointerEvents = locked ? "none" : "auto";
  });
}

export function applyViewportLayout() {
  const stage = $("vp-stage");
  const wrap = $("vp-scale-wrap");
  const box = $("vp-box");
  const dualWrap = $("vp-dual-wrap");
  const dualBox = $("vp-dual-box");
  const isFill = state.vpPreset === "fill";
  const isDual = state.vpPreset === "dual";

  stage.classList.toggle("is-fill", isFill);
  stage.classList.toggle("is-dual", isDual);
  dualWrap.classList.toggle("ov-hidden", !isDual);

  document.querySelectorAll(".vp-preset-btn").forEach((b) => {
    const active = b.dataset.vpPreset === state.vpPreset;
    b.style.borderColor = active ? "var(--accent)" : "";
    b.style.color = active ? "var(--accent)" : "";
  });

  $("vp-fit-btn").style.borderColor = state.vpScaleMode === "fit" ? "var(--accent)" : "";
  $("vp-100-btn").style.borderColor = state.vpScaleMode === "100" ? "var(--accent)" : "";
  $("vp-width-input").value = String(state.vpW);
  $("vp-height-input").value = String(state.vpH);

  if (isFill) {
    state.vpScale = 1;
    wrap.style.width = "";
    wrap.style.height = "";
    box.style.width = "";
    box.style.height = "";
    box.style.transform = "";
    $("vp-readout").textContent = t("vp.fillReadout");
  } else if (isDual) {
    const availH = Math.max(240, stage.clientHeight - 30);
    const mW = 390, mH = 844, pW = 1280, pH = 800;
    const availEachW = Math.max(220, (stage.clientWidth - 48) / 2);
    const zM = state.vpScaleMode === "100" ? 1 : Math.max(0.18, Math.min(1, availEachW / mW, availH / mH));
    const zP = state.vpScaleMode === "100" ? 1 : Math.max(0.18, Math.min(1, availEachW / pW, availH / pH));
    state.vpScale = zM;
    box.style.width = `${mW}px`; box.style.height = `${mH}px`; box.style.transform = `scale(${zM})`;
    wrap.style.width = `${Math.round(mW * zM)}px`; wrap.style.height = `${Math.round(mH * zM)}px`;
    dualBox.style.width = `${pW}px`; dualBox.style.height = `${pH}px`; dualBox.style.transform = `scale(${zP})`;
    dualWrap.style.width = `${Math.round(pW * zP)}px`; dualWrap.style.height = `${Math.round(pH * zP)}px`;
    $("vp-readout").textContent = `390×844 (${Math.round(zM * 100)}%) + 1280×800 (${Math.round(zP * 100)}%)`;

    const f2 = $("live-proxy-frame-2");
    if (state.config.proxyRunning && state.config.proxyUrl && (!f2.src || f2.src === "about:blank")) {
      f2.src = proxyFrameUrl(state.currentRoute);
    }
  } else {
    const availW = Math.max(200, stage.clientWidth - 28);
    const availH = Math.max(240, stage.clientHeight - 28);
    const scale = state.vpScaleMode === "100" ? 1 : Math.max(0.18, Math.min(1, availW / state.vpW, availH / state.vpH));
    state.vpScale = Math.round(scale * 1000) / 1000;
    box.style.width = `${state.vpW}px`;
    box.style.height = `${state.vpH}px`;
    box.style.transform = `scale(${state.vpScale})`;
    wrap.style.width = `${Math.round(state.vpW * state.vpScale)}px`;
    wrap.style.height = `${Math.round(state.vpH * state.vpScale)}px`;
    $("vp-readout").textContent = `${state.vpW}×${state.vpH} · ${Math.round(state.vpScale * 100)}%`;
  }

  savePref("ov_vp_v2", { preset: state.vpPreset, w: state.vpW, h: state.vpH, scaleMode: state.vpScaleMode });
}

export function syncRoute(pathname, { allowAutoFile = true, sourceFrameWindow = null } = {}) {
  const clean = normalizePathPattern(pathname || "/");
  const f1 = $("live-proxy-frame");
  const f2 = $("live-proxy-frame-2");
  if (sourceFrameWindow && sourceFrameWindow === f2?.contentWindow) {
    state.secondaryRoute = clean;
    return;
  }
  state.currentRoute = clean;
  if (state.config.proxyRunning && state.config.proxyUrl) {
    $("proxy-url").textContent = proxyFrameUrl(clean);
    if (state.vpPreset === "dual" && f2 && !clean.includes("[") && state.secondaryRoute !== clean) {
      state.secondaryRoute = clean;
      f2.src = proxyFrameUrl(clean);
    }
  }

  const sel = $("live-route-select");
  const matched = matchRouteNode(clean);
  if (sel && sel.options.length && matched) {
    for (const opt of sel.options) {
      if (normalizePathPattern(opt.value) === normalizePathPattern(matched.label)) {
        sel.value = opt.value;
        break;
      }
    }
  }

  if (allowAutoFile && matched?.path && !state.userLockedFile && !state.resultPinned) {
    state.bpScope = matched.path;
    hooks.openSourceFile?.(matched.path, { lockedByUser: false, focusLine: null });
    if (state.activeTab === "flowmap") hooks.renderBlueprintBoard?.();
  }
}

export function normalizeHref(h) {
  if (!h) return "";
  try { if (/^https?:\/\//.test(h)) return new URL(h).pathname.replace(/\/+$/, "") || "/"; } catch (_) {}
  return String(h).split("?")[0].replace(/\/+$/, "") || "/";
}

export function tagAliasesMatch(jsxTag, domTag) {
  const jt = String(jsxTag || "").toLowerCase();
  const dt = String(domTag || "").toLowerCase();
  if (jt === dt) return true;
  return (TAG_ALIASES[dt] || [dt]).includes(jt);
}

export function resolveLiveElementToAst(payload) {
  const g = state.graph;
  const routeNode = matchRouteNode(payload.route || state.currentRoute);
  const exportFiles = new Set();
  if (payload.reactComponent && g?.fileMeta) {
    for (const [fk, fm] of Object.entries(g.fileMeta)) {
      if (Array.isArray(fm.exports) && fm.exports.includes(payload.reactComponent)) exportFiles.add(fk);
    }
  }

  let matchedFile = null, matchedLine = null, matchedHandlers = payload.handlers || [], estimated = false;

  if (payload.ovSrc && /^([^:]+):(\d+)$/.test(payload.ovSrc)) {
    const [, ovFile, ovLn] = /^([^:]+):(\d+)$/.exec(payload.ovSrc);
    matchedFile = ovFile;
    matchedLine = Number(ovLn);
  } else if (payload.debugSource?.fileName && g?.fileMeta) {
    const normDebug = String(payload.debugSource.fileName).replace(/\\/g, "/");
    for (const fpath of Object.keys(g.fileMeta)) {
      if (normDebug.endsWith("/" + fpath) || normDebug.endsWith(fpath)) {
        matchedFile = fpath; matchedLine = payload.debugSource.lineNumber || 1; break;
      }
    }
  }

  if (!matchedFile && g?.uiElements) {
    let best = null, bestScore = 0;
    const pText = String(payload.text || "").trim(), pHref = normalizeHref(payload.href);
    for (const [fk, list] of Object.entries(g.uiElements)) {
      const routeBonus = routeNode && routeNode.path === fk ? 25 : 0;
      const compBonus = exportFiles.has(fk) ? 25 : 0;
      for (const item of list) {
        let score = 0;
        if (payload.id && item.id && item.id === payload.id) score += 100;
        if (payload.name && item.name && item.name === payload.name) score += 80;
        if (pHref && item.href && normalizeHref(item.href) === pHref) score += 70;
        if (payload.dataUiFeature && item.dataUiFeature && item.dataUiFeature === payload.dataUiFeature) score += 75;
        if (payload.ariaLabel && item.ariaLabel && item.ariaLabel === payload.ariaLabel) score += 50;
        if (payload.placeholder && item.placeholder && item.placeholder === payload.placeholder) score += 50;
        const iText = String(item.text || "").trim();
        if (pText && iText) {
          if (iText === pText) score += 60;
          else if (pText.length >= 2 && iText.length >= 2 && (iText.includes(pText.slice(0, 18)) || pText.includes(iText.slice(0, 18)))) score += 30;
        }
        if (tagAliasesMatch(item.tag, payload.tag)) score += 15;
        if (score > 0) score += routeBonus + compBonus;
        if (score > bestScore) { bestScore = score; best = { fk, item }; }
      }
    }
    if (best && bestScore >= 25) {
      matchedFile = best.fk; matchedLine = best.item.line;
      if (best.item.handlers?.length) matchedHandlers = best.item.handlers;
    }
  }

  if (!matchedFile) {
    matchedFile = routeNode?.path || [...exportFiles][0] || state.activeSourceFile || "";
    matchedLine = 1;
    if (matchedFile && g?.nodes && payload.reactComponent) {
      const fnNode = g.nodes.find((n) => n.kind === "function" && n.path === matchedFile && n.label === payload.reactComponent);
      if (fnNode?.line) matchedLine = fnNode.line;
    }
    estimated = Boolean(matchedFile);
  }

  const topHandler = matchedHandlers[0] ? `${matchedHandlers[0].event} → ${matchedHandlers[0].targetName}` : payload.reactComponent || `<${payload.tag}>`;
  return {
    role: payload.role || "container", tag: `<${payload.tag}>`, handler: topHandler, handlers: matchedHandlers || [],
    fileKey: matchedFile || "", line: matchedLine || 1, estimated,
    props: payload.props || null, hooks: payload.hooks || null, rerendersPerSec: payload.rerendersPerSec ?? null,
    summary: payload.text || t("toast.elementSummary", { tag: `${payload.tag}${payload.id ? "#" + payload.id : ""}` }),
    hint: payload.isSecretInput ? t("toast.secretInputHint") : "",
    orderedSteps: [
      { title: `DOM <${payload.tag}> (${payload.role})${estimated ? t("exec.estimated") : ""}`, fileKey: matchedFile || "", line: matchedLine || 1 },
      ...(matchedHandlers || []).map((h) => ({ title: `${h.event} → ${h.targetName}`, fileKey: matchedFile || "", line: h.line || matchedLine || 1 })),
    ],
  };
}

export function sendBridgeControl(type, extra = {}) {
  ["live-proxy-frame", "live-proxy-frame-2"].forEach((id) => {
    const f = $(id);
    const win = f?.contentWindow;
    if (!win || !state.config.proxyUrl) return;
    const targetOrigin = state.frameOrigins.get(win) || state.proxyOrigin;
    if (!targetOrigin || targetOrigin === "*") return;
    win.postMessage({ type, nonce: state.config.bridgeNonce, ...extra }, targetOrigin);
  });
}

export function postToProxyFrames(type, extra = {}) { return sendBridgeControl(type, extra); }

// The preview captures the rendered look of the project's own components by these names.
export function requestDesignCapture() {
  const names = state.designData?.componentNames;
  if (Array.isArray(names) && names.length) postToProxyFrames("ds:capture", { names });
}

const BRIDGE_WARN_MS = 3500;
// Cold dev-server compiles can take 30s+; reloading earlier would cancel the build in flight.
const BRIDGE_LOAD_SAFETY_MS = 30000;

function onBridgeTimeout() {
  if (state.bridgeReadyReceived || !state.config.proxyRunning) return;
  let rawOrigin = "";
  try { rawOrigin = new URL(state.config.proxyUrl).origin; } catch {}
  if (!state.proxyFallbackTried && rawOrigin && state.proxyOrigin !== rawOrigin) {
    state.proxyFallbackTried = true;
    state.proxyOrigin = rawOrigin;
    state.proxyOriginWarn = true;
    hooks.updateModeChrome?.();
    loadActiveProxyFrames();
    return;
  }
  const warn = $("ov-bridge-warn");
  warn.classList.remove("ov-hidden");
  if (state.proxyOriginWarn) warn.title = t("header.bridgeWarnFallback");
}

function armBridgeWarn(ms) {
  clearTimeout(state.bridgeWarnTimer);
  state.bridgeWarnTimer = setTimeout(onBridgeTimeout, ms);
}

// Called right before the main preview frame navigates: the short bridge timer only starts once that
// document has finished loading; until then just a long hang-safety timer runs.
export function resetBridgeReadyTimer() {
  clearTimeout(state.bridgeWarnTimer);
  state.bridgeReadyReceived = false;
  $("ov-bridge-warn").classList.add("ov-hidden");
  if (!state.config.proxyRunning) return;
  const f1 = $("live-proxy-frame");
  state.frameLoadedForNav = !f1;
  if (f1) {
    // Property assignment (not addEventListener) so repeated navigations replace, never stack, the handler.
    f1.onload = () => {
      f1.onload = null;
      state.frameLoadedForNav = true;
      if (!state.bridgeReadyReceived && state.config.proxyRunning) armBridgeWarn(BRIDGE_WARN_MS);
    };
  }
  armBridgeWarn(f1 ? BRIDGE_LOAD_SAFETY_MS : BRIDGE_WARN_MS);
}

export function sanitizeBridgePayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const clampS = (v, n = 200) => (typeof v === "string" ? v.slice(0, n) : null);
  const out = { ...raw };
  if (out.id !== undefined) {
    out.elementId = clampS(String(out.id), 120);
    delete out.id;
  }
  if (out.tag !== undefined) out.tag = clampS(String(out.tag || "div"), 40) || "div";
  if (out.role !== undefined) out.role = clampS(String(out.role || "container"), 30) || "container";
  if (out.from !== undefined) out.from = clampS(String(out.from || ""), 200);
  if (out.cause !== undefined) out.cause = clampS(String(out.cause || ""), 32);
  if (out.route !== undefined) out.route = clampS(String(out.route || "/"), 240);
  if (out.ovSrc !== undefined && out.ovSrc !== null) out.ovSrc = clampS(String(out.ovSrc), 240);
  if (out.className !== undefined) out.className = typeof out.className === "string" ? out.className.slice(0, 240) : "";
  if (out.rect && typeof out.rect === "object") {
    const r = out.rect;
    out.rect = {
      left: Number.isFinite(Number(r.left)) ? Number(r.left) : 0,
      top: Number.isFinite(Number(r.top)) ? Number(r.top) : 0,
      width: Number.isFinite(Number(r.width)) ? Math.max(0, Number(r.width)) : 0,
      height: Number.isFinite(Number(r.height)) ? Math.max(0, Number(r.height)) : 0,
    };
  } else {
    delete out.rect;
  }
  if (out.debugSource && typeof out.debugSource === "object") {
    out.debugSource = {
      fileName: clampS(String(out.debugSource.fileName || ""), 260) || "",
      lineNumber: Number.isInteger(out.debugSource.lineNumber) && out.debugSource.lineNumber > 0 ? out.debugSource.lineNumber : 1,
    };
  }
  if (Array.isArray(out.handlers)) {
    out.handlers = out.handlers.slice(0, 12).map((h) => ({
      event: clampS(String(h?.event || "handler"), 40) || "handler",
      targetName: clampS(String(h?.targetName || ""), 80) || "",
      targetNodeId: typeof h?.targetNodeId === "string" ? h.targetNodeId.slice(0, 80) : null,
      line: Number.isInteger(h?.line) && h.line > 0 ? h.line : 1,
    }));
  }
  return out;
}

export function initBridgeMessageListener() {
  window.addEventListener("focus", () => maybeReloadAfterAuthTab("focus"));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") maybeReloadAfterAuthTab("visibility");
  });
window.addEventListener("message", async (e) => {
  if (!state.config.proxyUrl || !isAllowedProxyOrigin(e.origin)) return;
  if (!e.data || e.data.channel !== "open-view" || e.data.nonce !== state.config.bridgeNonce) return;
  const f1Win = $("live-proxy-frame")?.contentWindow;
  const f2Win = $("live-proxy-frame-2")?.contentWindow;
  if (e.source !== f1Win && e.source !== f2Win) return;
  state.frameOrigins.set(e.source, e.origin);
  const isSecondaryFrame = Boolean(f2Win && e.source === f2Win);

  const type = String(e.data.type || "");
  if (type === "auth-changed") {
    const fromExternal = Boolean(e.data.payload && e.data.payload.fromExternal === true);
    if (fromExternal || Date.now() < state.authTabPendingUntil) reloadProxyFrames("broadcast");
    return;
  }
  if (type === "oauth-blocked") {
    showOAuthPrompt(e.data.payload && e.data.payload.url);
    return;
  }
  if (type === "design-snapshot") {
    if (!isSecondaryFrame && e.data.payload && typeof e.data.payload === "object") {
      apiJson("/api/design-snapshots", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(e.data.payload) })
        .then(() => apiJson("/api/design-sources"))
        .then((ds) => { state.designData = ds; if (state.activeTab === "design") hooks.renderDesignTab?.(); else $("badge-design").textContent = String((ds.items || []).length); })
        .catch(() => {});
    }
    return;
  }
  if (type === "page-snapshot") {
    if (!isSecondaryFrame && e.data.payload && typeof e.data.payload === "object") {
      apiJson("/api/page-snapshots", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(e.data.payload) })
        .then(() => hooks.refreshPageFlow?.({ refresh: false }))
        .catch(() => {});
    }
    return;
  }
  if (type === "rt-batch") {
    if (!isSecondaryFrame && e.data.payload && typeof e.data.payload === "object") {
      hooks.onLiveBatch?.(e.data.payload);
    }
    return;
  }
  const payload = sanitizeBridgePayload(e.data.payload);
  if (type === "bridge-ready") {
    state.bridgeReadyReceived = true;
    clearTimeout(state.bridgeWarnTimer);
    $("ov-bridge-warn").classList.add("ov-hidden");
    syncRoute(payload.route || "/", { sourceFrameWindow: e.source });
    requestDesignCapture();
    if (state.liveActive) sendBridgeControl("ov:rt-start", { windowMs: 200 });
    return;
  }
  if (type === "key") {
    if (payload.key === "Escape") {
      hooks.clearBpForcedTimer?.();
      if (state.hoverPinned) hooks.unpinHoverToast?.();
      else if (state.bpHoveredDomId) hooks.setBpHoveredDom?.(null);
      else if (state.bpSelectedNodeId) { state.bpSelectedNodeId = null; hooks.syncPageHighlight?.(null); hooks.renderBlueprintBoard?.(); }
      else if (state.resultPinned) hooks.clearResultPin?.();
    }
    return;
  }
  if (type === "hover-clear" && !state.hoverPinned) hooks.setBpHoveredDom?.(null);
  if (type === "hover-leave") { if (!state.hoverPinned) { $("hover-toast").classList.add("ov-hidden"); hooks.setBpHoveredDom?.(null); } return; }
  if (type === "sync-highlight-result") {
    hooks.updatePipeline?.(undefined, payload.matched
      ? t("bp.syncMatched", { label: state.bpSyncLabel, count: payload.matched, est: payload.estimated ? t("bp.syncEstimated") : "" })
      : t("bp.syncPageNone", { label: state.bpSyncLabel }));
    return;
  }
  if (type === "console" || type === "runtime-issue" || type === "msw-mock-intercepted" || type === "client-silent-fallback" || type === "ws-frame" || type === "rerender-warning") {
    if (!isSecondaryFrame) {
      apiJson("/api/events", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...payload, kind: type }) }).catch(() => {});
    }
    return;
  }

  hooks.dismissOnboarding?.();
  const activeFrame = isSecondaryFrame ? $("live-proxy-frame-2") : $("live-proxy-frame");
  const frameRect = activeFrame.getBoundingClientRect();
  const actualScale = activeFrame.clientWidth ? frameRect.width / activeFrame.clientWidth : state.vpScale;
  const anchorRect = payload.rect
    ? {
        left: frameRect.left + payload.rect.left * actualScale,
        top: frameRect.top + payload.rect.top * actualScale,
        right: frameRect.left + (payload.rect.left + payload.rect.width) * actualScale,
        bottom: frameRect.top + (payload.rect.top + payload.rect.height) * actualScale,
        width: payload.rect.width * actualScale,
        height: payload.rect.height * actualScale,
      }
    : frameRect;

  if (type === "hover" || type === "pin-hover") {
    if (!state.hoverEnabled && type === "hover") return;
    const meta = resolveLiveElementToAst(payload);
    state.lastHoverMeta = meta;
    if (type === "pin-hover") state.hoverPinned = true;
    hooks.showHoverToast?.(meta, anchorRect);
    hooks.setExecPath?.(meta);
    hooks.updateBpDomHover?.(payload, meta, type === "pin-hover");
    if (!state.resultPinned) hooks.updatePipeline?.("ui", t("pipeline.hover", { handler: meta.handler, route: payload.route || state.currentRoute }));
    if (meta.fileKey && !state.resultPinned && !state.userLockedFile) await hooks.openSourceFile?.(meta.fileKey, { lockedByUser: false, focusLine: meta.line });
    else hooks.renderSourceAccessBanner?.();

    if (!isSecondaryFrame && (type === "pin-hover" || state.logHoverEvents)) {
      apiJson("/api/events", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, sourceFile: meta.fileKey || null, line: meta.line || null, handler: meta.handler, kind: "hover" }),
      }).catch(() => {});
    }
    if (!isSecondaryFrame && type === "pin-hover") {
      apiJson("/api/focus", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pinned: { ...meta, file: meta.fileKey, route: payload.route || state.currentRoute },
          execPath: state.execPath || [],
          route: payload.route || state.currentRoute,
        }),
      }).catch(() => {});
    }
    return;
  }

  if (type === "route") syncRoute(payload.route || "/", { sourceFrameWindow: e.source });

  if (type === "interaction" || type === "network" || type === "route") {
    const meta = type === "network"
      ? { role: "interactive", tag: "fetch", handler: `${payload.method} ${payload.url}`, fileKey: state.activeSourceFile, line: 1, estimated: false, summary: `${payload.status} · ${payload.durationMs}ms` }
      : type === "route" ? { ...resolveLiveElementToAst(payload), handler: payload.route || "/" }
      : resolveLiveElementToAst(payload);

    if (type === "interaction" && ["click", "change", "submit", "input"].includes(payload.eventType)) {
      state.resultPinned = true;
      state.pinnedMeta = meta;
      state.lastHoverMeta = meta;
      if (meta.fileKey && !state.userLockedFile) await hooks.openSourceFile?.(meta.fileKey, { lockedByUser: false, focusLine: meta.line, isExec: true });
      else hooks.renderSourceAccessBanner?.();
      hooks.setExecPath?.(meta, { pin: true });
      hooks.updatePipeline?.(payload.eventType === "change" || payload.eventType === "input" ? "state" : "handler", `${payload.eventType}: ${meta.handler}`);
      if (!isSecondaryFrame) {
        apiJson("/api/focus", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pinned: { ...meta, file: meta.fileKey, route: payload.route || state.currentRoute },
            execPath: state.execPath || [],
            route: payload.route || state.currentRoute,
          }),
        }).catch(() => {});
      }
    } else if (type === "interaction" && payload.eventType === "focus") {
      hooks.setExecPath?.(meta);
      hooks.updatePipeline?.("ui", t("pipeline.focus", { handler: meta.handler }));
    }
    if (!isSecondaryFrame) {
      apiJson("/api/events", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, sourceFile: meta.fileKey || null, line: meta.line || null, handler: meta.handler || null, kind: payload.eventType || type }),
      }).catch(() => {});
    }
  }
});
}

export function initViewportControls() {
  document.querySelectorAll(".vp-preset-btn").forEach((b) => {
    b.addEventListener("click", () => {
      const pKey = b.dataset.vpPreset;
      state.vpPreset = pKey;
      if (pKey !== "fill" && pKey !== "dual" && VP_PRESETS[pKey]) {
        state.vpW = VP_PRESETS[pKey].w; state.vpH = VP_PRESETS[pKey].h;
      }
      applyViewportLayout();
    });
  });

  const applyNumericInputs = () => {
    state.vpPreset = "custom";
    state.vpW = Math.max(320, Math.min(3840, Number($("vp-width-input").value) || 390));
    state.vpH = Math.max(320, Math.min(3840, Number($("vp-height-input").value) || 844));
    applyViewportLayout();
  };
  $("vp-width-input").addEventListener("change", applyNumericInputs);
  $("vp-height-input").addEventListener("change", applyNumericInputs);

  $("vp-rotate-btn").addEventListener("click", () => {
    if (state.vpPreset === "fill" || state.vpPreset === "dual") state.vpPreset = "mobile";
    const tmp = state.vpW; state.vpW = state.vpH; state.vpH = tmp;
    applyViewportLayout();
  });
  $("vp-fit-btn").addEventListener("click", () => { state.vpScaleMode = "fit"; applyViewportLayout(); });
  $("vp-100-btn").addEventListener("click", () => { state.vpScaleMode = "100"; applyViewportLayout(); });

  function bindHandle(el, mode) {
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.setPointerCapture(e.pointerId);
      setIframePointerLock(true);
      const boxRect = $("vp-box").getBoundingClientRect();
      const wasFill = state.vpPreset === "fill";
      const startX = e.clientX, startY = e.clientY;
      const baseW = wasFill ? Math.max(320, Math.round(boxRect.width)) : state.vpW;
      const baseH = wasFill ? Math.max(320, Math.round(boxRect.height)) : state.vpH;
      const initialScale = wasFill ? 1 : (state.vpScale || 1);
      let hasMoved = false;
      let rafId = null;

      const onMove = (ev) => {
        if (!hasMoved && Math.abs(ev.clientX - startX) <= 2 && Math.abs(ev.clientY - startY) <= 2) return;
        if (!hasMoved) {
          hasMoved = true;
          state.vpPreset = "custom";
          state.vpW = baseW;
          state.vpH = baseH;
        }
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (mode === "e" || mode === "se") state.vpW = Math.max(320, Math.min(3840, Math.round(baseW + (ev.clientX - startX) / initialScale)));
          if (mode === "s" || mode === "se") state.vpH = Math.max(320, Math.min(3840, Math.round(baseH + (ev.clientY - startY) / initialScale)));
          applyViewportLayout();
        });
      };
      const onUp = () => {
        setIframePointerLock(false);
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onUp);
      };
      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onUp);
    });
  }
  bindHandle($("vp-handle-e"), "e");
  bindHandle($("vp-handle-s"), "s");
  bindHandle($("vp-handle-se"), "se");

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => applyViewportLayout());
    ro.observe($("vp-stage"));
  }
}
