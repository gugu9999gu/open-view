import {
  state, $, hooks, ROLE_META, getRoleBadge, escapeHtml, normalizeSafeInt, highlightLine,
  ensureSourceLoaded, getAvailableSourceFiles, apiJson,
} from './state.mjs';
import { buildExecPath } from './exec-path.mjs';
import { t } from './i18n.mjs';

export async function openSourceFile(relPath, { lockedByUser = false, focusLine = null, isExec = false } = {}) {
  if (!relPath) return;
  const fileChanged = state.activeSourceFile !== relPath;
  if (fileChanged) state.sourceExpandAll = false;
  state.activeSourceFile = relPath;
  if (lockedByUser) state.userLockedFile = true;

  if (focusLine !== null) {
    state.lineFocus = { file: relPath, hover: isExec ? null : focusLine, exec: isExec ? [focusLine] : [] };
  } else if (fileChanged) {
    state.lineFocus = { file: relPath, hover: null, exec: [] };
  }

  renderSourceFileTabs();
  await renderSourceCodeViewer(focusLine);
  renderSourceAccessBanner();
}

export function renderSourceFileTabs() {
  const files = getAvailableSourceFiles();
  if (!files.length) {
    $("source-file-tabs").innerHTML = `<span class="text-xs text-muted">${escapeHtml(t("source.noFiles"))}</span>`;
    $("badge-source-file").textContent = "-";
    return;
  }
  if (!state.activeSourceFile || !files.includes(state.activeSourceFile)) state.activeSourceFile = files[0];
  $("badge-source-file").textContent = state.activeSourceFile.split("/").pop();
  $("source-file-tabs").innerHTML = files.slice(0, 6).map((fk) => {
    const active = fk === state.activeSourceFile;
    const shortName = fk.split("/").slice(-2).join("/");
    return `<button data-src-file="${escapeHtml(fk)}" class="ov-ctrl ov-ctrl-sm font-mono ${active ? "is-on" : ""}" style="${active ? "border-color:var(--accent);" : ""}">${escapeHtml(shortName)}</button>`;
  }).join("");

  $("source-file-tabs").querySelectorAll("[data-src-file]").forEach((btn) => {
    btn.addEventListener("click", () => openSourceFile(btn.dataset.srcFile, { lockedByUser: true, focusLine: null }));
  });
}

export function renderSourceAccessBanner() {
  const badge = $("src-access-badge");
  const title = $("src-access-title");
  const detail = $("src-access-detail");
  const liveEl = $("src-live-state");
  $("clear-result-pin-btn").classList.toggle("ov-hidden", !state.resultPinned);
  $("unlock-file-btn")?.classList.toggle("ov-hidden", !state.userLockedFile);
  const ideBtn = $("open-ide-btn");
  if (ideBtn) ideBtn.disabled = !state.activeSourceFile;

  const fileCount = state.graph?.coverage?.files || 0;
  const traceCount = (state.traces.requests?.length || 0) + (state.traces.transactions?.length || 0);
  liveEl.textContent = t("source.liveState", {
    files: fileCount,
    traces: traceCount,
    locked: state.userLockedFile ? t("source.fileLockedSuffix") : "",
  });

  const lineMatch = state.lineFocus.file === state.activeSourceFile
    ? (state.lineFocus.exec[0] || state.lineFocus.hover)
    : null;
  const lineSuffix = lineMatch ? `:${lineMatch}` : "";

  if (state.resultPinned) {
    const meta = state.pinnedMeta || state.lastHoverMeta;
    badge.textContent = t("source.pinnedBadge");
    badge.style.color = "var(--success)";
    badge.style.borderColor = "var(--success)";
    title.textContent = meta?.summary || t("source.pinnedSummary");
  } else if (state.lastHoverMeta && !state.userLockedFile) {
    badge.textContent = state.lastHoverMeta.estimated ? t("source.estimatedBadge") : (getRoleBadge(state.lastHoverMeta.role) || "DOM");
    badge.style.color = state.lastHoverMeta.estimated ? "var(--warning)" : "var(--accent)";
    badge.style.borderColor = state.lastHoverMeta.estimated ? "var(--warning)" : "var(--accent)";
    title.textContent = state.lastHoverMeta.handler || state.lastHoverMeta.tag || t("toast.element");
  } else {
    badge.textContent = state.userLockedFile ? t("source.manualLockBadge") : state.config.proxyRunning ? "PROXY" : "STATIC";
    badge.style.color = state.userLockedFile ? "var(--accent)" : "var(--sub)";
    badge.style.borderColor = state.userLockedFile ? "var(--accent)" : "var(--line)";
    title.textContent = state.activeSourceFile || t("source.selectPrompt");
  }
  detail.textContent = `${state.activeSourceFile || "-"}${lineSuffix}`;
  renderMiniChipStrip();
}

