import { state, $, escapeHtml, apiJson, hooks } from './state.mjs';
import { t } from './i18n.mjs';

export function renderChaosBannerAndList() {
  const rules = state.chaosRules || [];
  const banner = $('chaos-active-banner');
  if (banner) {
    banner.classList.toggle('ov-hidden', !rules.length);
    if (rules.length) {
      banner.textContent = t('header.chaosActiveCount', { count: rules.length });
    }
  }
  const listEl = $('ov-chaos-rules-list');
  if (!listEl) return;
  if (!rules.length) {
    listEl.innerHTML = `<div class="text-11 text-muted">${escapeHtml(t('chaos.empty'))}</div>`;
    return;
  }
  listEl.innerHTML = rules.map((r) => `
    <div class="p-1-5 rounded border bg-sidebar text-11 font-mono flex items-center justify-between gap-1-5">
      <div class="min-w-0 truncate">
        <span class="text-warning">${escapeHtml(r.method)}</span> ${escapeHtml(r.pathPattern)}
        ${r.delayMs ? `· ${escapeHtml(t('chaos.delayUnit', { ms: r.delayMs }))}` : ''}
        ${r.status ? `· HTTP ${escapeHtml(r.status)}` : ''}
        <span class="text-muted">${escapeHtml(t('chaos.remaining', { count: r.remainingHits }))}</span>
      </div>
      <button data-del-chaos="${escapeHtml(r.id)}" class="ov-ctrl ov-ctrl-sm shrink-0">${escapeHtml(t('btn.delete'))}</button>
    </div>
  `).join('');
  listEl.querySelectorAll('[data-del-chaos]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        const res = await apiJson(`/api/chaos?id=${encodeURIComponent(b.dataset.delChaos)}`, { method: 'DELETE' });
        state.chaosRules = res.rules || [];
        renderChaosBannerAndList();
      } catch (_) {}
    });
  });
}

export async function refreshSessionsList() {
  try {
    const res = await apiJson('/api/sessions');
    state.savedSessions = res.sessions || [];
  } catch {
    state.savedSessions = [];
  }
  renderSessionsList();
}

export function renderSessionsList() {
  const wrap = $('ov-sessions-list');
  if (!wrap) return;
  const list = state.savedSessions || [];
  if (!list.length) {
    wrap.innerHTML = `<div class="text-11 text-muted">${escapeHtml(t('snap.sessionsEmpty'))}</div>`;
    return;
  }
  wrap.innerHTML = list.slice(0, 8).map((s) => `
    <div class="p-1-5 rounded border bg-sidebar text-11 flex items-center justify-between gap-1-5">
      <div class="min-w-0 truncate">
        <div class="font-semibold truncate">${escapeHtml(s.label)}</div>
        <div class="font-mono text-10 text-muted">${escapeHtml(String(s.createdAt || '').slice(0, 19).replace('T', ' '))} · SQL ${s.summary?.totalSqlCount ?? 0}</div>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <button data-diff-session="${escapeHtml(s.id)}" class="ov-ctrl ov-ctrl-sm">${escapeHtml(t('snap.compareLive'))}</button>
        <button data-del-session="${escapeHtml(s.id)}" class="ov-ctrl ov-ctrl-sm">×</button>
      </div>
    </div>
  `).join('');

  wrap.querySelectorAll('[data-diff-session]').forEach((b) => {
    b.addEventListener('click', async () => {
      const slot = $('ov-session-diff-slot');
      if (!slot) return;
      slot.innerHTML = `<div class="text-11 text-muted">${escapeHtml(t('snap.diffLoading'))}</div>`;
      try {
        const diff = await apiJson(`/api/sessions/diff?base=${encodeURIComponent(b.dataset.diffSession)}&target=live`);
        const rows = (diff.routeDiffs || []).slice(0, 8).map((r) => {
          const sqlDeltaStr = r.sqlDelta === 0 ? t('snap.sqlNoChange') : (r.sqlDelta < 0 ? t('snap.sqlReduced', { delta: r.sqlDelta, pct: r.sqlReductionPct }) : `+${r.sqlDelta}`);
          return `<div class="font-mono text-10 border-t pt-1">
            <div><b>${escapeHtml(r.method)} ${escapeHtml(r.routeKey)}</b></div>
            <div class="text-sub">SQL: ${r.baseSqlCount} → ${r.targetSqlCount} (${escapeHtml(sqlDeltaStr)}) · ${r.baseDurationMs}ms → ${r.targetDurationMs}ms</div>
          </div>`;
        }).join('') || `<div class="text-10 text-muted">${escapeHtml(t('snap.diffNoRoutes'))}</div>`;
        slot.innerHTML = `
          <div class="p-2 rounded border bg-sidebar ov-stack-1">
            <div class="text-11 font-semibold">${escapeHtml(t('snap.diffTitle', { label: diff.base.label }))}</div>
            <div class="text-10 text-sub">${escapeHtml(t('snap.diffIssues', { resolved: diff.resolvedIssues.length, added: diff.newIssues.length }))}</div>
            ${rows}
          </div>`;
      } catch (err) {
        slot.innerHTML = `<div class="text-11 text-error">${escapeHtml(t('snap.diffFail', { error: err.message }))}</div>`;
      }
    });
  });

  wrap.querySelectorAll('[data-del-session]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        const res = await apiJson(`/api/sessions?id=${encodeURIComponent(b.dataset.delSession)}`, { method: 'DELETE' });
        state.savedSessions = res.sessions || [];
        renderSessionsList();
      } catch (_) {}
    });
  });
}

