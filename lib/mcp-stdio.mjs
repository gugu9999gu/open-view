import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { scanProject } from './scanner.mjs';
import { scanDesignSources } from './design-scanner.mjs';
import { readProjectSource } from './source-reader.mjs';
import { analyzeProvenance } from './provenance.mjs';
import { detectMobileProject } from './mobile-detector.mjs';
import { redactStringValue, redactValueDeep } from './redact.mjs';
import { buildPageFlow, evaluatePersonaLens, routeMatchesPattern } from './flow-graph.mjs';
import { classifyShape } from '../public/js/live-shapes.mjs';
import { inspectGitWorkspace } from './git-worktree.mjs';

export { redactStringValue, redactValueDeep };

const MAX_RESPONSE_BYTES = 32 * 1024;

function clampOutput(obj) {
  const raw = JSON.stringify(redactValueDeep(obj), null, 2);
  if (Buffer.byteLength(raw, 'utf8') <= MAX_RESPONSE_BYTES) return raw;
  return raw.slice(0, MAX_RESPONSE_BYTES - 120) + '\n... [TRUNCATED TO 32KB LIMIT]';
}

// Keeps payloads valid JSON under the cap by halving the longest listed arrays instead of cutting the text.
function fitPayload(obj, arrayKeys, limit = MAX_RESPONSE_BYTES - 1024) {
  const out = redactValueDeep(obj);
  const size = () => Buffer.byteLength(JSON.stringify(out, null, 2), 'utf8');
  while (size() > limit) {
    const key = arrayKeys.filter((k) => Array.isArray(out[k]) && out[k].length > 0).sort((a, b) => out[b].length - out[a].length)[0];
    if (!key) break;
    out[key] = out[key].slice(0, Math.floor(out[key].length / 2));
    out.truncated = true;
  }
  return out;
}

const LENS_RE = /^(?:all|anon|user|role:[A-Za-z0-9._-]{1,40})$/;
const cleanLens = (lens) => (LENS_RE.test(String(lens || '')) ? String(lens) : 'all');

async function loadPageFlow(studioRunning, studioState, project, lens) {
  if (studioRunning) {
    const live = await fetchStudioApi(studioState, `/api/flow?lens=${encodeURIComponent(lens)}`);
    if (live) return live;
  }
  const flow = buildPageFlow(await scanProject(project));
  return { ...flow, lens, lensStatus: evaluatePersonaLens(flow, lens), flowLogs: [] };
}

function findingCounts(findings) {
  const counts = {};
  for (const f of findings || []) counts[f.kind] = (counts[f.kind] || 0) + 1;
  // array form: object keys like "auth-conflict" would be masked by key-based redaction
  return Object.entries(counts).map(([kind, count]) => ({ kind, count }));
}

function isSafeStatePath(p) {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

export function readStudioStateForProject(projectRoot) {
  const realProject = fs.realpathSync(path.resolve(projectRoot || process.cwd()));
  const stateDir = path.join(os.tmpdir(), 'open-view');
  const stateFile = path.join(
    stateDir,
    `${crypto.createHash('sha1').update(realProject.toLowerCase()).digest('hex').slice(0, 16)}.json`,
  );
  if (!isSafeStatePath(stateFile)) return { project: realProject, running: false, state: null };
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!raw || !Number.isInteger(raw.port) || typeof raw.token !== 'string') {
      return { project: realProject, running: false, state: null };
    }
    return { project: realProject, running: true, state: raw };
  } catch {
    return { project: realProject, running: false, state: null };
  }
}