export async function renderSourceCodeViewer(scrollToLine = null) {
  const pre = $("source-code-pre");
  const scroller = $("source-code-scroller");
  scroller.setAttribute("data-code-theme", state.codeTheme);

  const fk = state.activeSourceFile;
  if (!fk) { pre.innerHTML = `<div class="p-4 text-xs text-muted">${escapeHtml(t("source.noSelected"))}</div>`; return; }

  const reqSeq = ++state.sourceReqSeq;
  const doc = await ensureSourceLoaded(fk);
  if (reqSeq !== state.sourceReqSeq || fk !== state.activeSourceFile) return;
  if (!doc || !Array.isArray(doc.entries)) { pre.innerHTML = `<div class="p-4 text-xs text-muted">${escapeHtml(t("source.cannotShow"))}</div>`; return; }

  const entries = doc.entries;
  const focusForThis = state.lineFocus.file === fk;
  const primaryLine = focusForThis ? state.lineFocus.hover : null;
  const execSet = new Set(focusForThis ? state.lineFocus.exec : []);
  const queryLower = state.findQuery.trim().toLowerCase();

  let displayEntries = entries;
  let windowNoticeHtml = "";
  if (entries.length > 420 && !state.sourceExpandAll) {
    const anchor = scrollToLine || primaryLine || [...execSet][0] || 1;
    const start = Math.max(0, anchor - 90);
    const end = Math.min(entries.length, start + 260);
    displayEntries = entries.slice(start, end);
    windowNoticeHtml = `<div class="px-2 py-1 text-11 text-muted border-b flex items-center justify-between gap-2"><span>${escapeHtml(t("source.largeFileNotice", { start: start + 1, end, total: entries.length }))}</span><button id="expand-full-source-btn" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t("source.expandFull", { total: entries.length }))}</button></div>`;
  }

  const html = [];
  for (const entry of displayEntries) {
    const safeLine = normalizeSafeInt(entry.n, 1);
    let lineCls = "ov-code-line";
    const isHit = queryLower && String(entry.text || "").toLowerCase().includes(queryLower);
    if (execSet.has(safeLine)) lineCls += " ov-line-exec-ok";
    else if (primaryLine === safeLine) lineCls += " ov-line-primary";
    else if (isHit) lineCls += " ov-line-find-hit";

    const execBadge = execSet.has(safeLine)
      ? `<span class="ov-line-pill" style="background:rgba(76,195,138,0.18); color:var(--success); border:1px solid var(--success);">${escapeHtml(t("source.execPill"))}</span>`
      : "";
    html.push(`<div class="${lineCls}" data-real-line="${safeLine}"><span class="ov-ln">${safeLine}</span><span style="white-space:pre;">${highlightLine(entry.text, doc.lang)}</span>${execBadge}</div>`);
  }

  pre.innerHTML = windowNoticeHtml + html.join("");
  $("expand-full-source-btn")?.addEventListener("click", () => {
    state.sourceExpandAll = true;
    renderSourceCodeViewer(scrollToLine);
  });
  pre.querySelectorAll("[data-real-line]").forEach((row) => {
    row.addEventListener("click", () => {
      state.lineFocus = { file: fk, hover: Number(row.dataset.realLine), exec: [] };
      renderSourceCodeViewer();
      renderSourceAccessBanner();
    });
  });

  const targetLine = scrollToLine || [...execSet][0] || primaryLine || null;
  if (state.autoScrollSource && targetLine) {
    const targetRow = pre.querySelector(`[data-real-line="${normalizeSafeInt(targetLine, 1)}"]`);
    if (targetRow) {
      const offset = targetRow.offsetTop - Math.max(0, (scroller.clientHeight - targetRow.offsetHeight) / 2);
      scroller.scrollTop = Math.max(0, offset);
    }
  }
  if (state.liveHeat) applySourceLiveHeat(state.liveHeat);
}