export function initChaosAndSessionControls() {
  $('chaos-active-banner')?.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/chaos', { method: 'DELETE' });
      state.chaosRules = res.rules || [];
      renderChaosBannerAndList();
      hooks.updatePipeline?.(undefined, t('chaos.cleared'));
    } catch (_) {}
  });

  $('ov-chaos-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('ov-chaos-popover')?.classList.toggle('ov-hidden');
    renderChaosBannerAndList();
  });
  $('ov-chaos-close')?.addEventListener('click', () => $('ov-chaos-popover')?.classList.add('ov-hidden'));

  $('ov-chaos-add-btn')?.addEventListener('click', async () => {
    const method = $('chaos-method-input')?.value || 'ALL';
    const pathPattern = $('chaos-path-input')?.value?.trim() || '/api/*';
    const delayMs = Number($('chaos-delay-input')?.value || 0);
    const statusRaw = $('chaos-status-input')?.value || '';
    const maxHits = Number($('chaos-hits-input')?.value || 5);
    const status = statusRaw === 'abort' ? 'abort' : (statusRaw ? Number(statusRaw) : null);
    try {
      const res = await apiJson('/api/chaos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, pathPattern, delayMs, status, maxHits }),
      });
      state.chaosRules = res.rules || [];
      renderChaosBannerAndList();
      hooks.updatePipeline?.(undefined, t('chaos.added', { method, path: pathPattern }));
    } catch (err) {
      hooks.updatePipeline?.(undefined, t('chaos.addFail', { error: err.message }));
    }
  });

  $('ov-save-session-btn')?.addEventListener('click', async () => {
    const label = $('ov-session-label-input')?.value?.trim() || '';
    try {
      const res = await apiJson('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label }),
      });
      state.savedSessions = res.sessions || [];
      if ($('ov-session-label-input')) $('ov-session-label-input').value = '';
      if ($('ov-snap-status')) $('ov-snap-status').textContent = t('snap.savedOk', { label: res.session?.label || '' });
      renderSessionsList();
    } catch (err) {
      if ($('ov-snap-status')) $('ov-snap-status').textContent = t('snap.savedFail', { error: err.message });
    }
  });
}
