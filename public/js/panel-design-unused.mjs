import { state, $, hooks, escapeHtml, normalizeSafeInt } from './state.mjs';
import { t } from './i18n.mjs';

const UNUSED_KIND_KEY = { file: "unused.kind.file", component: "unused.kind.component", function: "unused.kind.function", class: "unused.kind.class" };

export function renderUnusedTab() {
  const U = state.graph?.unused;
  const items = U?.items || [];
  const checkCount = items.filter((u) => u.confidence === "check").length;
  $("badge-unused").textContent = String(U?.total ?? 0);
  $("unused-summary").textContent = U
    ? (checkCount ? t("unused.summaryCheck", { total: U.total, check: checkCount }) : t("unused.summary", { total: U.total }))
    : "-";
  const rank = (u) => (u.confidence === "check" ? 10 : 0) + ["function", "component", "class", "file"].indexOf(u.kind);
  const sorted = [...items].sort((a, b) => rank(a) - rank(b) || a.file.localeCompare(b.file) || a.line - b.line);
  const shown = sorted.slice(0, 300);
  $("unused-list").innerHTML = shown.length
    ? shown.map((u) => `<div class="p-2 rounded border bg-card text-xs flex items-start justify-between gap-2">
        <div class="ov-stack-1 min-w-0">
          <div class="flex items-center gap-1-5 flex-wrap">
            <span class="ov-pill text-10">${escapeHtml(UNUSED_KIND_KEY[u.kind] ? t(UNUSED_KIND_KEY[u.kind]) : u.kind)}</span>
            <span class="font-mono font-medium">${escapeHtml(u.name)}</span>
            ${u.exported ? `<span class="ov-pill text-10">${escapeHtml(t("unused.exported"))}</span>` : ""}
            ${u.confidence === "check" ? `<span class="ov-pill text-10" style="color:var(--warning);border-color:var(--warning);">${escapeHtml(t("unused.check"))}</span>` : ""}
          </div>
          <div class="text-11 text-sub">${escapeHtml(u.reason)}</div>
        </div>
        <button class="ov-ctrl ov-ctrl-sm font-mono shrink-0" data-unused-file="${escapeHtml(u.file)}" data-unused-line="${normalizeSafeInt(u.line, 1)}">${escapeHtml(u.file)}:${normalizeSafeInt(u.line, 1)}</button>
      </div>`).join("") + (sorted.length > shown.length ? `<div class="text-11 text-muted">${escapeHtml(t("unused.more", { count: sorted.length - shown.length }))}</div>` : "")
    : `<div class="text-11 text-muted p-2">${escapeHtml(U ? t("unused.noneFound") : t("unused.pending"))}</div>`;
  $("unused-list").querySelectorAll("[data-unused-file]").forEach((b) => b.addEventListener("click", () => {
    hooks.openSourceFile?.(b.dataset.unusedFile, { lockedByUser: true, focusLine: Number(b.dataset.unusedLine) || 1 });
    hooks.setTab?.("source");
  }));
  const limits = [t("unused.limit1"), t("unused.limit2"), t("unused.limit3")];
  $("unused-limits").innerHTML = limits.map((line) => `<div>· ${escapeHtml(line)}</div>`).join("");
}