/** Updates visible source lines in-place with live heat intensity, hit badges, and inline watch values. */
export function applySourceLiveHeat(heat) {
  const pre = $("source-code-pre");
  const fk = state.activeSourceFile;
  if (!pre || !fk) return;
  const lineMap = heat?.lineHeatByFile?.get(fk) || null;
  const watchMap = heat?.inlineWatchByFile?.get(fk) || null;
  pre.querySelectorAll(".ov-code-line[data-real-line]").forEach((row) => {
    const ln = Number(row.dataset.realLine);
    const info = lineMap ? lineMap.get(ln) : null;
    const watchText = watchMap ? watchMap.get(ln) : null;
    if (info && info.heat > 0.08) {
      row.classList.add("ov-line-live-hot");
      row.style.setProperty("--ov-heat", String(Math.min(1, info.heat).toFixed(2)));
      if (info.head) {
        let b = row.querySelector(".ov-live-badge");
        if (!b) {
          b = document.createElement("span");
          b.className = "ov-live-badge";
          row.appendChild(b);
        }
        b.textContent = `${info.hz}/s${info.ms !== null && info.ms !== undefined ? ` · ${info.ms}ms` : ""} ${info.mode || ""}`.trim();
      }
    } else {
      row.classList.remove("ov-line-live-hot");
      row.style.removeProperty("--ov-heat");
      row.querySelector(".ov-live-badge")?.remove();
    }
    if (watchText) {
      let w = row.querySelector(".ov-live-watch-chip");
      if (!w) {
        w = document.createElement("span");
        w.className = "ov-live-watch-chip";
        row.appendChild(w);
      }
      w.textContent = `▸ ${watchText}`;
    } else {
      row.querySelector(".ov-live-watch-chip")?.remove();
    }
  });
}

export function renderMiniChipStrip() {
  const dock = $("source-impact-dock");
  dock.classList.toggle("ov-hidden", !state.impactDockOpen);
  const wrap = $("source-impact-graph");
  const summary = $("impact-dock-summary");
  const chips = [];

  if (state.graph?.nodes) {
    const fnOrApi = state.graph.nodes.filter((n) => ["route", "state", "function", "api", "db-op"].includes(n.kind));
    const filtered = state.activeSourceFile
      ? fnOrApi.filter((n) => n.path === state.activeSourceFile).concat(fnOrApi.filter((n) => n.kind === "api" || n.kind === "db-op"))
      : fnOrApi;
    const unique = [...new Map(filtered.map((n) => [n.id, n])).values()].slice(0, 7);
    for (const n of unique) chips.push({ label: n.label, fileKey: n.path, line: n.line || 1, bpId: n.id, active: state.bpActiveNodeIds.has(n.id) });
  }

  summary.textContent = t("source.stepCount", { count: chips.length });
  if (!chips.length) { wrap.innerHTML = `<span class="text-11 text-muted">${escapeHtml(t("source.chipWaiting"))}</span>`; return; }
  wrap.innerHTML = `<div class="ov-chip-seq">${chips.map((c, idx) =>
    `${idx > 0 ? '<span class="text-muted text-xs">→</span>' : ""}<button class="ov-flow-chip ${c.active ? "is-chip-active" : ""}" data-chip-file="${escapeHtml(c.fileKey || "")}" data-chip-line="${c.line || 1}" data-chip-bp="${escapeHtml(c.bpId)}">${escapeHtml(c.label)}</button>`
  ).join("")}</div>`;

  wrap.querySelectorAll("[data-chip-file]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.bpSelectedNodeId = btn.dataset.chipBp || null;
      if (btn.dataset.chipFile) openSourceFile(btn.dataset.chipFile, { lockedByUser: true, focusLine: Number(btn.dataset.chipLine) || 1 });
    });
  });
}

// What the latest request after the pinning click actually did at this step.
export function stepRuntime(step) {
  if (!state.execPinnedAt || !step.apiPath) return null;
  const r = [...(state.traces.requests || [])].reverse()
    .find((x) => (x.matchedApiRoute === step.apiPath || x.path === step.apiPath) && Date.parse(x.ts) >= state.execPinnedAt - 1000);
  if (!r) return null;
  const done = typeof r.status === "number";
  if (step.kind === "api") return done ? { text: String(r.status), ok: r.status < 400 } : { text: t("source.inProgress"), ok: null };
  if (step.kind === "server") return done && typeof r.durationMs === "number" ? { text: `${Math.round(r.durationMs)}ms`, ok: r.status < 400 } : null;
  const txs = (state.traces.transactions || []).filter((tTx) => tTx.traceId === r.traceId);
  const spans = txs.flatMap((tTx) => tTx.spans || []);
  if (step.kind === "db-tx") {
    const tx = txs.find((tTx) => (tTx.spans || []).some((s) => s.op === "BEGIN"));
    if (!tx) return null;
    return tx.status === "committed" ? { text: "COMMIT", ok: true } : tx.status === "rolled-back" ? { text: "ROLLBACK", ok: false } : { text: t("source.inProgress"), ok: null };
  }
  if (step.kind === "db-post") return spans.some((s) => s.isOutsideTx) ? { text: t("source.executed"), ok: true } : null;
  if (step.kind === "db") return spans.some((s) => !s.isOutsideTx && s.op !== "BEGIN") ? { text: t("source.executed"), ok: true } : null;
  return null;
}