async function fetchStudioApi(studioState, apiPath) {
  if (!studioState?.port || !studioState?.token) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${studioState.port}${apiPath}`, {
      headers: {
        Authorization: `Bearer ${studioState.token}`,
        Host: `127.0.0.1:${studioState.port}`,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchStudioApiDetailed(studioState, apiPath) {
  if (!studioState?.port || !studioState?.token) return { ok: false, status: 0, data: null };
  try {
    const res = await fetch(`http://127.0.0.1:${studioState.port}${apiPath}`, {
      headers: {
        Authorization: `Bearer ${studioState.token}`,
        Host: `127.0.0.1:${studioState.port}`,
      },
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

export const MCP_TOOLS = [
  {
    name: 'get_studio_status',
    description: 'Read-only status of the local Open View Studio (mode, proxy, target, remote DB detection, trace counts).',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_runtime_issues',
    description: 'List captured runtime, HTTP 5xx, and framework dev overlay errors with resolved source map frames.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        severity: { type: 'string', enum: ['error', 'warning'] },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
      },
    },
  },
  {
    name: 'get_pinned_element',
    description: 'Inspect the UI element currently pinned or focused in Open View Studio with its execution path and source excerpt.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { contextLines: { type: 'integer', minimum: 0, maximum: 25 } },
    },
  },
  {
    name: 'get_recent_traces',
    description: 'List recent HTTP proxy and browser network requests with masked headers/bodies and status.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        route: { type: 'string' },
        method: { type: 'string' },
        onlyFailures: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: 'get_db_transactions',
    description: 'List observed DB transactions (BEGIN/FOR UPDATE/COMMIT/ROLLBACK), post-commit queries, and query diagnostics.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        traceId: { type: 'string' },
        onlyIssues: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
      },
    },
  },
  {
    name: 'get_race_alerts',
    description: 'List detected concurrent mutating request overlaps and FOR UPDATE lock verdicts.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 30 } },
    },
  },
  {
    name: 'get_provenance_findings',
    description: 'List STATIC mock/fallback candidates and OBSERVED silent fallback / masked server error alerts.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        basis: { type: 'string', enum: ['all', 'observed', 'static'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: 'get_unused_code',
    description: 'List statically unreferenced files, functions, components, and classes with analysis limitations.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['file', 'function', 'component', 'class'] },
        confidence: { type: 'string', enum: ['high', 'check'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'get_design_duplicates',
    description: 'List duplicate UI implementations detected across different files by Design Source Hub.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string' },
        minSimilarity: { type: 'integer', minimum: 80, maximum: 100 },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: 'get_mobile_status',
    description: 'Return detected mobile stacks (Expo/RN, Flutter, Capacitor/Ionic, Android, iOS), local SDK tool availability, and connected devices.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_mobile_devices',
    description: 'List locally connected Android adb devices/emulators and booted macOS iOS simulators (read-only).',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean' },
      },
    },
  },
  {
    name: 'get_mobile_ui_tree',
    description: 'Read masked Android UI hierarchy nodes and their STATIC source file matches (no pixels, read-only).',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string' },
        onlyMatched: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'get_mobile_logs',
    description: 'Read redacted recent mobile device/bundler logs (LOGCAT, METRO, FLUTTER, MOBILE APP).',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'get_page_flow',
    description: 'List pages/screens with access level, visit status, hubs and link edges (STATIC scan when Studio is stopped). No page HTML is returned.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        lens: { type: 'string', description: 'all | anon | user | role:<name>' },
        onlyIssues: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'get_flow_findings',
    description: 'List Page Flow findings (orphan, unreachable, dead-end, broken-target, redirect-loop, auth-conflict, observed-redirect-loop) with file:line evidence and counts.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string' },
        basis: { type: 'string', enum: ['all', 'observed', 'static'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: 'get_page_access',
    description: 'Show one page\'s access level, roles, guard evidence (file:line), lens result, and observed access history.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'string', description: 'Route pattern, concrete path, or page id' },
        lens: { type: 'string', description: 'all | anon | user | role:<name>' },
      },
    },
  },
  {
    name: 'get_live_activity',
    description: 'Read live execution status from running Studio: fps/frame time, throttle level, dropped counters, active sources, hot functions, recent events and logs.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        seconds: { type: 'integer', minimum: 1, maximum: 30 },
        top: { type: 'integer', minimum: 1, maximum: 30 },
      },
    },
  },
  {
    name: 'get_live_watches',
    description: 'Read current watched values (masked) from running Studio with inferred value shape and change summary.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 32 },
      },
    },
  },
  {
    name: 'get_git_workspace',
    description: 'Read the current git branch, worktree, dirty file counts, all worktrees (with detected running dev servers) and local branches of the project.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

export async function callOpenViewTool(toolName, args = {}, { projectRoot = process.cwd(), studioOverride = null } = {}) {
  const { project, state: discoveredState } = readStudioStateForProject(projectRoot);
  const studioState = studioOverride || discoveredState;
  const cfg = studioState ? await fetchStudioApi(studioState, '/api/config') : null;
  const studioRunning = Boolean(cfg);

  const notRunningPayload = () => ({
    studioRunning: false,
    project,
    hint: 'Open View Studio is not running for this project. Run `node scripts/launch.mjs` first to capture live runtime traces.',
  });

  switch (toolName) {
    case 'get_studio_status': {
      if (!studioRunning) return notRunningPayload();
      const traces = (await fetchStudioApi(studioState, '/api/traces')) || {};
      return {
        studioRunning: true,
        mode: cfg.mode,
        project: cfg.project,
        targetUrl: cfg.targetUrl,
        proxyUrl: cfg.proxyUrl,
        remoteDb: cfg.remoteDb || { detected: false, providers: [] },
        counts: {
          requests: (traces.requests || []).length,
          events: (traces.events || []).length,
          transactions: (traces.transactions || []).length,
          raceAlerts: (traces.raceAlerts || []).length,
          runtimeIssues: (traces.runtimeIssues || []).length,
          provenanceAlerts: (traces.provenanceAlerts || []).length,
        },
      };
    }

    case 'get_runtime_issues': {
      if (!studioRunning) return notRunningPayload();
      const traces = (await fetchStudioApi(studioState, '/api/traces')) || {};
      const limit = Math.max(1, Math.min(30, Number(args?.limit) || 20));
      let issues = traces.runtimeIssues || [];
      if (args?.severity) issues = issues.filter((i) => i.severity === args.severity);
      return {
        studioRunning: true,
        basis: 'OBSERVED',
        total: issues.length,
        items: issues.slice(-limit).reverse(),
      };
    }

    case 'get_pinned_element': {
      if (!studioRunning) return notRunningPayload();
      const focus = await fetchStudioApi(studioState, '/api/focus');
      if (!focus || !focus.pinned) {
        return { studioRunning: true, pinned: null, hint: 'No element is currently pinned in Studio (use Alt+Click or click an interactive element).' };
      }
      const ctxLines = Math.max(0, Math.min(25, Number(args?.contextLines ?? 10)));
      let sourceExcerpt = null;
      if (focus.pinned.file && ctxLines > 0) {
        try {
          const doc = await readProjectSource(project, focus.pinned.file);
          const center = Math.max(1, Number(focus.pinned.line) || 1);
          const start = Math.max(1, center - ctxLines);
          const end = Math.min(doc.totalLines, center + ctxLines);
          sourceExcerpt = doc.entries
            .filter((e) => e.n >= start && e.n <= end)
            .map((e) => `${e.n}: ${e.text}`)
            .join('\n');
        } catch {}
      }
      return { studioRunning: true, ...focus, sourceExcerpt };
    }

    case 'get_recent_traces': {
      if (!studioRunning) return notRunningPayload();
      const traces = (await fetchStudioApi(studioState, '/api/traces')) || {};
      const limit = Math.max(1, Math.min(50, Number(args?.limit) || 25));
      let reqs = traces.requests || [];
      if (args?.route) reqs = reqs.filter((r) => String(r.path || '').includes(String(args.route)));
      if (args?.method) reqs = reqs.filter((r) => String(r.method || '').toUpperCase() === String(args.method).toUpperCase());
      if (args?.onlyFailures) reqs = reqs.filter((r) => typeof r.status === 'number' && r.status >= 400 || Boolean(r.error));
      return {
        studioRunning: true,
        basis: 'OBSERVED',
        total: reqs.length,
        items: reqs.slice(-limit).reverse(),
      };
    }

    case 'get_db_transactions': {
      if (!studioRunning) return notRunningPayload();
      const traces = (await fetchStudioApi(studioState, '/api/traces')) || {};
      const limit = Math.max(1, Math.min(30, Number(args?.limit) || 20));
      let txs = traces.transactions || [];
      if (args?.traceId) txs = txs.filter((t) => t.traceId === args.traceId);
      if (args?.onlyIssues) {
        txs = txs.filter((t) => t.status === 'rolled-back' || (t.spans || []).some((s) => s.status === 'error' || s.isOutsideTx));
      }
      return {
        studioRunning: true,
        basis: 'OBSERVED',
        total: txs.length,
        queryDiagnostics: traces.queryDiagnostics || [],
        items: txs.slice(-limit).reverse(),
      };
    }

    case 'get_race_alerts': {
      if (!studioRunning) return notRunningPayload();
      const traces = (await fetchStudioApi(studioState, '/api/traces')) || {};
      const limit = Math.max(1, Math.min(30, Number(args?.limit) || 20));
      const alerts = traces.raceAlerts || [];
      return {
        studioRunning: true,
        basis: 'OBSERVED',
        total: alerts.length,
        items: alerts.slice(-limit).reverse(),
      };
    }

    case 'get_provenance_findings': {
      const limit = Math.max(1, Math.min(50, Number(args?.limit) || 30));
      const basisFilter = args?.basis || 'all';
      let prov;
      if (studioRunning) {
        prov = await fetchStudioApi(studioState, '/api/provenance');
      } else {
        const g = await scanProject(project);
        prov = analyzeProvenance(g, null);
      }
      let items = prov?.items || [];
      if (basisFilter === 'observed') items = items.filter((i) => i.basis === 'OBSERVED');
      else if (basisFilter === 'static') items = items.filter((i) => i.basis === 'STATIC');
      return {
        studioRunning,
        disclaimer: prov?.disclaimer,
        counts: prov?.counts,
        items: items.slice(0, limit),
      };
    }

    case 'get_unused_code': {
      const limit = Math.max(1, Math.min(100, Number(args?.limit) || 50));
      const g = studioRunning ? await fetchStudioApi(studioState, '/api/graph') : await scanProject(project);
      let items = g?.unused?.items || [];
      if (args?.kind) items = items.filter((u) => u.kind === args.kind);
      if (args?.confidence) items = items.filter((u) => u.confidence === args.confidence);
      return {
        studioRunning,
        basis: 'STATIC',
        total: items.length,
        stale: Boolean(g?.unused?.stale),
        limitations: g?.unused?.limitations || [],
        items: items.slice(0, limit),
      };
    }

    case 'get_design_duplicates': {
      const limit = Math.max(1, Math.min(50, Number(args?.limit) || 25));
      const minSim = Math.max(80, Math.min(100, Number(args?.minSimilarity) || 80));
      const d = studioRunning ? await fetchStudioApi(studioState, '/api/design-sources') : await scanDesignSources(project, []);
      let items = (d?.items || []).filter((i) => i.reuseStatus === 'duplicate' && (i.similarity || 0) >= minSim);
      if (args?.kind) items = items.filter((i) => i.kind === args.kind);
      return {
        studioRunning,
        basis: 'STATIC',
        total: items.length,
        guardNote: d?.summary?.guardNote || '',
        items: items.slice(0, limit).map((i) => ({
          name: i.name,
          kind: i.kind,
          file: i.file,
          line: i.line,
          pairName: i.pairName,
          similarity: i.similarity,
          styleTags: i.styleTags,
          comparisonHint: i.comparisonHint,
        })),
      };
    }

    case 'get_mobile_status': {
      if (!studioRunning) {
        return {
          studioRunning: false,
          basis: 'STATIC',
          project,
          detection: detectMobileProject(project),
        };
      }
      const st = await fetchStudioApi(studioState, '/api/mobile/status');
      return {
        studioRunning: true,
        basis: st?.available ? 'OBSERVED' : 'STATIC',
        ...(st || { available: false, reason: 'NO_DEVICE', detection: detectMobileProject(project), devices: [] }),
      };
    }

    case 'get_mobile_devices': {
      if (!studioRunning) return notRunningPayload();
      const q = args?.refresh ? '?refresh=1' : '';
      const res = await fetchStudioApi(studioState, `/api/mobile/devices${q}`);
      return {
        studioRunning: true,
        basis: 'OBSERVED',
        ...(res || { available: false, reason: 'NO_DEVICE', devices: [] }),
      };
    }

    case 'get_mobile_ui_tree': {
      if (!studioRunning) return notRunningPayload();
      const limit = Math.max(1, Math.min(100, Number(args?.limit) || 50));
      const devParam = args?.deviceId ? `?device=${encodeURIComponent(String(args.deviceId))}` : '';
      const res = await fetchStudioApiDetailed(studioState, `/api/mobile/ui-tree${devParam}`);
      if (!res.ok || !res.data) {
        return {
          studioRunning: true,
          available: false,
          reason: res.data?.code || 'NO_DEVICE',
          nodes: [],
        };
      }
      let nodes = Array.isArray(res.data.nodes) ? res.data.nodes : [];
      if (args?.onlyMatched) nodes = nodes.filter((n) => Boolean(n.match));
      return {
        studioRunning: true,
        available: true,
        basis: res.data.basis || 'OBSERVED',
        capturedAt: res.data.capturedAt,
        screen: res.data.screen,
        total: nodes.length,
        truncated: Boolean(res.data.truncated),
        nodes: nodes.slice(0, limit),
      };
    }

    case 'get_mobile_logs': {
      if (!studioRunning) return notRunningPayload();
      const limit = Math.max(1, Math.min(100, Number(args?.limit) || 50));
      const res = await fetchStudioApi(studioState, `/api/mobile/logs?limit=${limit}`);
      let items = Array.isArray(res?.items) ? res.items : [];
      if (args?.level) {
        const want = String(args.level).toLowerCase();
        items = items.filter((l) => String(l.level || '').toLowerCase() === want);
      }
      return {
        studioRunning: true,
        basis: 'OBSERVED',
        total: items.length,
        dropped: res?.dropped || 0,
        items: items.slice(-limit),
      };
    }

    case 'get_page_flow': {
      const lens = cleanLens(args?.lens);
      const limit = Math.max(1, Math.min(100, Number(args?.limit) || 50));
      const flow = await loadPageFlow(studioRunning, studioState, project, lens);
      let pages = flow.pages || [];
      if (args?.onlyIssues) pages = pages.filter((p) => (p.issues || []).length > 0);
      return fitPayload({
        studioRunning,
        basis: studioRunning ? 'STATIC+OBSERVED' : 'STATIC',
        lens,
        counts: {
          pages: (flow.pages || []).length,
          edges: (flow.edges || []).length,
          hubs: (flow.hubs || []).length,
          findings: (flow.findings || []).length,
        },
        roles: flow.roles || [],
        entries: flow.entries || [],
        findingCounts: findingCounts(flow.findings),
        limitations: flow.coverage?.limitations || [],
        pages: pages.slice(0, limit).map((p) => ({
          id: p.id,
          pattern: p.pattern,
          kind: p.kind,
          platform: p.platform,
          file: p.file,
          line: p.line,
          access: { level: p.access?.level || 'unknown', roles: p.access?.roles || [], confidence: p.access?.confidence || 'none' },
          lensStatus: flow.lensStatus?.[p.id] || null,
          visited: Boolean(p.visited),
          hasThumbnail: Boolean(p.hasThumbnail),
          depth: p.depth,
          issues: p.issues || [],
        })),
        hubs: (flow.hubs || []).map((h) => ({ id: h.id, label: h.label, file: h.file, coveredPages: (h.coveredPageIds || []).length })),
        edges: (flow.edges || []).map((e) => ({ source: e.source, target: e.target, via: e.via, crossesGuard: Boolean(e.authBoundary) })),
      }, ['edges', 'pages', 'hubs']);
    }

    case 'get_flow_findings': {
      const limit = Math.max(1, Math.min(50, Number(args?.limit) || 30));
      const flow = await loadPageFlow(studioRunning, studioState, project, 'all');
      const patternOf = new Map((flow.pages || []).map((p) => [p.id, p.pattern]));
      let items = flow.findings || [];
      if (args?.basis === 'observed') items = items.filter((f) => f.basis === 'OBSERVED');
      else if (args?.basis === 'static') items = items.filter((f) => f.basis === 'STATIC');
      if (args?.kind) items = items.filter((f) => f.kind === args.kind);
      return fitPayload({
        studioRunning,
        total: items.length,
        summary: findingCounts(flow.findings),
        items: items.slice(0, limit).map((f) => ({
          id: f.id,
          kind: f.kind,
          severity: f.severity,
          basis: f.basis,
          pages: (f.pageIds || []).map((id) => patternOf.get(id) || id),
          target: f.target || null,
          persona: f.persona || null,
          observedStatus: f.observedStatus ?? null,
          staticAccess: f.staticAccess || null,
          evidence: (f.evidence || []).map((ev) => ({ file: ev.file, line: ev.line || 1 })),
          caveat: f.caveat || null,
        })),
      }, ['items']);
    }

    case 'get_page_access': {
      const lens = cleanLens(args?.lens);
      const want = String(args?.page || args?.route || '').trim();
      const flow = await loadPageFlow(studioRunning, studioState, project, lens);
      const pages = flow.pages || [];
      const page = want
        ? pages.find((p) => p.id === want || p.pattern === want) || pages.find((p) => routeMatchesPattern(want, p.pattern))
        : null;
      if (!page) {
        return fitPayload({
          studioRunning,
          found: false,
          hint: want ? `No page matches "${want}".` : 'Pass { page: "<route pattern or path>" }.',
          candidates: pages.map((p) => p.pattern).slice(0, 40),
        }, ['candidates']);
      }
      return fitPayload({
        studioRunning,
        found: true,
        lens,
        page: { id: page.id, pattern: page.pattern, file: page.file, line: page.line },
        access: {
          level: page.access?.level || 'unknown',
          roles: page.access?.roles || [],
          confidence: page.access?.confidence || 'none',
          loginTarget: page.access?.loginTarget || null,
          basis: page.access?.basis || 'STATIC',
          evidence: (page.access?.evidence || []).map((ev) => ({ at: `${ev.file}:${ev.line || 1}`, kind: ev.kind, confidence: ev.confidence })),
        },
        lensStatus: flow.lensStatus?.[page.id] || null,
        issues: page.issues || [],
        observedAccess: (page.observedAccess || []).slice(-20),
      }, ['observedAccess']);
    }

    case 'get_live_activity': {
      if (!studioRunning) return { ...notRunningPayload(), running: false, live: null };
      const seconds = Math.max(1, Math.min(30, Number(args?.seconds) || 10));
      const top = Math.max(1, Math.min(30, Number(args?.top) || 10));
      const snap = (await fetchStudioApi(studioState, `/api/live?seconds=${seconds}`)) || {};
      const digests = Array.isArray(snap.items) ? snap.items : [];
      const latest = digests[digests.length - 1] || null;
      const fnMap = new Map();
      for (const d of digests) {
        for (const f of d.fns || []) {
          const key = f.id || `${f.file}:${f.line}:${f.name}`;
          const cur = fnMap.get(key) || { name: f.name, file: f.file || null, line: f.line || null, mode: f.mode, calls: 0, totalMs: null, maxMs: null };
          cur.calls += Number(f.calls) || 0;
          if (typeof f.totalMs === 'number') cur.totalMs = Math.round(((cur.totalMs || 0) + f.totalMs) * 100) / 100;
          if (typeof f.maxMs === 'number') cur.maxMs = Math.max(cur.maxMs || 0, f.maxMs);
          fnMap.set(key, cur);
        }
      }
      const span = Math.max(1, digests.length);
      const fns = [...fnMap.values()]
        .map((f) => ({ ...f, hz: Math.round((f.calls / span) * 10) / 10 }))
        .sort((a, b) => b.calls - a.calls)
        .slice(0, top);
      const logs = (await fetchStudioApi(studioState, '/api/flow/logs?limit=20'))?.items || [];
      return fitPayload({
        studioRunning: true,
        running: Boolean(snap.status?.active),
        basis: 'OBSERVED',
        status: snap.status || null,
        live: latest
          ? {
              fps: latest.fps,
              frameMs: latest.frameMs,
              longFrames: latest.longFrames,
              level: latest.level,
              overheadMs: latest.overheadMs,
              dropped: latest.dropped,
              windowSeconds: digests.length,
            }
          : null,
        sources: latest?.sources || [],
        fns,
        events: digests.flatMap((d) => d.events || []).slice(-30),
        logs: logs.slice(-20),
      }, ['events', 'logs', 'sources', 'fns']);
    }

    case 'get_live_watches': {
      if (!studioRunning) return { ...notRunningPayload(), running: false, watches: [] };
      const limit = Math.max(1, Math.min(32, Number(args?.limit) || 32));
      const snap = (await fetchStudioApi(studioState, '/api/live?seconds=30')) || {};
      const digests = Array.isArray(snap.items) ? snap.items : [];
      const series = new Map();
      for (const d of digests) {
        for (const [k, v] of Object.entries(d.watches || {})) {
          if (!series.has(k)) series.set(k, []);
          series.get(k).push(v);
        }
      }
      let names = [...series.keys()];
      if (args?.name) names = names.filter((n) => n === String(args.name));
      const watches = names.slice(0, limit).map((name) => {
        const samples = series.get(name);
        let changes = 0;
        for (let i = 1; i < samples.length; i++) if (JSON.stringify(samples[i]) !== JSON.stringify(samples[i - 1])) changes += 1;
        return { name, value: samples[samples.length - 1], shape: classifyShape(samples), samples: samples.length, changes };
      });
      return fitPayload({
        studioRunning: true,
        running: Boolean(snap.status?.active),
        basis: 'OBSERVED',
        total: names.length,
        watches,
      }, ['watches']);
    }

    case 'get_git_workspace': {
      const live = studioRunning ? await fetchStudioApi(studioState, '/api/git') : null;
      const g = live || inspectGitWorkspace(project);
      return fitPayload({ studioRunning, basis: 'OBSERVED', ...g }, ['branches', 'worktrees']);
    }

    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

export async function handleJsonRpcMessage(msg, ctx) {
  if (!msg || typeof msg !== 'object') return null;
  const id = msg.id ?? null;
  const method = msg.method;

  if (method === 'notifications/initialized' || method === 'initialized') return null;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'open-view', version: '0.8.0' },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }

  if (method === 'tools/call') {
    const name = msg.params?.name;
    const toolArgs = msg.params?.arguments || {};
    try {
      const payload = await callOpenViewTool(name, toolArgs, ctx);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: clampOutput(payload) }],
          isError: false,
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error: err?.message || String(err) }) }],
          isError: true,
        },
      };
    }
  }

  if (id === null) return null;
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function startMcpStdioServer({ projectRoot = process.cwd(), studioOverride = null, input = process.stdin, output = process.stdout } = {}) {
  let buf = Buffer.alloc(0);
  let useContentLength = false;

  const writeResponse = (resp) => {
    if (!resp) return;
    const json = JSON.stringify(resp);
    if (useContentLength) {
      const frame = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
      output.write(frame);
    } else {
      output.write(json + '\n');
    }
  };

  const processBuffer = async () => {
    while (buf.length > 0) {
      const asStr = buf.toString('utf8');
      if (/^Content-Length:/i.test(asStr)) {
        useContentLength = true;
        const sepIdx = buf.indexOf('\r\n\r\n');
        if (sepIdx < 0) return;
        const header = buf.slice(0, sepIdx).toString('utf8');
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) {
          buf = buf.slice(sepIdx + 4);
          continue;
        }
        const len = Number(m[1]);
        const bodyStart = sepIdx + 4;
        if (buf.length < bodyStart + len) return;
        const body = buf.slice(bodyStart, bodyStart + len).toString('utf8');
        buf = buf.slice(bodyStart + len);
        try {
          const parsed = JSON.parse(body);
          const resp = await handleJsonRpcMessage(parsed, { projectRoot, studioOverride });
          writeResponse(resp);
        } catch {}
      } else {
        const nlIdx = buf.indexOf('\n');
        if (nlIdx < 0) return;
        const line = buf.slice(0, nlIdx).toString('utf8').trim();
        buf = buf.slice(nlIdx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          const resp = await handleJsonRpcMessage(parsed, { projectRoot, studioOverride });
          writeResponse(resp);
        } catch {}
      }
    }
  };

  let chain = Promise.resolve();
  input.on('data', (chunk) => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    chain = chain.then(processBuffer);
  });
}