// GitHub's language colours, so the bar reads the same as the repository page.
const LANG_COLORS = { TypeScript: "#3178c6", JavaScript: "#f1e05a", CSS: "#563d7c", SCSS: "#c6538c", Less: "#1d365d", HTML: "#e34c26", Vue: "#41b883", Svelte: "#ff3e00", Astro: "#ff5a03", Python: "#3572a5", Go: "#00add8", Rust: "#dea584", Java: "#b07219", Kotlin: "#a97bff", Swift: "#f05138", Ruby: "#701516", PHP: "#4f5d95", "C#": "#178600", C: "#555555", "C++": "#f34b7d", Dart: "#00b4ab", SQL: "#e38c00", Shell: "#89e051", PowerShell: "#012456" };
const SUPPORT_COLORS = {
  full: "var(--success)",
  device: "var(--success)",
  view: "var(--accent)",
  static: "var(--accent)",
  proxy: "var(--warning)",
  na: "var(--muted)",
  none: "var(--muted)",
};
const LANG_LEVEL = { TypeScript: "full", JavaScript: "full", HTML: "view", CSS: "view", SCSS: "view", Less: "view", Vue: "proxy", Svelte: "proxy", Astro: "proxy", Python: "proxy", Go: "proxy", Ruby: "proxy", PHP: "proxy", Java: "static", Kotlin: "static", "C#": "proxy", Rust: "proxy", SQL: "na", Shell: "na", PowerShell: "na", Swift: "static", Dart: "static", C: "none", "C++": "none" };

export function renderProjectTab() {
  const L = state.graph?.languages;
  const langs = L?.languages || [];
  const kb = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(b / 1024))}KB`);
  const pill = (lvKey) => {
    const color = SUPPORT_COLORS[lvKey] || "var(--muted)";
    return `<span class="ov-pill text-10 shrink-0" style="color:${color};border-color:${color};">${escapeHtml(t(`project.lv.${lvKey}`))}</span>`;
  };
  $("badge-langs").textContent = langs.length ? String(langs.length) : "-";
  $("lang-total").textContent = L
    ? t("project.totalFiles", {
        files: langs.reduce((n, l) => n + l.files, 0),
        size: kb(L.totalBytes),
        trunc: L.truncated ? t("project.truncated") : "",
      })
    : "-";
  $("lang-bar").innerHTML = langs.map((l) => `<span title="${escapeHtml(l.name)} ${l.percent}%" style="width:${l.percent}%;background:${LANG_COLORS[l.name] || "#8b8b8b"};"></span>`).join("");
  $("lang-list").innerHTML = langs.length
    ? langs.map((l) => `<div class="flex items-center gap-2 text-xs">
        <span class="shrink-0" style="width:8px;height:8px;border-radius:2px;background:${LANG_COLORS[l.name] || "#8b8b8b"};"></span>
        <span class="font-medium">${escapeHtml(l.name)}</span>
        <span class="font-mono tnum">${l.percent}%</span>
        <span class="text-muted tnum">${escapeHtml(t("project.fileCount", { files: l.files }))}</span>
        ${pill(LANG_LEVEL[l.name] || "proxy")}
      </div>`).join("")
    : `<div class="text-11 text-muted">${escapeHtml(L ? t("project.noFiles") : t("unused.pending"))}</div>`;
  const matrix = [
    { name: "TypeScript · JavaScript (JSX/TSX)", level: "full", detail: t("project.m1") },
    { name: "DB / ORM (PostgreSQL · Prisma · MySQL · SQLite · Redis · MongoDB · Neon)", level: "full", detail: t("project.m2") },
    { name: "React Native · Expo", level: "device", detail: t("project.mRn") },
    { name: "Flutter (Dart)", level: "device", detail: t("project.mFlutter") },
    { name: "Android Native (Kotlin/Java) · Capacitor / Ionic", level: "device", detail: t("project.mAndroid") },
    { name: "iOS Native (Swift / SwiftUI)", level: "static", detail: t("project.mIos") },
    { name: "HTML · CSS · SCSS", level: "view", detail: t("project.m3") },
    { name: "Vue · Svelte · Astro", level: "proxy", detail: t("project.m4") },
    { name: "Python · Go · Ruby · PHP · C#", level: "proxy", detail: t("project.m5") },
    { name: t("project.m6Name"), level: "none", detail: t("project.m6") },
  ];
  $("support-list").innerHTML = matrix.map((s) => `<div class="p-2 rounded border bg-card text-xs ov-stack-1">
      <div class="flex items-center justify-between gap-2"><span class="font-medium">${escapeHtml(s.name)}</span>${pill(s.level)}</div>
      <div class="text-11 text-sub">${escapeHtml(s.detail)}</div>
    </div>`).join("");
}

