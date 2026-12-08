import { escapeHtml } from './state.mjs';
import { t } from './i18n.mjs';

function getDiagMeta(kind) {
  if (kind === 'n-plus-one') return { label: t('wf.nPlusOne'), color: 'var(--warning)' };
  if (kind === 'duplicate-query') return { label: t('wf.duplicate'), color: 'var(--warning)' };
  if (kind === 'slow-query') return { label: t('wf.slow'), color: 'var(--error)' };
  return { label: kind || 'diagnostic', color: 'var(--warning)' };
}

const LANE_COLOR = {
  ui: '#38bdf8',
  http: '#2dd4bf',
  'server-fetch': '#818cf8',
  db: '#a78bfa',
};

export function renderQueryDiagnosticsHtml(diagnostics = []) {
  const list = Array.isArray(diagnostics) ? diagnostics : [];
  if (!list.length) return '';
  return `
    <div class="ov-stack-1-5">
      <div class="flex items-center justify-between text-xs">
        <span class="font-semibold">${escapeHtml(t('wf.diagTitle'))}</span>
        <span class="font-mono text-muted tnum">${escapeHtml(t('db.countUnit', { count: list.length }))}</span>
      </div>
      ${list.slice(-12).reverse().map((d) => {
        const meta = getDiagMeta(d.kind);
        return `
          <div class="p-2 rounded-lg border bg-card text-xs ov-stack-1" style="border-color:${meta.color};">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div class="flex items-center gap-1-5 min-w-0">
                <span class="ov-pill text-10" style="color:${meta.color};border-color:${meta.color};">${escapeHtml(meta.label)}</span>
                ${d.driver ? `<span class="ov-pill text-10 text-code">${escapeHtml(d.driver)}</span>` : ''}
                ${d.route ? `<span class="font-mono text-11 text-sub truncate">${escapeHtml(d.route)}</span>` : ''}
              </div>
              ${typeof d.totalDurationMs === 'number' ? `<span class="font-mono text-11 text-muted tnum">${d.totalDurationMs}ms</span>` : (typeof d.durationMs === 'number' ? `<span class="font-mono text-11 text-muted tnum">${d.durationMs}ms</span>` : '')}
            </div>
            <div class="text-ink">${escapeHtml(d.summary || '')}</div>
            ${d.sqlPreview ? `<div class="font-mono text-11 text-muted truncate">${escapeHtml(d.sqlPreview)}</div>` : ''}
          </div>`;
      }).join('')}
    </div>`;
}

export function renderWaterfallHtml(wf) {
  if (!wf || !Array.isArray(wf.lanes) || !wf.lanes.length) {
    return `<div class="p-2 text-11 text-muted">${escapeHtml(t('wf.empty'))}</div>`;
  }
  const total = Math.max(1, Number(wf.totalMs) || 1);
  const rows = wf.lanes.slice(0, 32).map((lane) => {
    const startPct = Math.max(0, Math.min(96, Math.round(((lane.startMs || 0) / total) * 1000) / 10));
    const widthPct = Math.max(2, Math.min(100 - startPct, Math.round((Math.max(0.2, lane.durationMs || 0) / total) * 1000) / 10));
    const color = lane.hasLock
      ? 'var(--warning)'
      : lane.status === 'error' || lane.status === 'rollback' || (typeof lane.status === 'number' && lane.status >= 500)
        ? 'var(--error)'
        : (LANE_COLOR[lane.kind] || 'var(--accent)');
    return `
      <div class="ov-stack-0-5">
        <div class="flex items-center justify-between gap-2 text-10 font-mono">
          <span class="truncate" style="max-width:72%;">${escapeHtml(lane.label || lane.kind)}</span>
          <span class="text-muted tnum shrink-0">+${lane.startMs ?? 0}ms · ${lane.durationMs ?? 0}ms</span>
        </div>
        <div class="relative rounded bg-deep border" style="height:10px;overflow:hidden;">
          <div style="position:absolute;top:0;bottom:0;left:${startPct}%;width:${widthPct}%;background:${color};opacity:0.85;border-radius:2px;"></div>
        </div>
      </div>`;
  }).join('');

  const diagBadges = (wf.diagnostics || []).length
    ? `<div class="flex flex-wrap gap-1 pt-1">${wf.diagnostics.map((d) => {
        const meta = getDiagMeta(d.kind);
        return `<span class="ov-pill text-10" style="color:${meta.color};border-color:${meta.color};">${escapeHtml(meta.label)}: ${escapeHtml(d.table || d.summary)}</span>`;
      }).join('')}</div>`
    : '';

  return `
    <div class="p-2 rounded border bg-sidebar text-11 ov-stack-1-5">
      <div class="flex items-center justify-between gap-2 font-mono">
        <span class="font-semibold">Waterfall · ${escapeHtml(wf.method || '')} ${escapeHtml(wf.route || '')}</span>
        <span class="text-muted tnum">${escapeHtml(t('wf.summary', { ms: wf.totalMs, count: wf.lanes.length }))}</span>
      </div>
      <div class="ov-stack-1">${rows}</div>
      ${diagBadges}
    </div>`;
}
