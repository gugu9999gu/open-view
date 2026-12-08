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
  mobile: 'get_mobile_status',
  devices: 'get_mobile_devices',
  screen: 'get_mobile_ui_tree',
  'mobile-logs': 'get_mobile_logs',
  flow: 'get_page_flow',
  'flow-issues': 'get_flow_findings',
  access: 'get_page_access',
  live: 'get_live_activity',
  watches: 'get_live_watches',
  git: 'get_git_workspace',
};

const at = (ev) => `${ev.file || '-'}:${ev.line || 1}`;

function formatTopic(key, result, lines) {
  if (key === 'flow') {
    const c = result.counts || {};
    lines.push(`Pages: ${c.pages ?? 0} · Hubs: ${c.hubs ?? 0} · Edges: ${c.edges ?? 0} · Findings: ${c.findings ?? 0} (lens ${result.lens})`);
    lines.push(`Roles: ${(result.roles || []).join(', ') || '-'}`);
    if ((result.findingCounts || []).length) lines.push(`Findings: ${result.findingCounts.map((f) => `${f.kind}=${f.count}`).join(', ')}`);
    for (const pg of (result.pages || []).slice(0, 30)) {
      const acc = pg.access.level === 'role' ? `role:${pg.access.roles.join(',')}` : pg.access.level;
      lines.push(`  - ${pg.pattern} [${acc}]${pg.issues.length ? ' ' + pg.issues.join(',') : ''} (${at(pg)})`);
    }
    return true;
  }
  if (key === 'flow-issues') {
    lines.push(`Findings (${result.total ?? 0}): ${(result.summary || []).map((f) => `${f.kind}=${f.count}`).join(', ') || 'none'}`);
    for (const f of result.items || []) {
      const where = (f.evidence || []).slice(0, 3).map(at).join(', ') || '-';
      lines.push(`  - [${f.severity}/${f.basis}] ${f.kind} ${(f.pages || []).join(', ')}${f.target ? ' -> ' + f.target : ''} (${where})`);
    }
    return true;
  }
  if (key === 'access') {
    if (!result.found) {
      lines.push(`Pages: ${(result.candidates || []).join(', ') || '-'}`);
      return true;
    }
    const a = result.access;
    lines.push(`Page: ${result.page.pattern} (${at(result.page)})`);
    lines.push(`Access: ${a.level}${a.roles.length ? ' roles=' + a.roles.join(',') : ''} confidence=${a.confidence} lens(${result.lens})=${result.lensStatus || '-'}`);
    for (const ev of a.evidence) lines.push(`  - guard ${ev.kind || '-'} at ${ev.at} (${ev.confidence || '-'})`);
    for (const o of (result.observedAccess || []).slice(-10)) lines.push(`  - observed ${o.persona || 'unlabeled'} -> ${o.status ?? '-'}`);
    return true;
  }
  if (key === 'live') {
    const l = result.live;
    lines.push(l ? `FPS: ${l.fps ?? '-'} · Throttle: L${l.level ?? 0} · Overhead: ${l.overheadMs ?? '-'}ms · Dropped: ${JSON.stringify(l.dropped || {})}` : 'No live data yet.');
    for (const src of (result.sources || []).slice(0, 10)) lines.push(`  - source [${src.type || '-'}] ${src.label || src.id} ${src.hz ?? '-'}Hz`);
    for (const f of result.fns || []) lines.push(`  - fn ${f.name || '-'} ${f.calls} calls (${f.file ? at(f) : f.mode})`);
    return true;
  }
  if (key === 'watches') {
    lines.push(`Watches (${result.total ?? 0}):`);
    for (const w of result.watches || []) {
      lines.push(`  - ${w.name} [${w.shape?.kind || '-'}] = ${JSON.stringify(w.value).slice(0, 160)}`);
    }
    return true;
  }
  if (key === 'git') {
    if (!result.isGitRepo) {
      lines.push('Not a git repository.');
      return true;
    }
    const c = result.current || {};
    const d = c.dirty || {};
    lines.push(`Branch: ${c.detached ? `(detached ${c.shortHead})` : c.branch} @ ${c.shortHead || '-'} · Worktree: ${c.worktreeName} (${c.worktreePath})`);
    lines.push(`Dirty: ${c.dirtyCount ?? 0} (staged ${d.staged ?? 0}, modified ${d.modified ?? 0}, untracked ${d.untracked ?? 0})`);
    if (result.managedDev?.running) lines.push(`Managed dev server: ${result.managedDev.targetUrl} (pid ${result.managedDev.pid})`);
    lines.push(`Worktrees (${(result.worktrees || []).length}):`);
    for (const w of result.worktrees || []) {
      const flags = [w.isCurrent && 'current', w.isMain && 'main', w.detached && 'detached', w.locked && 'locked', w.prunable && 'prunable'].filter(Boolean).join(',');
      const dev = w.runningDev?.targetUrl ? ` dev=${w.runningDev.targetUrl}` : '';
      lines.push(`  - ${w.branch || `(${w.shortHead})`} ${w.realPath}${flags ? ` [${flags}]` : ''}${w.dirtyCount ? ` dirty=${w.dirtyCount}` : ''}${dev}`);
    }
    lines.push(`Local branches (${(result.branches || []).length}):`);
    for (const b of (result.branches || []).slice(0, 40)) {
      lines.push(`  ${b.isCurrent ? '*' : '-'} ${b.name} ${b.shortHead}${b.worktreePath && !b.isCurrent ? ` (worktree: ${b.worktreePath})` : ''} ${b.subject || ''}`.trimEnd());
    }
    return true;
  }
  return false;
}

