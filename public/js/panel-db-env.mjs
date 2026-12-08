import { state, $, hooks, escapeHtml, normalizeSafeInt, highlightLine } from './state.mjs';
import { renderQueryDiagnosticsHtml } from './waterfall.mjs';
import { t } from './i18n.mjs';

export function renderEnvTab() {
  const vars = state.envData.variables || [];
  const diags = state.envData.envDiagnostics || [];
  $("badge-env").textContent = String(vars.length);
  $("env-files-label").textContent = (state.envData.envFilesDetected || []).join(", ") || t("env.noFiles");

  const diagSlot = $("env-diagnostics-slot");
  if (diagSlot) {
    if (diags.length) {
      diagSlot.innerHTML = diags.map((d) => {
        const col = d.severity === "error" ? "var(--error)" : "var(--warning)";
        const label = d.kind === "public-secret-exposure"
          ? t("env.diagPublicSecret")
          : d.kind === "server-env-in-client"
            ? t("env.diagClientEnv")
            : t("env.diagMissing");
        const jumpBtn = d.file
          ? `<button data-env-diag-file="${escapeHtml(d.file)}" data-env-diag-line="${normalizeSafeInt(d.line, 1)}" class="ov-ctrl ov-ctrl-sm shrink-0">${escapeHtml(t("logs.sourceLink"))}</button>`
          : "";
        return `
          <div class="p-2 rounded-lg border bg-card text-xs flex items-start justify-between gap-2" style="border-color:${col};">
            <div class="min-w-0 ov-stack-0-5">
              <div class="flex items-center gap-1-5 flex-wrap">
                <span class="ov-pill text-10" style="color:${col};border-color:${col};">${escapeHtml(label)}</span>
                <span class="font-mono font-semibold">${escapeHtml(d.key)}</span>
              </div>
              <div class="text-sub">${escapeHtml(d.summary)}</div>
            </div>
            ${jumpBtn}
          </div>`;
      }).join("");
      diagSlot.classList.remove("ov-hidden");
      diagSlot.querySelectorAll("[data-env-diag-file]").forEach((b) => {
        b.addEventListener("click", () => {
          hooks.openSourceFile?.(b.dataset.envDiagFile, { lockedByUser: true, focusLine: Number(b.dataset.envDiagLine) || 1 });
          hooks.setTab?.("source");
        });
      });
    } else {
      diagSlot.innerHTML = "";
      diagSlot.classList.add("ov-hidden");
    }
  }

  $("env-tbody").innerHTML = vars.map((v) => {
    const locs = (v.locations || []).slice(0, 3).map((l) => {
      const eln = normalizeSafeInt(l.line, 1);
      return `<button data-env-file="${escapeHtml(l.file)}" data-env-line="${eln}" class="ov-ctrl ov-ctrl-sm font-mono">${escapeHtml(l.file.split("/").pop())}:${eln}</button>`;
    }).join(" ") || `<span class="text-muted">-</span>`;
    const srcObjs = [...new Set((v.locations || []).map((l) => l.sourceObj).filter((s) => s && s !== "process.env"))];
    const srcBadge = srcObjs.length
      ? ` <span class="ov-pill text-10">${escapeHtml(srcObjs[0])}</span>`
      : "";
    const statusPill = v.observed
      ? `<span class="ov-pill text-success"><span class="ov-dot is-ok"></span>${escapeHtml(t("env.statusObserved"))}</span>`
      : v.configured
        ? `<span class="ov-pill text-accent">${escapeHtml(t("env.statusConfigured"))}</span>`
        : `<span class="ov-pill">${escapeHtml(t("env.statusCodeRef"))}</span>`;
    return `<tr>
      <td class="py-2 px-3 font-mono font-semibold">${escapeHtml(v.key)}${srcBadge}</td>
      <td class="py-2 px-3 font-mono text-sub">${escapeHtml(v.maskedValue)}</td>
      <td class="py-2 px-3 flex flex-wrap gap-1">${locs}</td>
      <td class="py-2 px-3">${statusPill}</td>
    </tr>`;
  }).join("") || `<tr><td colspan="4" class="p-4 text-center text-muted">${escapeHtml(t("env.empty"))}</td></tr>`;

  $("env-tbody").querySelectorAll("[data-env-file]").forEach((b) => {
    b.addEventListener("click", () => { hooks.openSourceFile?.(b.dataset.envFile, { lockedByUser: true, focusLine: Number(b.dataset.envLine) || 1 }); hooks.setTab?.("source"); });
  });
}