const DS_KIND_KEY = { calendar: "design.kind.calendar", card: "design.kind.card", filter: "design.kind.filter", table: "design.kind.table", badge: "design.kind.badge", modal: "design.kind.modal" };
function dsKindLabel(k) { return DS_KIND_KEY[k] ? t(DS_KIND_KEY[k]) : k; }
export function buildDesignSrcdoc(rawHtml) {
  const safe = String(rawHtml || "");
  // Captured images are the ones the live preview already shows: relative paths load through the local proxy, the rest over https.
  const app = /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(state.proxyOrigin || "") ? state.proxyOrigin : "";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: https:${app ? ` ${app}` : ""};">${app ? `<base href="${app}/">` : ""}<style>html,body{margin:0;padding:10px;background:#ffffff;color:#0f172a;font-family:system-ui,-apple-system,"Malgun Gothic",sans-serif;overflow:hidden;}</style></head><body>${safe}</body></html>`;
}

export function renderDesignTab() {
  const D = state.designData;
  const items = D?.items || [];
  const sum = D?.summary || { total: 0, shared: 0, duplicates: 0, unique: 0, liveCaptured: 0, stylingStack: {} };
  $("badge-design").textContent = String(items.length);

  const stacks = [];
  if (sum.stylingStack?.tailwind) stacks.push("Tailwind");
  if (sum.stylingStack?.cssModules) stacks.push("CSS Module");
  if (sum.stylingStack?.globalCss) stacks.push("Global CSS");
  if (sum.stylingStack?.inline) stacks.push("Inline");

  $("ds-summary").innerHTML = [
    `<div class="ds-stat"><small>${escapeHtml(t("design.statTotal", { live: sum.liveCaptured || 0 }))}</small><b class="tnum">${sum.total || 0}</b></div>`,
    `<div class="ds-stat"><small>${escapeHtml(t("design.statShared"))}</small><b class="tnum" style="color:var(--success);">${sum.shared || 0}</b></div>`,
    `<div class="ds-stat"><small>${escapeHtml(t("design.statDup"))}</small><b class="tnum" style="color:${sum.duplicates ? "var(--warning)" : "var(--ink)"};">${sum.duplicates || 0}</b></div>`,
    `<div class="ds-stat"><small>${escapeHtml(t("design.statStack"))}</small><b style="font-size:12px;">${escapeHtml(stacks.join(" · ") || t("design.stackWaiting"))}</b></div>`,
  ].join("");

  $("ds-guard-note").textContent = sum.guardNote || "";

  document.querySelectorAll(".ds-reuse-btn").forEach((b) => {
    const on = b.dataset.dsReuse === state.dsReuseFilter;
    b.style.borderColor = on ? "var(--accent)" : "";
    b.style.color = on ? "var(--accent)" : "";
  });
  document.querySelectorAll(".ds-kind-btn").forEach((b) => {
    const on = b.dataset.dsKind === state.dsKindFilter;
    b.style.borderColor = on ? "var(--accent)" : "";
    b.style.color = on ? "var(--accent)" : "";
  });
  document.querySelectorAll(".ds-style-btn").forEach((b) => {
    const on = b.dataset.dsStyle === state.dsStyleFilter;
    b.style.borderColor = on ? "var(--accent)" : "";
    b.style.color = on ? "var(--accent)" : "";
  });

  const q = state.dsSearch.trim().toLowerCase();
  const filtered = items.filter((it) => {
    if (state.dsReuseFilter !== "all") {
      if (state.dsReuseFilter === "shared" && it.reuseStatus !== "shared" && it.reuseStatus !== "shared-wrapper") return false;
      else if (state.dsReuseFilter !== "shared" && it.reuseStatus !== state.dsReuseFilter) return false;
    }
    if (state.dsKindFilter !== "all" && it.kind !== state.dsKindFilter) return false;
    if (state.dsStyleFilter !== "all" && !(it.styleTags || []).includes(state.dsStyleFilter)) return false;
    if (q) {
      const hay = [it.name, it.file, it.styleDetail, ...(it.pages || []), ...(it.styleTags || [])].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // Side-by-side duplicate comparison panel
  const cmpSlot = $("ds-compare-slot");
  const cmpItem = state.dsCompareItemId ? items.find((x) => x.id === state.dsCompareItemId) : null;
  const cmpPair = cmpItem?.pairId ? items.find((x) => x.id === cmpItem.pairId) : null;
  if (cmpItem && cmpPair) {
    const renderCol = (el) => `<div class="p-2 rounded border bg-card ov-stack-1-5 text-xs">
        <div class="flex items-center justify-between gap-2"><span class="font-semibold">${escapeHtml(el.name)}</span><span class="ds-style-tag">${escapeHtml((el.styleTags || []).join(" + "))}</span></div>
        <div class="ds-preview-wrap">${el.previewHtml ? `<iframe sandbox="" srcdoc="${escapeHtml(buildDesignSrcdoc(el.previewHtml))}"></iframe>` : `<div class="ds-preview-static"><b>${escapeHtml(el.name)}</b><span>${escapeHtml(t("design.staticPreviewHint"))}</span></div>`}</div>
        <div class="font-mono text-11 text-sub">${escapeHtml(el.file)}:${normalizeSafeInt(el.line, 1)}</div>
        <div class="text-11 text-muted">${escapeHtml(el.styleDetail || "")}</div>
        <div class="text-11 text-muted">${escapeHtml(t("design.pageLabel", { pages: (el.pages || []).join(", ") || "-" }))}</div>
      </div>`;
    cmpSlot.innerHTML = `<div class="ds-compare-box text-xs">
      <div class="flex items-center justify-between gap-2">
        <span class="font-semibold" style="color:var(--warning);">${escapeHtml(t("design.compareTitle", { sim: cmpItem.similarity || 80 }))}</span>
        <button id="ds-compare-close" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t("btn.close"))}</button>
      </div>
      <div class="ds-compare-cols">${renderCol(cmpItem)}${renderCol(cmpPair)}</div>
      <div class="text-11 text-sub">${escapeHtml(cmpItem.comparisonHint || "")}${escapeHtml(t("design.compareTip"))}</div>
    </div>`;
    $("ds-compare-close")?.addEventListener("click", () => { state.dsCompareItemId = null; renderDesignTab(); });
  } else {
    cmpSlot.innerHTML = "";
  }

  $("ds-grid").innerHTML = filtered.length
    ? filtered.map((it) => {
        const clsBadge = it.reuseStatus === "duplicate" ? "is-dup" : (it.reuseStatus === "shared" || it.reuseStatus === "shared-wrapper") ? "is-shared" : "is-unique";
        const preview = it.previewHtml
          ? `<iframe sandbox="" srcdoc="${escapeHtml(buildDesignSrcdoc(it.previewHtml))}"></iframe>`
          : `<div class="ds-preview-static"><b style="color:#0f172a;">${escapeHtml(it.name)}</b><span>${escapeHtml(t("design.cardPreviewHint", { kind: dsKindLabel(it.kind) }))}</span></div>`;
        const styleChips = (it.styleTags || []).map((tag) => `<span class="ds-style-tag">${escapeHtml(tag)}</span>`).join("");
        const isHl = state.dsActiveHighlightId === it.id;
        return `<article class="ds-card text-xs">
          <div class="ds-preview-wrap">${preview}</div>
          <div class="flex items-center justify-between gap-1-5 flex-wrap">
            <span class="font-semibold truncate">${escapeHtml(it.name)}</span>
            <span class="ov-pill text-10">${escapeHtml(dsKindLabel(it.kind))}</span>
          </div>
          <div class="ds-chip-row">
            <span class="ds-badge ${clsBadge}">${escapeHtml(it.reuseLabel || t("design.reuseUnique"))}</span>
            ${styleChips}
          </div>
          <div class="font-mono text-11 text-sub truncate" title="${escapeHtml(it.styleDetail || "")}">${escapeHtml(it.file || "-")}:${normalizeSafeInt(it.line, 1)}</div>
          <div class="text-11 text-muted truncate">${escapeHtml(t("design.styleLine", { detail: it.styleDetail || "-" }))}</div>
          <div class="text-11 text-muted truncate">${escapeHtml(t("design.pageLabel", { pages: (it.pages || []).join(", ") || t("design.staticScan") }))}</div>
          <div class="flex items-center gap-1-5 mt-1">
            <button class="ov-ctrl ov-ctrl-sm flex-1" data-ds-hl="${escapeHtml(it.id)}" style="${isHl ? "border-color:var(--warning);color:var(--warning);" : ""}">${escapeHtml(isHl ? t("design.unhighlight") : t("design.highlight"))}</button>
            ${it.pairId ? `<button class="ov-ctrl ov-ctrl-sm flex-1" data-ds-cmp="${escapeHtml(it.id)}">${escapeHtml(t("design.compare"))}</button>` : ""}
            <button class="ov-ctrl ov-ctrl-sm flex-1" data-ds-src="${escapeHtml(it.file || "")}" data-ds-line="${normalizeSafeInt(it.line, 1)}">${escapeHtml(t("design.viewSource"))}</button>
          </div>
        </article>`;
      }).join("")
    : `<div class="p-4 text-xs text-muted text-center" style="grid-column:1/-1;">${escapeHtml(D ? t("design.emptyFiltered") : t("design.emptyScanning"))}</div>`;

  $("ds-grid").querySelectorAll("[data-ds-hl]").forEach((b) => b.addEventListener("click", () => {
    const item = items.find((x) => x.id === b.dataset.dsHl);
    if (!item) return;
    if (state.dsActiveHighlightId === item.id) {
      state.dsActiveHighlightId = null;
      hooks.postToProxyFrames?.("ds:clear-highlight", {});
      renderDesignTab();
      return;
    }
    state.dsActiveHighlightId = item.id;
    hooks.postToProxyFrames?.("ds:highlight", { target: { dsId: item.dsId || null, ovSrc: item.file ? `${item.file}:${item.line}` : null } });
    renderDesignTab();
  }));

  $("ds-grid").querySelectorAll("[data-ds-cmp]").forEach((b) => b.addEventListener("click", () => {
    state.dsCompareItemId = b.dataset.dsCmp;
    renderDesignTab();
  }));

  $("ds-grid").querySelectorAll("[data-ds-src]").forEach((b) => b.addEventListener("click", () => {
    const f = b.dataset.dsSrc;
    if (!f || f.includes("(런타임 캡처)")) return;
    hooks.openSourceFile?.(f, { lockedByUser: true, focusLine: Number(b.dataset.dsLine) || 1 });
    hooks.setTab?.("source");
  }));

  const sheets = D?.stylesheets || [];
  $("ds-stylesheets").innerHTML = sheets.length
    ? `<div class="text-xs font-semibold pt-2">${escapeHtml(t("design.stylesheetsTitle", { count: sheets.length }))}</div>` +
      sheets.slice(0, 12).map((s) => `<div class="p-2 rounded border bg-card text-11 font-mono flex items-center justify-between gap-2">
        <span class="truncate">${escapeHtml(s.path)}</span>
        <span class="text-muted shrink-0">${escapeHtml(t("design.stylesheetMeta", { kind: s.kind, lines: s.lineCount || 0, vars: s.varCount || 0 }))}</span>
      </div>`).join("")
    : "";
}