export function setExecPath(meta, { pin = false } = {}) {
  if (state.resultPinned && !pin) return; // a clicked result stays until it is unpinned
  if (state.bpReplayTimer) hooks.stopBpReplay?.();
  state.execPath = buildExecPath(meta);
  state.execPinnedAt = pin ? Date.now() : null;
  state.bpActiveNodeIds = new Set(state.execPath.flatMap((s) => s.nodeIds));
  if (state.activeTab === "flowmap") scheduleBlueprintRender();
}

export function scheduleBlueprintRender() {
  if (state.bpRenderRaf) return;
  state.bpRenderRaf = requestAnimationFrame(() => {
    state.bpRenderRaf = null;
    if (state.activeTab === "flowmap") hooks.renderBlueprintBoard?.();
  });
}

export function updatePipeline(activeKind, msg) {
  if (msg) state.execStatusMsg = msg;
  if (activeKind !== undefined) state.execActiveKind = activeKind;
  const steps = state.execPath || [];
  $("pipeline-status-text").textContent = `${steps.length ? t("pipeline.stepsPrefix", { count: steps.length }) : ""}${state.execStatusMsg || t("pipeline.waiting")}`;
  const flow = $("pipeline-flow");
  if (!steps.length) {
    flow.innerHTML = `<span class="text-11 text-muted">${escapeHtml(t("pipeline.empty"))}</span>`;
    return;
  }
  flow.innerHTML = steps.map((st, i) => {
    const rt = stepRuntime(st);
    const color = rt?.ok === true ? "var(--success)" : rt?.ok === false ? "var(--error)" : st.kind === state.execActiveKind ? "var(--accent)" : "";
    const label = st.label.length > 34 ? st.label.slice(0, 33) + "…" : st.label;
    return `${i ? '<span class="text-muted text-xs">→</span>' : ""}<button data-step="${i}" class="ov-ctrl ov-ctrl-sm font-mono shrink-0" style="${color ? `border-color:${color};color:${color};` : ""}" title="${escapeHtml(st.title || st.label)}">${i + 1}. ${escapeHtml(label)}${rt ? ` · <span class="tnum">${escapeHtml(rt.text)}</span>` : ""}</button>`;
  }).join("");
  flow.querySelectorAll("[data-step]").forEach((b) => b.addEventListener("click", () => {
    const st = steps[Number(b.dataset.step)];
    if (st.kind !== "ui" && st.nodeIds.length) {
      state.bpSelectedNodeId = st.nodeIds[st.nodeIds.length - 1];
      if (state.activeTab === "flowmap") hooks.renderBlueprintBoard?.();
      else hooks.syncPageHighlight?.(state.bpSelectedNodeId);
    }
    if (st.tab === "source" && st.fileKey) { openSourceFile(st.fileKey, { lockedByUser: true, focusLine: st.line || 1 }); hooks.setTab?.("source"); }
    else hooks.setTab?.(st.tab);
  }));
}

export function clearResultPin() {
  state.resultPinned = false;
  state.pinnedMeta = null;
  state.userLockedFile = false;
  state.execPinnedAt = null;
  updatePipeline();
  state.lineFocus.exec = [];
  $("clear-result-pin-btn").classList.add("ov-hidden");
  renderSourceCodeViewer();
  renderSourceAccessBanner();
  if (!state.hoverPinned) {
    apiJson("/api/focus", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pinned: null }) }).catch(() => {});
  }
}

export function updateToastSettingsButtons() {
  document.querySelectorAll(".hover-mode-btn").forEach((b) => { b.style.borderColor = b.dataset.hoverMode === state.hoverMode ? "var(--accent)" : ""; });
  document.querySelectorAll(".hover-pos-btn").forEach((b) => { b.style.borderColor = b.dataset.hoverPos === state.hoverPosMode ? "var(--accent)" : ""; });
}

