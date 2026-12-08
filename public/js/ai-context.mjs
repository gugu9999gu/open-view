import { state, apiJson, hooks } from './state.mjs';
import { t } from './i18n.mjs';

const MAX_AI_CONTEXT_BYTES = 8192;

export function redactAiContextText(input) {
  let out = String(input || '')
    .replace(/((?:Bearer|Basic)\s+)[A-Za-z0-9._\-+/=]{6,}/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED_JWT]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '•••@•••.••')
    .replace(/\b(?:01[016789]|02|0[3-9]\d)[-\s]?\d{3,4}[-\s]?\d{4}\b/g, '[REDACTED_PHONE]')
    .replace(
      /(["']?[A-Za-z0-9_.\-]*(?:pass|secret|token|auth|cookie|api[_-]?key|credential|jwt|session|ssn|card)[A-Za-z0-9_.\-]*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^&\s\r\n,}\]]+)/gi,
      '$1[REDACTED]'
    );

  if (new TextEncoder().encode(out).length > MAX_AI_CONTEXT_BYTES) {
    while (out.length > 0 && new TextEncoder().encode(out + '\n... [8KB 상한으로 생략됨]').length > MAX_AI_CONTEXT_BYTES) {
      out = out.slice(0, Math.max(0, out.length - 128));
    }
    out += '\n... [8KB 상한으로 생략됨]';
  }
  return out;
}

export function buildAiContextMarkdown({
  projectName = state.config?.projectName || 'project',
  route = state.currentRoute || '/',
  focus = state.pinnedMeta || state.lastHoverMeta || null,
  activeFile = state.activeSourceFile || '',
  lineFocus = state.lineFocus || null,
  execPath = state.execPath || [],
  issues = state.traces?.runtimeIssues || [],
  transactions = state.traces?.transactions || [],
  raceAlerts = state.traces?.raceAlerts || [],
  provenanceAlerts = state.traces?.provenanceAlerts || [],
} = {}) {
  const lines = [];
  lines.push(`# Open View Context — ${projectName}`);
  lines.push(`- Route: \`${route}\``);

  const file = focus?.fileKey || focus?.file || activeFile || '';
  const line = focus?.line || (lineFocus?.file === file ? (lineFocus.exec?.[0] || lineFocus.hover || 1) : 1);
  if (file) {
    lines.push(`- Focus Source: \`${file}:${line}\`${focus?.estimated ? ' (estimated)' : ''}`);
  }
  if (focus?.handler || focus?.tag) {
    lines.push(`- Element / Handler: \`${[focus.tag, focus.handler].filter(Boolean).join(' ')}\``);
  }

  if (Array.isArray(execPath) && execPath.length) {
    lines.push('');
    lines.push('## Execution Path');
    execPath.slice(0, 10).forEach((st, idx) => {
      const loc = st.fileKey ? ` (\`${st.fileKey}${st.line ? ':' + st.line : ''}\`)` : '';
      lines.push(`${idx + 1}. [${st.kind || 'step'}] ${st.label || ''}${loc}`);
    });
  }

  if (Array.isArray(issues) && issues.length) {
    lines.push('');
    lines.push('## Runtime Issues (OBSERVED)');
    issues.slice(-5).reverse().forEach((iss) => {
      lines.push(`- [${iss.severity || 'error'}] ${iss.title || 'Runtime error'}${iss.url ? ` (${iss.url})` : ''}`);
      if (iss.detail) lines.push(`  - Detail: ${String(iss.detail).slice(0, 240)}`);
    });
  }

  if (Array.isArray(transactions) && transactions.length) {
    const latestTx = transactions[transactions.length - 1];
    lines.push('');
    lines.push('## Latest DB Transaction (OBSERVED)');
    lines.push(`- txId: \`${latestTx.txId}\` · status: \`${latestTx.status}\` · lock: \`${latestTx.hasLock ? 'FOR UPDATE' : 'none'}\``);
    (latestTx.spans || []).slice(0, 10).forEach((sp) => {
      const sql = sp.sql ? ` \`${String(sp.sql).slice(0, 140)}\`` : '';
      lines.push(`  - ${sp.op}${sp.table ? ` [${sp.table}]` : ''} (${sp.durationMs ?? 0}ms${sp.isOutsideTx ? ', post-commit' : ''})${sql}`);
    });
  }

  if (Array.isArray(raceAlerts) && raceAlerts.length) {
    lines.push('');
    lines.push('## Concurrency / Race Alerts (OBSERVED)');
    raceAlerts.slice(-3).forEach((ra) => {
      lines.push(`- ${ra.method || ''} ${ra.route || ''}: ${ra.verdict || ra.lockStatus}`);
    });
  }

  if (Array.isArray(provenanceAlerts) && provenanceAlerts.length) {
    lines.push('');
    lines.push('## Data Provenance Alerts (OBSERVED)');
    provenanceAlerts.slice(-5).forEach((pa) => {
      lines.push(`- [${pa.kind}] ${pa.summary || ''}${pa.route ? ` (${pa.route})` : ''}`);
    });
  }

  return redactAiContextText(lines.join('\n'));
}

export async function copyAiContextToClipboard() {
  const md = buildAiContextMarkdown();
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(md);
      hooks.updatePipeline?.(undefined, t('ai.copied', { len: md.length }));
      return { ok: true, length: md.length, markdown: md };
    }
  } catch (_) {}
  hooks.updatePipeline?.(undefined, t('ai.noClipboard'));
  return { ok: false, length: md.length, markdown: md };
}

export async function openSourceInIde(file, line = 1, editor = 'auto') {
  if (!file) {
    hooks.updatePipeline?.(undefined, t('ai.ideNoFile'));
    return null;
  }
  try {
    const res = await apiJson('/api/ide-open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file, line, column: 1, editor }),
    });
    if (res?.uri && typeof document !== 'undefined') {
      const a = document.createElement('a');
      a.href = res.uri;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      hooks.updatePipeline?.(undefined, t('ai.ideOpened', { file: res.file, line: res.line, editor: res.editor }));
    }
    return res;
  } catch (err) {
    hooks.updatePipeline?.(undefined, t('ai.ideFail', { error: err.message }));
    return null;
  }
}
