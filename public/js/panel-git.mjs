// Header git badge + branch/worktree switcher popover.
import { state, $, hooks, apiJson, applyConfig, escapeHtml } from "./state.mjs";
import { t } from "./i18n.mjs";

const portOf = (u) => { try { return new URL(u).port || ""; } catch { return ""; } };
const baseName = (p) => String(p || "").split(/[\\/]/).filter(Boolean).pop() || "";

export function renderGitHeaderBadge() {
  const g = state.config?.git;
  const btn = $("ov-git-btn");
  if (!btn) return;
  btn.classList.toggle("ov-hidden", !g?.isGitRepo);
  if (!g?.isGitRepo) return;
  $("ov-git-branch-label").textContent = g.detached ? `(${g.shortHead || "HEAD"})` : (g.branch || "-");
  const wt = $("ov-git-wt-badge");
  // The worktree pill only adds information when there are several worktrees.
  wt.classList.toggle("ov-hidden", !(g.worktreeCount > 1));
  wt.textContent = g.worktreeName || "";
  const dot = $("ov-git-dirty-dot");
  const isDirtyOrUnknown = Boolean(g.dirtyUnknown || g.dirtyCount === null || g.dirtyCount > 0);
  dot.classList.toggle("ov-hidden", !isDirtyOrUnknown);
  dot.title = g.dirtyUnknown || g.dirtyCount === null ? t("git.dirtyUnknown") : t("git.dirty", { count: g.dirtyCount || 0 });
}

export async function refreshGitWorkspace({ refresh = false } = {}) {
  try {
    state.gitData = await apiJson(`/api/git${refresh ? "?refresh=1" : ""}`);
  } catch (err) {
    state.gitData = null;
    $("ov-git-status").textContent = t("git.errOther", { error: err.message });
  }
  renderGitPopover();
  return state.gitData;
}

function renderCurrent(g) {
  const cur = g.current || {};
  const md = g.managedDev;
  const isUnknown = Boolean(cur.dirtyUnknown || cur.dirtyCount === null);
  const dirty = isUnknown ? t("git.dirtyUnknown") : cur.dirtyCount ? t("git.dirty", { count: cur.dirtyCount }) : t("git.clean");
  $("ov-git-current").innerHTML = `
    <div class="text-sub">${escapeHtml(t("git.current"))}</div>
    <div class="font-mono"><strong>${escapeHtml(cur.detached ? t("git.detached") : cur.branch || "-")}</strong> · ${escapeHtml(cur.shortHead || "-")} · ${escapeHtml(cur.worktreeName || "")}</div>
    <div class="${isUnknown || cur.dirtyCount ? "text-warning" : "text-muted"}">${escapeHtml(dirty)}</div>
    <div class="text-muted font-mono">${escapeHtml(md?.running ? t("git.devManaged", { url: md.targetUrl || "-" }) : t("git.devNone"))}</div>`;
}

function renderWorktrees(g) {
  const list = (g.worktrees || []).filter((w) => !w.bare);
  $("ov-git-worktrees-title").textContent = t("git.worktrees", { count: list.length });
  $("ov-git-worktrees-list").innerHTML = list.map((w) => {
    const port = portOf(w.runningDev?.targetUrl);
    const action = w.isCurrent
      ? `<span class="ov-pill text-accent">${escapeHtml(t("git.active"))}</span>`
      : `<button type="button" class="ov-ctrl ov-ctrl-sm shrink-0" data-git-worktree="${escapeHtml(w.realPath)}" ${w.prunable ? "disabled" : ""}>${escapeHtml(t("git.switchServer"))}</button>`;
    return `<div class="ov-git-row">
      <div class="min-w-0">
        <div class="font-mono truncate"><strong>${escapeHtml(w.branch || `(${w.shortHead || "HEAD"})`)}</strong></div>
        <div class="text-muted truncate" title="${escapeHtml(w.realPath)}">${escapeHtml(w.name)} · ${escapeHtml(w.shortHead || "-")}
          ${w.dirtyCount ? `<span class="text-warning">· ${escapeHtml(t("git.dirty", { count: w.dirtyCount }))}</span>` : ""}
          ${port ? `<span class="text-success">· ${escapeHtml(t("git.running", { port }))}</span>` : ""}</div>
      </div>${action}</div>`;
  }).join("");
}