export function positionHoverToast(anchorRect, mouseEvent = null) {
  const toast = $("hover-toast");
  const tw = state.hoverPinned || state.hoverMode === "detailed" ? 430 : 310;
  toast.style.width = `${tw}px`;
  let left = 20, top = 20;
  if (state.hoverPosMode === "cursor" && mouseEvent) {
    left = mouseEvent.clientX + 14; top = mouseEvent.clientY + 14;
  } else if (anchorRect) {
    const leftPane = $("left-pane").getBoundingClientRect();
    if (anchorRect.width > leftPane.width * 0.68) { left = Math.max(12, anchorRect.left + 8); top = anchorRect.bottom + 8; }
    else { left = anchorRect.right + 10; top = anchorRect.top; }
    if (left + tw > window.innerWidth - 12) left = Math.max(12, anchorRect.left - tw - 10);
  }
  toast.style.left = `${Math.round(Math.max(12, Math.min(left, window.innerWidth - tw - 12)))}px`;
  toast.style.top = `${Math.round(Math.max(12, Math.min(top, window.innerHeight - 240)))}px`;
}

export function showHoverToast(meta, anchorRect, mouseEvent = null) {
  const toast = $("hover-toast");
  const roleCfg = ROLE_META[meta.role] || ROLE_META.container;
  $("toast-role-badge").textContent = getRoleBadge(meta.role);
  $("toast-role-badge").style.borderColor = roleCfg.accent;
  $("toast-role-badge").style.color = roleCfg.accent;
  $("toast-handler").textContent = meta.handler || meta.tag || "element";
  $("toast-est-badge").classList.toggle("ov-hidden", !meta.estimated);
  $("toast-tag").textContent = meta.tag || "";
  $("toast-source").textContent = meta.fileKey ? `${meta.fileKey}:${meta.line || 1}` : "-";
  $("toast-chain").textContent = meta.summary || "";

  const showDetailed = state.hoverPinned || state.hoverMode === "detailed";
  $("toast-compact-wrap").classList.toggle("ov-hidden", showDetailed);
  $("toast-detailed-wrap").classList.toggle("ov-hidden", !showDetailed);

  if (showDetailed) {
    const steps = meta.orderedSteps || [{ title: `${meta.tag || "DOM"} · ${meta.handler || "render"}`, fileKey: meta.fileKey, line: meta.line || 1 }];
    $("toast-ordered-steps").innerHTML = steps.map((st, idx) => {
      const safeLine = normalizeSafeInt(st.line, 1);
      return `
      <button class="w-full text-left p-2 rounded-lg border bg-sidebar text-xs ov-stack-1" data-toast-file="${escapeHtml(st.fileKey || "")}" data-toast-line="${safeLine}">
        <div class="flex justify-between font-mono text-11"><span>${idx + 1}. ${escapeHtml(st.title)}</span><span class="text-muted">${escapeHtml(st.fileKey ? `${st.fileKey.split("/").pop()}:${safeLine}` : "")}</span></div>
      </button>`;
    }).join("");
    $("toast-ordered-steps").querySelectorAll("[data-toast-file]").forEach((b) => {
      b.addEventListener("click", () => {
        if (b.dataset.toastFile) { openSourceFile(b.dataset.toastFile, { lockedByUser: true, focusLine: Number(b.dataset.toastLine) || 1 }); hooks.setTab?.("source"); }
      });
    });
  }

  if (meta.hint) { $("toast-hint-wrap").classList.remove("ov-hidden"); $("toast-hint").textContent = meta.hint; }
  else $("toast-hint-wrap").classList.add("ov-hidden");

  const fiberWrap = $("toast-fiber-wrap");
  const fiberBody = $("toast-fiber-body");
  if (fiberWrap && fiberBody) {
    const hasFiber = showDetailed && (meta.props || (Array.isArray(meta.hooks) && meta.hooks.length));
    fiberWrap.classList.toggle("ov-hidden", !hasFiber);
    if (hasFiber) {
      const parts = [];
      if (meta.props && Object.keys(meta.props).length) parts.push(`props: ${JSON.stringify(meta.props).slice(0, 260)}`);
      if (Array.isArray(meta.hooks) && meta.hooks.length) parts.push(`hooks: ${JSON.stringify(meta.hooks).slice(0, 220)}`);
      if (meta.rerendersPerSec >= 15) parts.push(t("toast.rerenderWarn", { rate: meta.rerendersPerSec }));
      fiberBody.textContent = parts.join("\n");
    }
  }
  $("toast-close-pin").classList.toggle("ov-hidden", !state.hoverPinned);

  toast.classList.remove("ov-hidden");
  positionHoverToast(anchorRect, mouseEvent);
}

export function unpinHoverToast() {
  state.hoverPinned = false;
  $("hover-toast").classList.add("ov-hidden");
  $("toast-close-pin").classList.add("ov-hidden");
  hooks.sendBridgeControl?.("ov:clear-highlight");
  hooks.clearBpForcedTimer?.();
  hooks.setBpHoveredDom?.(null);
  if (!state.resultPinned) {
    apiJson("/api/focus", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pinned: null }) }).catch(() => {});
  }
}
