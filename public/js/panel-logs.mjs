import { state, $, hooks, escapeHtml, normalizeSafeInt, apiJson } from './state.mjs';
import { renderWaterfallHtml } from './waterfall.mjs';
import { t } from './i18n.mjs';

export function renderRuntimeIssueBanner() {
  const btn = $("runtime-issue-banner");
  if (!btn) return;
  const issues = state.traces.runtimeIssues || [];
  if (!issues.length) {
    btn.classList.add("ov-hidden");
    return;
  }
  const total = issues.reduce((acc, it) => acc + Math.max(1, Number(it.count) || 1), 0);
  const latest = issues.reduce((best, cur) => (!best || String(cur.ts || "") >= String(best.ts || "") ? cur : best), null);
  const srcLabel = latest?.source === "nextjs-overlay" ? "Next.js" : latest?.source === "vite-overlay" ? "Vite" : "Runtime";
  btn.textContent = `${srcLabel} ${total} Issue${total > 1 ? "s" : ""}`;
  btn.title = latest?.title ? t("logs.issueBannerHint", { title: latest.title }) : t("header.issueBannerTitle");
  btn.classList.remove("ov-hidden");
}

export function renderLogsTab() {
  renderRuntimeIssueBanner();
  document.querySelectorAll(".filter-btn").forEach((btn) => {
    const active = btn.dataset.filter === state.logFilter;
    btn.style.borderColor = active ? "var(--accent)" : "";
    btn.style.color = active ? "var(--accent)" : "";
  });

  const hasRace = (state.traces.raceAlerts || []).length > 0;
  const hasTx = (state.traces.transactions || []).length > 0 || (state.traces.remoteDbOps || []).length > 0;
  const issues = state.traces.runtimeIssues || [];
  const hasIssue = issues.length > 0;
  $("diag-jump-db-btn").classList.toggle("ov-hidden", !(hasRace || hasTx));
  const diagWrap = $("diagnostic-banner");
  const diagBadge = $("diag-badge");

  if (hasRace) {
    const lastRace = state.traces.raceAlerts[state.traces.raceAlerts.length - 1];
    diagWrap.style.borderColor = "var(--warning)";
    diagBadge.textContent = "CONCURRENCY";
    diagBadge.style.color = "var(--warning)";
    $("diag-title").textContent = t("logs.raceTitle", { route: lastRace.route });
    $("diag-desc").textContent = lastRace.verdict;
  } else if (hasIssue) {
    const lastIssue = issues[issues.length - 1];
    diagWrap.style.borderColor = "var(--error)";
    diagBadge.textContent = "RUNTIME ISSUE";
    diagBadge.style.color = "var(--error)";
    $("diag-title").textContent = lastIssue.title || t("logs.runtimeFallback");
    $("diag-desc").textContent = lastIssue.detail || lastIssue.url || t("logs.runtimeCount", { count: issues.length });
  } else {
    diagWrap.style.borderColor = "";
    diagBadge.textContent = state.config.proxyRunning ? "LIVE" : "STATIC";
    diagBadge.style.color = "";
    $("diag-title").textContent = state.config.proxyRunning ? t("logs.liveTitle") : t("logs.staticTitle");
    $("diag-desc").textContent = t("logs.liveDesc", { reqs: state.traces.requests.length, events: state.traces.events.length });
  }

  const feedItems = [];
  const replayEligibleIds = new Set(
    (state.traces.requests || []).filter((req) => req.status !== "pending").slice(-50).map((req) => req.traceId)
  );
  for (const r of state.traces.requests) {
    const hasInspect = Boolean(r.reqHeaders || r.reqBody || r.resHeaders || r.resBody);
    const channelLabel = r.chaosInjected
      ? t("logs.chaosInjected")
      : r.isServerAction
        ? "SERVER ACTION"
        : (r.channel || "LIVE PROXY");
    const titleLabel = r.isServerAction && r.serverActionName
      ? `${r.method} ${r.path} [${r.serverActionName}]`
      : `${r.method} ${r.path}`;
    const detailPrefix = r.chaosSummary ? `${r.chaosSummary} · ` : "";
    feedItems.push({
      id: r.traceId, ts: r.ts, category: r.status >= 400 || r.error || r.chaosInjected ? "issue" : "click",
      channel: channelLabel, collapseKey: `${r.method}|${r.path}|${r.status}`,
      title: titleLabel,
      detail: `${detailPrefix}${r.status}${r.durationMs !== null ? ` · ${r.durationMs}ms` : ""}${r.matchedFile ? ` → ${r.matchedFile}` : ""}`,
      file: r.matchedFile || null, line: 1,
      networkData: hasInspect ? r : null,
      replayable: replayEligibleIds.has(r.traceId), method: r.method, stack: null,
      isProxyRecord: true,
    });
  }
  const proxyTraceIds = new Set((state.traces.requests || []).map((r) => r.traceId).filter(Boolean));
  for (const ev of state.traces.events) {
    if (ev.kind === "network" && ev.traceId && proxyTraceIds.has(ev.traceId)) continue;
    const isIssue = ev.kind === "console" || ev.kind === "runtime-issue" || (typeof ev.status === "number" && (ev.status >= 400 || ev.status === 0));
    const cat = ev.kind === "hover" ? "hover" : ev.stateDelta ? "state" : isIssue ? "issue" : "click";
    const netPrefix = ev.provider ? `[${ev.provider}] ` : "";
    const hostSuffix = ev.host ? ` · ${ev.host}` : "";
    const ch = ev.kind === "console"
      ? `CONSOLE ${(ev.level || "error").toUpperCase()}`
      : ev.kind === "runtime-issue"
        ? `ISSUE · ${(ev.tag || "RUNTIME").toUpperCase()}`
        : ev.kind === "network" && ev.provider
          ? `${ev.provider.toUpperCase()} API`
          : (ev.channel || "BROWSER");
    const title = ev.kind === "console"
      ? (ev.message || "Console event")
      : ev.kind === "runtime-issue"
        ? (ev.message || ev.text || t("logs.runtimeFallback"))
        : ev.kind === "network"
          ? `${netPrefix}${ev.method || "GET"} ${ev.url || ev.route || "/"}${ev.tableHint ? ` (${ev.tableHint})` : ""}`
          : `${ev.kind.toUpperCase()}: ${ev.handler || ev.tag || ev.url || ev.text || "-"}`;
    const detail = ev.kind === "console"
      ? (ev.stack || ev.route || "")
      : ev.kind === "runtime-issue"
        ? (ev.text || ev.url || ev.route || "")
        : ev.kind === "network"
          ? `${ev.status ?? "-"}${ev.durationMs !== null ? ` · ${ev.durationMs}ms` : ""}${hostSuffix}${ev.route ? ` · ${ev.route}` : ""}`
          : ev.stateDelta
            ? `Before=${JSON.stringify(ev.stateDelta.before)} → After=${JSON.stringify(ev.stateDelta.after)}`
            : (ev.text || ev.route || "");
    feedItems.push({
      id: ev.id, ts: ev.ts, category: cat,
      channel: ch,
      collapseKey: ev.kind === "network"
        ? `${ev.method}|${ev.host || ""}|${ev.url}|${ev.status}`
        : ev.kind === "console"
          ? `console|${ev.level || "error"}|${ev.message || ""}`
          : null,
      title,
      detail,
      file: ev.sourceFile || null, line: ev.line || 1,
      networkData: null, replayable: false, stack: (ev.kind === "console" || ev.kind === "runtime-issue") ? ev.stack : null,
    });
  }

  feedItems.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  $("badge-logs").textContent = String(feedItems.length);

  const provSlot = $("provenance-slot");
  const obsAlerts = (state.traces.provenanceAlerts || []).map((a) => ({ ...a, basis: "OBSERVED" }));
  const staticProv = (state.provenanceData?.items || []).filter((i) => i.basis === "STATIC");
  const allProv = [...obsAlerts, ...staticProv];
  const provBadge = $("badge-provenance");
  if (provBadge) provBadge.textContent = String(allProv.length);

  if (provSlot) {
    if (state.logFilter === "streams") {
      const frames = state.traces.streamFrames || [];
      provSlot.innerHTML = frames.length
        ? frames.slice(-40).reverse().map((fr) => `
            <div class="p-2 rounded-lg border bg-card text-xs ov-stack-1">
              <div class="flex items-center justify-between gap-2 font-mono text-11">
                <div class="flex items-center gap-1-5 min-w-0">
                  <span class="ov-pill text-10 text-code">${fr.kind === "ws" ? "WS" : "SSE"} ${fr.direction === "out" ? "↑" : "↓"}</span>
                  <span class="truncate">${escapeHtml(fr.url || "/")}</span>
                </div>
                <span class="text-muted tnum shrink-0">${fr.ttfbMs !== null ? `TTFB ${fr.ttfbMs}ms` : ""}</span>
              </div>
              <pre class="font-mono text-11 text-sub" style="margin:0;white-space:pre-wrap;word-break:break-word;">${escapeHtml(fr.data || "")}</pre>
            </div>`).join("")
        : `<div class="p-4 text-xs text-muted text-center border rounded-lg bg-card">${escapeHtml(t("logs.streamsEmpty"))}</div>`;
      provSlot.classList.remove("ov-hidden");
      $("log-feed").classList.add("ov-hidden");
      return;
    }
    if (state.logFilter === "mobile") {
      const q = (state.logSearch || "").trim().toLowerCase();
      const rawLogs = state.traces.mobileLogs || [];
      const filteredLogs = q
        ? rawLogs.filter((l) => `${l.channel} ${l.tag} ${l.message}`.toLowerCase().includes(q))
        : rawLogs;
      const dropped = state.mobileStatus?.logs?.dropped || 0;
      const dropBanner = dropped
        ? `<div class="p-1-5 px-2 rounded border text-11 text-warning bg-sidebar">${escapeHtml(t("mobile.logsDropped", { count: dropped }))}</div>`
        : "";
      provSlot.innerHTML = filteredLogs.length
        ? dropBanner + filteredLogs.slice(-120).reverse().map((item) => {
            const lvlColor = item.level === "error" ? "var(--error)" : item.level === "warn" ? "var(--warning)" : "var(--sub)";
            return `
              <div class="p-2 rounded-lg border bg-card text-xs ov-stack-0-5">
                <div class="flex items-center justify-between gap-2 font-mono text-10">
                  <div class="flex items-center gap-1-5 min-w-0">
                    <span class="ov-pill text-10 text-code">${escapeHtml(item.channel || "LOGCAT")}</span>
                    <span class="ov-pill text-10" style="color:${lvlColor};border-color:${lvlColor};">${escapeHtml(String(item.level || "info").toUpperCase())}</span>
                    <span class="text-sub truncate">${escapeHtml(item.tag || "")}</span>
                  </div>
                  <span class="text-muted tnum shrink-0">${escapeHtml(String(item.ts || "").slice(11, 19))}</span>
                </div>
                <div class="font-mono text-11 text-ink" style="word-break:break-word;">${escapeHtml(item.message || "")}</div>
              </div>`;
          }).join("")
        : dropBanner + `<div class="p-4 text-xs text-muted text-center border rounded-lg bg-card">${escapeHtml(t("logs.mobileEmpty"))}</div>`;
      provSlot.classList.remove("ov-hidden");
      $("log-feed").classList.add("ov-hidden");
      return;
    }
    if (state.logFilter === "provenance") {
      const disclaimer = state.locale === "ko" && state.provenanceData?.disclaimer
        ? state.provenanceData.disclaimer
        : t("logs.provDisclaimer");
      const cardsHtml = allProv.length
        ? allProv.map((item) => {
            const isObs = item.basis === "OBSERVED";
            const badgeColor = isObs ? "var(--warning)" : "var(--sub)";
            const badgeText = isObs ? t("logs.provObserved") : t("logs.provStatic");
            const evidenceHtml = (item.evidence || []).length
              ? `<div class="text-11 text-muted font-mono">${item.evidence.map((e) => `• ${escapeHtml(e)}`).join("<br/>")}</div>`
              : "";
            const locText = item.file ? `${item.file}${item.line ? ":" + item.line : ""}` : (item.route || "");
            const openBtn = item.file
              ? `<button data-prov-file="${escapeHtml(item.file)}" data-prov-line="${normalizeSafeInt(item.line, 1)}" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t("logs.sourceLink"))}</button>`
              : "";
            return `
              <div class="p-2-5 rounded-lg border bg-card text-xs ov-stack-1" style="${isObs ? "border-color:var(--warning);" : ""}">
                <div class="flex items-start justify-between gap-2">
                  <div class="min-w-0 ov-stack-1">
                    <div class="flex items-center gap-1-5 flex-wrap">
                      <span class="ov-pill text-10" style="color:${badgeColor};border-color:${badgeColor};">${escapeHtml(badgeText)}</span>
                      <span class="ov-pill text-10 text-code">${escapeHtml(item.kind || "provenance")}</span>
                      ${locText ? `<span class="font-mono text-11 text-sub truncate">${escapeHtml(locText)}</span>` : ""}
                    </div>
                    <div class="text-ink">${escapeHtml(item.summary || "")}</div>
                    ${evidenceHtml}
                  </div>
                  <div class="shrink-0">${openBtn}</div>
                </div>
              </div>`;
          }).join("")
        : `<div class="p-4 text-xs text-muted text-center border rounded-lg bg-card">${escapeHtml(t("logs.provEmpty"))}</div>`;
      provSlot.innerHTML = `
        <div class="p-2 rounded-lg border bg-sidebar text-11 text-sub">${escapeHtml(disclaimer)}</div>
        ${cardsHtml}`;
      provSlot.classList.remove("ov-hidden");
      provSlot.querySelectorAll("[data-prov-file]").forEach((b) => {
        b.addEventListener("click", () => {
          hooks.openSourceFile?.(b.dataset.provFile, { lockedByUser: true, focusLine: Number(b.dataset.provLine) || 1 });
          hooks.setTab?.("source");
        });
      });
      $("log-feed").classList.add("ov-hidden");
      return;
    }
    provSlot.classList.add("ov-hidden");
    $("log-feed").classList.remove("ov-hidden");
  }

  const searchLower = state.logSearch.trim().toLowerCase();
  let filtered = feedItems.filter((item) => {
    if (state.logFilter !== "all" && item.category !== state.logFilter) return false;
    if (searchLower && !(item.title + " " + item.detail + " " + (item.file || "")).toLowerCase().includes(searchLower)) return false;
    return true;
  });

  if (state.collapsePolling) {
    const collapsed = [];
    for (const it of filtered) {
      const prev = collapsed[collapsed.length - 1];
      if (it.collapseKey && prev && prev.collapseKey === it.collapseKey) prev.repeatCount = (prev.repeatCount || 1) + 1;
      else collapsed.push({ ...it, repeatCount: 1 });
    }
    filtered = collapsed;
  }

  const shownLogs = filtered.slice(0, 90);
  const logsOverflowNotice = filtered.length > 90
    ? `<div class="p-2 text-11 text-muted text-center">${escapeHtml(t("logs.overflow", { count: filtered.length - 90 }))}</div>`
    : "";
  $("log-feed").innerHTML = shownLogs.map((it) => {
    const repeatBadge = it.repeatCount > 1 ? `<span class="ov-pill text-accent">×${it.repeatCount}</span>` : "";
    const isExpanded = state.expandedNetIds.has(it.id);
    const isWfOpen = state.expandedWaterfallIds.has(it.id);
    const isReplayOpen = state.replayOpenId === it.id;
    const isProxyReq = Boolean(it.isProxyRecord) || it.channel === "LIVE PROXY" || it.replayable;
    const netToggle = it.networkData ? `<button data-net-toggle="${escapeHtml(it.id)}" class="ov-ctrl ov-ctrl-sm">${escapeHtml(isExpanded ? t("btn.close") : t("logs.netOpen"))}</button>` : "";
    const wfToggle = isProxyReq ? `<button data-wf-toggle="${escapeHtml(it.id)}" class="ov-ctrl ov-ctrl-sm">${escapeHtml(isWfOpen ? t("logs.wfClose") : "Waterfall")}</button>` : "";
    const replayBtn = state.config.proxyRunning && it.networkData !== undefined && isProxyReq
      ? (it.replayable
          ? `<button data-replay-open="${escapeHtml(it.id)}" class="ov-ctrl ov-ctrl-sm">Replay</button>`
          : `<button class="ov-ctrl ov-ctrl-sm opacity-50" disabled title="${escapeHtml(t("logs.replayDisabledTitle"))}">Replay</button>`)
      : "";
    const smBtn = it.stack ? `<button data-sm-id="${escapeHtml(it.id)}" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t("logs.resolveStack"))}</button>` : "";
    const wfHtml = isWfOpen
      ? (state.waterfallCache.has(it.id)
          ? renderWaterfallHtml(state.waterfallCache.get(it.id))
          : `<div class="p-2 rounded border bg-sidebar text-11 text-muted">${escapeHtml(t("logs.wfLoading"))}</div>`)
      : "";

    const netDetailHtml = it.networkData && isExpanded
      ? `<div class="p-2 rounded border bg-sidebar text-11 font-mono ov-stack-1 overflow-x-auto">
          <div><span class="text-muted">Req Headers:</span> ${escapeHtml(JSON.stringify(it.networkData.reqHeaders || {}))}</div>
          ${it.networkData.reqBody ? `<div><span class="text-muted">Req Body:</span> <pre style="margin:2px 0;white-space:pre-wrap;">${escapeHtml(it.networkData.reqBody)}</pre></div>` : ""}
          <div><span class="text-muted">Res Headers:</span> ${escapeHtml(JSON.stringify(it.networkData.resHeaders || {}))}</div>
          ${it.networkData.resBody ? `<div><span class="text-muted">Res Body:</span> <pre style="margin:2px 0;white-space:pre-wrap;">${escapeHtml(it.networkData.resBody)}</pre></div>` : ""}
        </div>`
      : "";

    const isMut = ["POST", "PUT", "PATCH", "DELETE"].includes(it.method || "");
    const isRemoteDb = Boolean(state.config?.remoteDb?.detected);
    const mutConfirmed = Boolean(state.replayConfirmMap.get(it.id));
    const remoteRaceConfirmed = Boolean(state.replayRemoteRaceConfirmMap.get(it.id));
    const replayStatus = state.replayStatusMap.get(it.id) || "";
    const replayPanelHtml = isReplayOpen
      ? `<div class="p-2 rounded border bg-sidebar text-11 ov-stack-1-5">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <span class="font-semibold">${escapeHtml(t("logs.replayTitle", { method: it.method }))}${isRemoteDb ? ` · <span style="color:var(--warning);">${escapeHtml(t("header.remoteDb"))}</span>` : ""}</span>
            <div class="flex items-center gap-1">
              <button data-run-replay="${escapeHtml(it.id)}" data-count="1" data-mut="${isMut}" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t("logs.replayRun1"))}</button>
              <button data-run-replay="${escapeHtml(it.id)}" data-count="2" data-mut="${isMut}" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t("logs.replayRun2"))}</button>
              <button data-run-replay="${escapeHtml(it.id)}" data-count="3" data-mut="${isMut}" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t("logs.replayRun3"))}</button>
            </div>
          </div>
          ${isMut ? `<label class="flex items-center gap-1-5 cursor-pointer text-11 text-sub"><input type="checkbox" data-replay-confirm="${escapeHtml(it.id)}" ${mutConfirmed ? "checked" : ""} /><span>${escapeHtml(t("logs.replayMutConfirm"))}</span></label>` : ""}
          ${isMut && isRemoteDb ? `<label class="flex items-center gap-1-5 cursor-pointer text-11 text-warning"><input type="checkbox" data-replay-remote-race="${escapeHtml(it.id)}" ${remoteRaceConfirmed ? "checked" : ""} /><span>${escapeHtml(t("logs.replayRemoteConfirm"))}</span></label>` : ""}
          ${replayStatus ? `<div class="font-mono text-sub">${escapeHtml(replayStatus)}</div>` : ""}
        </div>`
      : "";

    const resolvedFrames = state.resolvedStacks.get(it.id);
    const smHtml = resolvedFrames
      ? `<div class="p-2 rounded border bg-sidebar text-11 font-mono ov-stack-1">${resolvedFrames.map((f) => {
          const sfLine = normalizeSafeInt(f.line, 1);
          return f.resolved
            ? `<button class="ov-ctrl ov-ctrl-sm" data-log-file="${escapeHtml(f.file)}" data-log-line="${sfLine}">${escapeHtml(t("logs.smOriginal", { file: f.file, line: sfLine }))}</button>`
            : `<div class="text-muted truncate">${escapeHtml(f.raw)}</div>`;
        }).join("")}</div>`
      : "";

    return `
      <div class="p-2-5 rounded-lg border bg-card text-xs ov-stack-1-5">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0 ov-stack-1">
            <div class="flex items-center gap-1-5 flex-wrap">
              <span class="ov-pill text-10 ${it.category === "issue" ? "text-error" : "text-code"}">${escapeHtml(it.channel)}</span>
              <span class="font-mono font-semibold">${escapeHtml(it.title)}</span>
              ${repeatBadge}
            </div>
            <div class="text-sub font-mono truncate">${escapeHtml(it.detail || "")}</div>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            ${smBtn}${wfToggle}${netToggle}${replayBtn}
            ${it.file ? `<button data-log-file="${escapeHtml(it.file)}" data-log-line="${normalizeSafeInt(it.line, 1)}" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t("logs.sourceLink"))}</button>` : ""}
          </div>
        </div>
        ${wfHtml}${netDetailHtml}${replayPanelHtml}${smHtml}
      </div>`;
  }).join("") + logsOverflowNotice || `<div class="p-4 text-xs text-muted text-center border rounded-lg bg-card">${escapeHtml(t("logs.empty"))}</div>`;

  $("log-feed").querySelectorAll("[data-log-file]").forEach((b) => {
    b.addEventListener("click", () => { hooks.openSourceFile?.(b.dataset.logFile, { lockedByUser: true, focusLine: Number(b.dataset.logLine) || 1 }); hooks.setTab?.("source"); });
  });
  $("log-feed").querySelectorAll("[data-net-toggle]").forEach((b) => {
    b.addEventListener("click", () => {
      const id = b.dataset.netToggle;
      if (state.expandedNetIds.has(id)) state.expandedNetIds.delete(id); else state.expandedNetIds.add(id);
      renderLogsTab();
    });
  });
  $("log-feed").querySelectorAll("[data-wf-toggle]").forEach((b) => {
    b.addEventListener("click", async () => {
      const id = b.dataset.wfToggle;
      if (state.expandedWaterfallIds.has(id)) {
        state.expandedWaterfallIds.delete(id);
        renderLogsTab();
        return;
      }
      state.expandedWaterfallIds.add(id);
      renderLogsTab();
      try {
        const wf = await apiJson(`/api/waterfall?traceId=${encodeURIComponent(id)}`);
        state.waterfallCache.set(id, wf);
      } catch (err) {
        state.waterfallCache.set(id, { traceId: id, totalMs: 1, lanes: [], diagnostics: [] });
      }
      renderLogsTab();
    });
  });
  $("log-feed").querySelectorAll("[data-replay-open]").forEach((b) => {
    b.addEventListener("click", () => {
      const id = b.dataset.replayOpen;
      state.replayOpenId = state.replayOpenId === id ? null : id;
      renderLogsTab();
    });
  });
  $("log-feed").querySelectorAll("[data-replay-confirm]").forEach((cb) => {
    cb.addEventListener("change", () => {
      state.replayConfirmMap.set(cb.dataset.replayConfirm, Boolean(cb.checked));
    });
  });
  $("log-feed").querySelectorAll("[data-replay-remote-race]").forEach((cb) => {
    cb.addEventListener("change", () => {
      state.replayRemoteRaceConfirmMap.set(cb.dataset.replayRemoteRace, Boolean(cb.checked));
    });
  });
  $("log-feed").querySelectorAll("[data-run-replay]").forEach((b) => {
    b.addEventListener("click", async () => {
      const traceId = b.dataset.runReplay;
      const count = Number(b.dataset.count);
      const isMut = b.dataset.mut === "true";
      const isRemoteDb = Boolean(state.config?.remoteDb?.detected);
      if (isMut && !state.replayConfirmMap.get(traceId)) {
        state.replayStatusMap.set(traceId, t("logs.replayNeedMut"));
        renderLogsTab();
        return;
      }
      const allowRemoteRace = Boolean(state.replayRemoteRaceConfirmMap.get(traceId));
      if (isMut && isRemoteDb && count >= 2 && !allowRemoteRace) {
        state.replayStatusMap.set(traceId, t("logs.replayNeedRemote"));
        renderLogsTab();
        return;
      }
      state.replayStatusMap.set(traceId, t("logs.replayRunning", { count }));
      renderLogsTab();
      try {
        const res = await apiJson("/api/replay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ traceId, count, confirmed: isMut ? true : false, allowRemoteRace }),
        });
        state.replayStatusMap.set(traceId, t("logs.replayDone", { summary: res.results.map((r) => `${r.status}(${r.durationMs}ms)`).join(", ") }));
      } catch (err) {
        state.replayStatusMap.set(traceId, t("logs.replayFail", { error: err.message }));
      }
      renderLogsTab();
    });
  });
  $("log-feed").querySelectorAll("[data-sm-id]").forEach((b) => {
    b.addEventListener("click", async () => {
      const id = b.dataset.smId;
      const item = feedItems.find((x) => x.id === id);
      if (!item?.stack) return;
      try {
        const res = await apiJson("/api/sourcemap/resolve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ stack: item.stack }),
        });
        state.resolvedStacks.set(id, (res.frames && res.frames.length) ? res.frames : [{ resolved: false, raw: t("logs.smEmpty") }]);
        renderLogsTab();
      } catch (err) {
        state.resolvedStacks.set(id, [{ resolved: false, raw: t("logs.smFail", { error: err.message }) }]);
        renderLogsTab();
      }
    });
  });
}