function renderBranches(g) {
  const q = String($("ov-git-branch-search")?.value || "").trim().toLowerCase();
  const all = g.branches || [];
  const shown = all.filter((b) => !q || b.name.toLowerCase().includes(q));
  $("ov-git-branches-title").textContent = t("git.branches", { count: all.length });
  $("ov-git-branches-list").innerHTML = shown.length ? shown.map((b) => {
    const elsewhere = b.worktreePath && !b.isCurrent;
    const action = b.isCurrent
      ? `<span class="ov-pill text-accent">${escapeHtml(t("git.active"))}</span>`
      : `<button type="button" class="ov-ctrl ov-ctrl-sm shrink-0" data-git-branch="${escapeHtml(b.name)}">${escapeHtml(t("git.switch"))}</button>`;
    return `<div class="ov-git-row">
      <div class="min-w-0">
        <div class="font-mono truncate"><strong>${escapeHtml(b.name)}</strong> <span class="text-muted">${escapeHtml(b.shortHead || "")}</span></div>
        <div class="text-muted truncate" title="${escapeHtml(b.subject || "")}">${elsewhere ? `<span class="ov-git-wt-pill">${escapeHtml(t("git.inWorktree", { name: baseName(b.worktreePath) }))}</span> ` : ""}${escapeHtml(b.subject || "")}</div>
      </div>${action}</div>`;
  }).join("") : `<div class="text-muted">${escapeHtml(t("git.empty"))}</div>`;
}

export function renderGitPopover() {
  const g = state.gitData;
  if (!$("ov-git-popover")) return;
  if (!g) { $("ov-git-current").textContent = t("git.loading"); return; }
  if (!g.isGitRepo) { $("ov-git-current").textContent = t("git.noRepo"); return; }
  renderCurrent(g);
  renderWorktrees(g);
  renderBranches(g);
}

function devNoteText(note) {
  if (!note) return "";
  if (note === "started" || note === "restarted") return t("git.devStarted");
  if (note === "attached") return t("git.devAttached");
  if (note === "no-dev-script") return t("git.devNoScript");
  if (note.startsWith("start-failed")) return t("git.devFailed", { error: note.replace(/^start-failed:\s*/, "") });
  return "";
}

async function requestSwitch(body, label) {
  const status = $("ov-git-status");
  status.textContent = t("git.switching");
  const targetUrl = $("ov-git-target-input").value.trim();
  try {
    const res = await apiJson("/api/git/switch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, restartDev: $("ov-git-restart-dev").checked, ...(targetUrl ? { targetUrl } : {}) }),
    });
    const note = devNoteText(res.devNote);
    status.textContent = `${t("git.switched", { name: label })}${note ? ` · ${note}` : ""}`;
    await onGitSwitched(res);
  } catch (err) {
    status.textContent = err.code === "DIRTY_WORKTREE" ? t("git.errDirty") : t("git.errOther", { error: err.message });
  }
}

export async function onGitSwitched(msg) {
  if (msg?.git) state.gitData = { ...msg.git };
  if (msg?.config) applyConfig(msg.config);
  hooks.updateModeChrome?.();
  renderGitHeaderBadge();
  renderGitPopover();
  state.sourceCache?.clear?.();
  state.activeSourceFile = null;
  await hooks.loadLiveData?.(true);
  if (state.config?.proxyRunning && state.config?.proxyUrl) hooks.loadActiveProxyFrames?.({ includeHiddenSecondary: true });
}

export function initGitControls() {
  const pop = $("ov-git-popover");
  if (!pop) return;
  $("ov-git-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    pop.classList.toggle("ov-hidden");
    if (!pop.classList.contains("ov-hidden")) refreshGitWorkspace({ refresh: true });
  });
  $("ov-git-close").addEventListener("click", () => pop.classList.add("ov-hidden"));
  $("ov-git-branch-search").addEventListener("input", () => { if (state.gitData?.isGitRepo) renderBranches(state.gitData); });
  pop.addEventListener("click", (e) => {
    const wtBtn = e.target.closest("[data-git-worktree]");
    if (wtBtn) {
      const p = wtBtn.getAttribute("data-git-worktree");
      requestSwitch({ mode: "worktree", worktreePath: p }, baseName(p));
      return;
    }
    const brBtn = e.target.closest("[data-git-branch]");
    if (brBtn) {
      const name = brBtn.getAttribute("data-git-branch");
      requestSwitch({ mode: "checkout", branch: name }, name);
    }
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#ov-git-popover") && !e.target.closest("#ov-git-btn")) pop.classList.add("ov-hidden");
  });
}
