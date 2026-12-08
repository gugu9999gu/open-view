import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { scanProject } from './scanner.mjs';
import { scanDesignSources } from './design-scanner.mjs';
import { readProjectSource } from './source-reader.mjs';
import { analyzeProvenance } from './provenance.mjs';

const MAX_RESPONSE_BYTES = 32 * 1024;
const SENSITIVE_KEY_RE = /pass|secret|token|auth|cookie|api[_-]?key|credential|jwt|session|ssn|card/i;
const SENSITIVE_TEXT_RE = /((?:Bearer|Basic)\s+)[A-Za-z0-9._\-+/=]{6,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/gi;

function redactStringValue(str) {
  return String(str)
    .replace(SENSITIVE_TEXT_RE, '[REDACTED]')
    .replace(
      /([A-Za-z0-9_.\-]*(?:pass|secret|token|auth|cookie|api[_-]?key|credential|jwt|session|ssn|card)[A-Za-z0-9_.\-]*\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^&\s\r\n,}\]]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '•••@•••.••');
}

export function redactValueDeep(val, depth = 0) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return redactStringValue(val);
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (depth >= 8) return '[TRUNCATED]';
  if (Array.isArray(val)) return val.map((item) => redactValueDeep(item, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactValueDeep(v, depth + 1);
    }
    return out;
  }
  return redactStringValue(String(val));
}

function clampOutput(obj) {
  const raw = JSON.stringify(redactValueDeep(obj), null, 2);
  if (Buffer.byteLength(raw, 'utf8') <= MAX_RESPONSE_BYTES) return raw;
  return raw.slice(0, MAX_RESPONSE_BYTES - 120) + '\n... [TRUNCATED TO 32KB LIMIT]';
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
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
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
        serverInfo: { name: 'open-view', version: '0.7.0' },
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
