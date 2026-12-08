import { callOpenViewTool, redactValueDeep } from './mcp-stdio.mjs';

const TOPIC_TO_TOOL = {
  status: 'get_studio_status',
  issues: 'get_runtime_issues',
  pinned: 'get_pinned_element',
  focus: 'get_pinned_element',
  traces: 'get_recent_traces',
  db: 'get_db_transactions',
  race: 'get_race_alerts',
  races: 'get_race_alerts',
  provenance: 'get_provenance_findings',
  unused: 'get_unused_code',
  design: 'get_design_duplicates',
};

export async function runInspectCli({ projectRoot = process.cwd(), topic = 'status', asJson = false, studioOverride = null } = {}) {
  const key = String(topic || 'status').toLowerCase();
  const tool = TOPIC_TO_TOOL[key];
  if (!tool) {
    throw new Error(`Unknown --inspect topic "${topic}". Choose one of: ${Object.keys(TOPIC_TO_TOOL).join(', ')}`);
  }
  const result = redactValueDeep(await callOpenViewTool(tool, {}, { projectRoot, studioOverride }));
  if (asJson) {
    return JSON.stringify(result, null, 2);
  }
  const lines = [`Open View Inspect (${key}) — ${result.studioRunning ? 'LIVE STUDIO' : 'STATIC FALLBACK'}`];
  if (result.hint) lines.push(result.hint);
  if (result.counts) lines.push(`Counts: ${JSON.stringify(result.counts)}`);
  if (Array.isArray(result.items)) {
    lines.push(`Items (${result.items.length}):`);
    for (const it of result.items.slice(0, 15)) {
      const label = it.title || it.summary || it.name || `${it.method || ''} ${it.path || it.route || it.txId || ''}`.trim();
      const loc = it.file ? ` (${it.file}:${it.line || 1})` : '';
      lines.push(`  - [${it.basis || it.severity || it.status || key}] ${label}${loc}`);
    }
  } else if (result.pinned) {
    lines.push(`Pinned: ${result.pinned.tag || 'element'} ${result.pinned.summary || ''} (${result.pinned.file || '-'}:${result.pinned.line || 1})`);
  }
  return lines.join('\n');
}