export async function runInspectCli({ projectRoot = process.cwd(), topic = 'status', asJson = false, studioOverride = null, args = {} } = {}) {
  const key = String(topic || 'status').toLowerCase();
  const tool = TOPIC_TO_TOOL[key];
  if (!tool) {
    throw new Error(`Unknown --inspect topic "${topic}". Choose one of: ${Object.keys(TOPIC_TO_TOOL).join(', ')}`);
  }
  const result = redactValueDeep(await callOpenViewTool(tool, args, { projectRoot, studioOverride }));
  if (asJson) {
    return JSON.stringify(result, null, 2);
  }
  const lines = [`Open View Inspect (${key}) — ${result.studioRunning ? 'LIVE STUDIO' : 'STATIC FALLBACK'}`];
  if (result.hint) lines.push(result.hint);
  if (formatTopic(key, result, lines)) return lines.join('\n');
  if (result.counts) lines.push(`Counts: ${JSON.stringify(result.counts)}`);
  if (result.detection?.detected) {
    lines.push(`Mobile Stack: ${result.detection.primary} (${(result.detection.stacks || []).map((s) => s.id).join(', ')})`);
  }
  if (Array.isArray(result.devices)) {
    lines.push(`Devices (${result.devices.length}):`);
    for (const d of result.devices.slice(0, 10)) {
      lines.push(`  - [${d.platform}/${d.state}] ${d.model} (${d.id})${d.controllable ? '' : ' [read-only]'}`);
    }
  }
  if (Array.isArray(result.nodes)) {
    lines.push(`UI Nodes (${result.nodes.length}):`);
    for (const n of result.nodes.slice(0, 15)) {
      const m = n.match ? ` -> ${n.match.file}:${n.match.line} (${n.match.confidence})` : '';
      lines.push(`  - [${n.cls}] ${n.resourceId || n.text || n.desc || '-'}${m}`);
    }
  }
  if (Array.isArray(result.items)) {
    lines.push(`Items (${result.items.length}):`);
    for (const it of result.items.slice(0, 15)) {
      const label = it.title || it.summary || it.name || it.message || `${it.method || ''} ${it.path || it.route || it.txId || ''}`.trim();
      const loc = it.file ? ` (${it.file}:${it.line || 1})` : '';
      const tag = it.channel
        ? `${it.channel}${it.level ? '/' + it.level : ''}`
        : (it.basis || it.severity || it.status || key);
      lines.push(`  - [${tag}] ${label}${loc}`);
    }
  } else if (result.pinned) {
    lines.push(`Pinned: ${result.pinned.tag || 'element'} ${result.pinned.summary || ''} (${result.pinned.file || '-'}:${result.pinned.line || 1})`);
  }
  return lines.join('\n');
}