export function renderDbTab() {
  const conns = state.envData.dbConnections || [];
  $("db-connections").innerHTML = conns.map((c) => `
    <div class="p-2-5 rounded-lg border bg-sidebar text-xs ov-stack-1">
      <div class="flex items-center justify-between gap-2">
        <span class="font-semibold">${escapeHtml(c.name)}</span>
        <span class="ov-pill text-10">${escapeHtml(c.status)}</span>
      </div>
      <div class="font-mono text-code truncate">${escapeHtml(c.endpoint)}</div>
      <div class="text-11 text-muted">${escapeHtml(c.source)} · ${escapeHtml(c.poolerMode)}</div>
    </div>
  `).join("") || `<div class="p-3 rounded-lg border bg-sidebar text-xs text-muted">${escapeHtml(t("db.noConnections"))}</div>`;

  const txs = state.traces.transactions || [];
  const alerts = state.traces.raceAlerts || [];
  const remoteOps = state.traces.remoteDbOps || [];
  const qDiags = state.traces.queryDiagnostics || [];
  $("badge-db").textContent = String(txs.length + remoteOps.length);
  const qDiagSlot = $("db-query-diagnostics");
  if (qDiagSlot) {
    qDiagSlot.innerHTML = renderQueryDiagnosticsHtml(qDiags);
    qDiagSlot.classList.toggle("ov-hidden", !qDiags.length);
  }

  $("db-remote-summary").textContent = t("db.countUnit", { count: remoteOps.length });
  const remoteOverflow = remoteOps.length > 15
    ? `<div class="p-1-5 text-11 text-muted text-center">${escapeHtml(t("db.remoteOverflow", { count: remoteOps.length - 15 }))}</div>`
    : "";
  $("db-remote-list").innerHTML = (remoteOps.slice(-15).reverse().map((op) => `
    <div class="p-2 rounded border bg-card text-11 font-mono flex items-center justify-between gap-2">
      <div class="min-w-0 truncate">
        <span class="ov-pill text-10 ${op.mutating ? "text-warning" : "text-code"}">${escapeHtml(op.provider)} · ${escapeHtml(op.method)}</span>
        <span class="font-semibold ml-1">${escapeHtml(op.tableHint || op.route || op.url)}</span>
        <span class="text-muted ml-1">${escapeHtml(op.host || "")}</span>
      </div>
      <div class="shrink-0 flex items-center gap-1-5 text-sub tnum">
        <span>${op.mutating ? "WRITE" : "READ"}</span>
        <span>${op.status ?? "-"}</span>
        <span>${op.durationMs !== null ? `${op.durationMs}ms` : ""}</span>
      </div>
    </div>
  `).join("") + remoteOverflow) || `<div class="p-2-5 rounded-lg border bg-sidebar text-xs text-muted">${escapeHtml(t("db.remoteEmpty"))}</div>`;

  if (!txs.length && !alerts.length) {
    $("db-tx-tracker").innerHTML = remoteOps.length > 0
      ? `<div class="p-3 rounded-lg border bg-card text-xs font-semibold text-success" style="border-color:var(--success);">${escapeHtml(t("db.remoteSummaryBanner", { count: remoteOps.length }))}</div>`
      : `
      <div class="p-3 rounded-lg border bg-sidebar text-xs text-sub ov-stack-1">
        <div class="font-semibold text-ink">${escapeHtml(t("db.waitingTitle"))}</div>
        <div>${escapeHtml(t("db.waitingDesc"))}</div>
      </div>`;
    $("db-query-summary").textContent = t("db.countUnit", { count: 0 });
    $("db-query-list").innerHTML = "";
    $("db-diff-table-name").textContent = "";
    $("db-diff-box").innerHTML = `<div class="p-3 text-xs text-muted">${escapeHtml(t("db.diffEmpty"))}</div>`;
    return;
  }

  const lastAlert = alerts[alerts.length - 1];
  const hasObsLock = txs.some((tx) => tx.hasLock) || lastAlert?.hasObservedLock;
  const verdictBanner = lastAlert
    ? (lastAlert.lockStatus === "observed-db-lock"
        ? `<div class="p-2 rounded border bg-card text-xs font-semibold text-success" style="border-color:var(--success);">✓ ${escapeHtml(lastAlert.verdict)}</div>`
        : `<div class="p-2 rounded border bg-card text-xs font-semibold text-warning" style="border-color:var(--warning);">! ${escapeHtml(lastAlert.verdict)}${escapeHtml(t("db.overlapSuffix", { ms: lastAlert.overlapMs }))}</div>`)
    : `<div class="p-2 rounded border bg-card text-xs font-semibold text-success" style="border-color:var(--success);">${escapeHtml(t("db.txCountBanner", { count: txs.length }))}</div>`;

  const glossary = `<div class="flex flex-wrap gap-1-5 text-11 text-sub">
    <span class="ov-pill"><b>TX</b>: ${escapeHtml(t("db.glossaryTx"))}</span>
    <span class="ov-pill"><b>FOR UPDATE</b>: ${escapeHtml(t("db.glossaryLock"))}</span>
    <span class="ov-pill"><b>${escapeHtml(t("db.outsideLabel"))}</b>: ${escapeHtml(t("db.glossaryPost"))}</span>
  </div>`;

  const laneRows = [];
  for (const tx of txs.slice(-6).reverse()) {
    const total = Math.max(5, Math.round((tx.endMs - tx.startMs) * 10) / 10);
    const segs = tx.spans.map((sp) => {
      const left = Math.min(90, Math.round((sp.offsetMs / total) * 88));
      const w = Math.max(8, Math.round((Math.max(1, sp.durationMs) / total) * 88));
      const borderCol = sp.isOutsideTx ? "var(--muted)" : sp.hasLock ? "var(--warning)" : (sp.status === "error" || sp.status === "rollback") ? "var(--error)" : "var(--success)";
      return `<div class="absolute top-1 bottom-1 rounded px-1 flex items-center text-10 font-mono truncate border bg-card" style="left:${left}%;width:${w}%;border-color:${borderCol};color:${borderCol};">${escapeHtml(sp.op)}${sp.table ? " " + escapeHtml(sp.table) : ""}${sp.isOutsideTx ? escapeHtml(t("db.outsideTag")) : ""}</div>`;
    }).join("");
    laneRows.push(`
      <div class="ov-stack-1">
        <div class="flex justify-between text-11 font-mono"><span>TX ${escapeHtml(tx.txId.slice(0, 8))} · ${escapeHtml(tx.route || "-")}</span><span class="text-muted tnum">${escapeHtml(tx.status)} · ${total}ms</span></div>
        <div class="relative h-7 rounded border bg-deep overflow-hidden">${segs}</div>
        ${tx.lockCausalNote ? `<div class="text-11 text-sub">${escapeHtml(t("db.causal", { note: tx.lockCausalNote }))}</div>` : ""}
      </div>`);
  }

  $("db-tx-tracker").innerHTML = `<div class="p-3 rounded-lg border bg-sidebar ov-stack-2">${verdictBanner}${glossary}<div class="ov-stack-2">${laneRows.join("")}</div></div>`;

  const sqlList = txs.flatMap((tx) => tx.spans.filter((s) => s.sql)).slice(-12).reverse();
  $("db-query-summary").textContent = `${t("db.countUnit", { count: sqlList.length })}${hasObsLock ? t("db.lockObservedSuffix") : ""}`;
  $("db-query-list").innerHTML = sqlList.map((q) => `
    <div class="ov-code-block p-2" data-code-theme="${state.codeTheme}">
      <div class="flex justify-between text-11 text-muted pb-1"><span>${escapeHtml(q.op)}${q.table ? ` (${escapeHtml(q.table)})` : ""}${q.hasLock ? " [FOR UPDATE]" : ""}${q.isOutsideTx ? " [Post-Commit]" : ""}</span><span class="tnum">${q.durationMs}ms</span></div>
      <div>${highlightLine(q.sql, "sql")}</div>
    </div>
  `).join("");

  const latestWithDiff = [...txs].reverse().find((tx) => tx.beforeRows || tx.afterRows);
  if (latestWithDiff) {
    $("db-diff-table-name").textContent = latestWithDiff.route || latestWithDiff.txId;
    $("db-diff-box").innerHTML = `<div class="p-2-5 text-xs font-mono ov-stack-1">
      <div><span class="text-sub">Before:</span> ${escapeHtml(JSON.stringify(latestWithDiff.beforeRows))}</div>
      <div><span class="text-success">After:</span> ${escapeHtml(JSON.stringify(latestWithDiff.afterRows))}</div>
    </div>`;
  } else {
    $("db-diff-table-name").textContent = "";
    $("db-diff-box").innerHTML = `<div class="p-3 text-xs text-muted">${escapeHtml(t("db.diffEmpty"))}</div>`;
  }
}
