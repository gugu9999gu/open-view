import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scanProject, scanSingleFileUpdate } from './lib/scanner.mjs';
import { readProjectSource, inspectEnvMetadata } from './lib/source-reader.mjs';
import { TraceHub } from './lib/trace-hub.mjs';
import { createTargetProxy, isLoopbackTarget } from './lib/proxy.mjs';
import { resolveStackFrames } from './lib/sourcemap.mjs';
import { scanDesignSources } from './lib/design-scanner.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_JSON_BODY_BYTES = 64 * 1024;

export function authorizedHost(host, port) {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBytes) {
        rejected = true;
        req.pause();
        const err = new Error('Request payload exceeds 64KB limit.');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object.');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON request body.');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    out[k] = v;
  }
  return out;
}

export function createServer({
  project,
  port = 4317,
  proxyPort = null,
  targetUrl = null,
  token = crypto.randomBytes(32).toString('hex'),
} = {}) {
  let scanPromise = null;
  let lastGraph = null;
  let graphSeq = 0;
  let designCache = null;
  let designPromise = null;
  let designSeq = 0;
  let proxyInstance = null;
  let activeTargetUrl = targetUrl || null;
  let activeProxyInfo = null;
  const bridgeNonce = crypto.randomBytes(16).toString('hex');
  let lastIngestRejectWarnAt = 0;
  const traceHub = new TraceHub();

  const sameSecret = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const aa = Buffer.from(a);
    const bb = Buffer.from(b);
    return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
  };

  async function ensureGraph(force = false) {
    if (!force && lastGraph) return lastGraph;
    if (!scanPromise || force) {
      const seq = ++graphSeq;
      scanPromise = scanProject(project)
        .then((g) => {
          if (seq === graphSeq) lastGraph = g;
          return lastGraph || g;
        })
        .finally(() => {
          scanPromise = null;
        });
    }
    return scanPromise;
  }

  async function ensureDesignSources(force = false) {
    const snapshots = traceHub.getDesignSnapshots();
    if (!force && designCache && designCache._snapKey === snapshots.map((s) => `${s.route}:${s.capturedAt}`).join('|')) {
      return designCache;
    }
    if (!designPromise || force) {
      const seq = ++designSeq;
      const snapKey = snapshots.map((s) => `${s.route}:${s.capturedAt}`).join('|');
      designPromise = scanDesignSources(project, snapshots)
        .then((res) => {
          res._snapKey = snapKey;
          if (seq === designSeq) designCache = res;
          return designCache || res;
        })
        .finally(() => {
          designPromise = null;
        });
    }
    return designPromise;
  }

  function currentPort() {
    const addr = server.address();
    return typeof addr === 'object' && addr && addr.port ? addr.port : port;
  }

  async function configureTarget(nextUrl, uiHostHeader = null) {
    if (!nextUrl) {
      if (proxyInstance) {
        await proxyInstance.close();
        proxyInstance = null;
      }
      activeTargetUrl = null;
      activeProxyInfo = null;
      return null;
    }
    if (!isLoopbackTarget(nextUrl)) {
      const err = new Error('Target URL must be a loopback HTTP/HTTPS origin (127.0.0.1, localhost, ::1).');
      err.statusCode = 400;
      throw err;
    }
    const uiOrigin = uiHostHeader
      ? `http://${uiHostHeader}`
      : `http://127.0.0.1:${currentPort()}`;

    if (proxyInstance) {
      proxyInstance.setUiOrigin(uiOrigin);
      activeTargetUrl = proxyInstance.setTarget(nextUrl);
      activeProxyInfo = proxyInstance.getInfo();
      return activeProxyInfo;
    }

    const desiredProxyPort = Number.isInteger(proxyPort) ? proxyPort : 0;
    proxyInstance = createTargetProxy({
      targetUrl: nextUrl,
      uiOrigin,
      bridgeNonce,
      traceHub,
      getGraph: () => lastGraph,
    });
    activeProxyInfo = await proxyInstance.listen(desiredProxyPort);
    activeTargetUrl = activeProxyInfo.targetUrl;
    return activeProxyInfo;
  }

  function currentConfigPayload() {
    return {
      project,
      projectName: project ? path.basename(project) : 'unknown',
      mode: proxyInstance ? 'proxy' : 'static',
      targetUrl: activeTargetUrl,
      proxyUrl: activeProxyInfo?.proxyUrl || null,
      proxyPort: activeProxyInfo?.proxyPort || null,
      proxyRunning: Boolean(proxyInstance),
      runtime: proxyInstance ? 'proxy-bridged' : 'static-only',
      bridgeNonce,
    };
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    try {
      const listenPort = currentPort();
      if (!authorizedHost(req.headers.host, listenPort)) {
        return send(403, { error: 'Host denied' });
      }
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
        return send(403, { error: 'Origin denied' });
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        return send(403, { error: 'Cross-site request denied' });
      }

      if (url.pathname === '/api/session' && req.method === 'POST') {
        if (!sameSecret(req.headers.authorization, `Bearer ${token}`)) {
          return send(401, { error: 'Invalid session capability' });
        }
        res.setHeader('Set-Cookie', `ov_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`);
        return send(200, { ok: true });
      }

      if (url.pathname.startsWith('/api/')) {
        const cookies = parseCookies(req.headers.cookie);
        const hasSessionCookie = sameSecret(cookies.ov_session, token);
        const hasBearer = sameSecret(req.headers.authorization, `Bearer ${token}`);

        // /api/ingest accepts either authenticated browser cookie or Bearer token from server SDK.
        if (url.pathname === '/api/ingest' && req.method === 'POST') {
          if (!hasSessionCookie && !hasBearer) {
            // An app started with an older token (e.g. before an Open View restart) would otherwise lose DB spans silently.
            if (Date.now() - lastIngestRejectWarnAt > 10_000) {
              lastIngestRejectWarnAt = Date.now();
              traceHub.recordEvent({
                kind: 'console',
                channel: 'OPEN VIEW',
                level: 'warn',
                message: '서버·DB 기록이 토큰 불일치로 거절되고 있어요. 대상 앱을 지금 Open View 토큰(OPEN_VIEW_TOKEN)으로 다시 시작해야 DB 기록이 보여요.',
              });
            }
            return send(401, { error: 'Invalid session or Bearer token for /api/ingest.' });
          }
          const body = await readJsonBody(req);
          const result = traceHub.ingestServerSpan(body);
          return send(200, { ok: true, ...result });
        }

        if (!hasSessionCookie) {
          return send(401, { error: 'Open the capability URL printed by the server.' });
        }

        if (req.method === 'GET') {
          if (url.pathname === '/api/graph') {
            const refresh = url.searchParams.get('refresh') === '1';
            return send(200, await ensureGraph(refresh));
          }
          if (url.pathname === '/api/design-sources') {
            const refresh = url.searchParams.get('refresh') === '1';
            return send(200, await ensureDesignSources(refresh));
          }
          if (url.pathname === '/api/config') {
            return send(200, currentConfigPayload());
          }
          if (url.pathname === '/api/source') {
            const fileParam = url.searchParams.get('file') || '';
            const sourceData = await readProjectSource(project, fileParam);
            return send(200, sourceData);
          }
          if (url.pathname === '/api/env') {
            const g = await ensureGraph(false);
            const resources = (g.nodes || []).filter((n) => n.kind === 'resource');
            const envMeta = await inspectEnvMetadata(project, {
              envRefs: g.envRefs || [],
              resources,
            });
            const variables = envMeta.variables.map((v) => ({
              ...v,
              observed: traceHub.observedEnvKeys.has(v.key),
            }));
            return send(200, { ...envMeta, variables });
          }
          if (url.pathname === '/api/traces') {
            return send(200, traceHub.getSnapshot());
          }
          if (url.pathname === '/api/stream') {
            traceHub.subscribeSse(res);
            return;
          }
          return send(404, { error: 'Not found' });
        }

        if (req.method === 'POST') {
          if (url.pathname === '/api/events') {
            const body = await readJsonBody(req);
            const evt = traceHub.recordEvent(body);
            return send(200, { ok: true, event: evt });
          }
          if (url.pathname === '/api/design-snapshots') {
            const body = await readJsonBody(req, 256 * 1024);
            const resSnap = traceHub.recordDesignSnapshot(body);
            designCache = null;
            return send(200, { ok: true, snapshot: resSnap });
          }
          if (url.pathname === '/api/target') {
            const body = await readJsonBody(req);
            const nextTarget = body?.targetUrl ? String(body.targetUrl).trim() : null;
            await configureTarget(nextTarget, req.headers.host);
            return send(200, { ok: true, config: currentConfigPayload() });
          }
          if (url.pathname === '/api/traces/reset') {
            traceHub.clear();
            designCache = null;
            proxyInstance?.clearReplayCache?.();
            return send(200, { ok: true });
          }
          if (url.pathname === '/api/sourcemap/resolve') {
            const body = await readJsonBody(req);
            const frames = await resolveStackFrames(body?.stack || '', {
              proxyOrigin: activeProxyInfo?.proxyUrl || null,
            });
            return send(200, { frames });
          }
          if (url.pathname === '/api/graph/refresh-file') {
            const body = await readJsonBody(req);
            const targetFile = typeof body?.file === 'string' ? body.file : '';
            const seq = ++graphSeq;
            const updated = await scanSingleFileUpdate(lastGraph, project, targetFile);
            if (seq === graphSeq) lastGraph = updated;
            return send(200, { ok: true, file: targetFile, graph: lastGraph });
          }
          if (url.pathname === '/api/replay') {
            if (!proxyInstance || !activeProxyInfo?.proxyUrl) {
              return send(400, { error: 'Proxy must be connected before replaying requests.' });
            }
            const body = await readJsonBody(req);
            const entry = proxyInstance.getReplayableRequest(String(body?.traceId || ''));
            if (!entry) {
              return send(404, { error: 'Original request not found in replay cache.' });
            }
            if (entry.bodyTruncated) {
              return send(409, { error: 'Cannot safely replay request because body exceeded 256KB capture limit.' });
            }
            const count = Number(body?.count ?? 1);
            if (!Number.isInteger(count) || count < 1 || count > 5) {
              return send(400, { error: 'Replay count must be an integer between 1 and 5.' });
            }
            const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(entry.method);
            if (isMutating && body?.confirmed !== true) {
              return send(400, { error: 'Mutating request replay requires explicit confirmation (confirmed: true).' });
            }
            const withAuth = body?.withAuth !== false;
            const fwdHeaders = {};
            for (const [k, v] of Object.entries(entry.headers || {})) {
              const kl = k.toLowerCase();
              if (kl === 'host' || kl === 'content-length' || kl === 'connection' || kl === 'accept-encoding') continue;
              if (!withAuth && (kl === 'cookie' || kl === 'authorization')) continue;
              fwdHeaders[k] = v;
            }
            const targetEndpoint = `${activeProxyInfo.proxyUrl}${entry.pathWithSearch}`;
            const runs = Array.from({ length: count }, async () => {
              const t0 = performance.now();
              const runTraceId = crypto.randomUUID();
              const r = await fetch(targetEndpoint, {
                method: entry.method,
                headers: { ...fwdHeaders, 'x-open-view-trace': runTraceId },
                body: isMutating && entry.bodyBuffer !== null ? entry.bodyBuffer : undefined,
                signal: AbortSignal.timeout(8000),
              });
              await r.arrayBuffer().catch(() => {});
              return {
                traceId: runTraceId,
                status: r.status,
                durationMs: Math.round((performance.now() - t0) * 10) / 10,
              };
            });
            const settled = await Promise.allSettled(runs);
            const results = settled.map((s) =>
              s.status === 'fulfilled'
                ? s.value
                : { traceId: null, status: 500, error: s.reason?.message || 'Replay request failed' }
            );
            return send(200, {
              ok: true,
              method: entry.method,
              path: entry.pathWithSearch,
              count,
              results,
            });
          }
          return send(404, { error: 'Not found' });
        }

        return send(405, { error: 'Method not allowed' });
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(405, { error: 'Method not allowed' });
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return send(200, await fs.readFile(path.join(here, 'public/index.html'), 'utf8'), 'text/html; charset=utf-8');
      }
      if (url.pathname === '/favicon.ico') {
        return send(204, '');
      }
      return send(404, { error: 'Not found' });
    } catch (error) {
      const code = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      if (code === 500) console.error(error?.message || error);
      if (!res.headersSent) {
        send(code, { error: code < 500 ? error.message : 'Analysis failed; consult the local terminal.' });
      }
    }
  });

  async function close() {
    traceHub.close();
    if (proxyInstance) {
      await proxyInstance.close();
      proxyInstance = null;
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    token,
    bridgeNonce,
    traceHub,
    configureTarget,
    getProxyInfo: () => activeProxyInfo,
    close,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (key, fallback) => {
    const i = args.indexOf(key);
    return i < 0 ? fallback : args[i + 1];
  };
  if (args.includes('--help')) {
    console.log(
      'node server.mjs --project <trusted-local-folder> --port 4317 [--target http://127.0.0.1:3100] [--proxy-port 4318]\n' +
        'Local-first AST + live loopback web proxy, hover inspector, Blueprint whiteboard, masked env & DB/race tracker.',
    );
    process.exit(0);
  }
  const port = Number(value('--port', '4317'));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Port must be 1024–65535');
  }
  const proxyArg = value('--proxy-port', null);
  const proxyPort = proxyArg !== null ? Number(proxyArg) : null;
  if (proxyPort !== null && (!Number.isInteger(proxyPort) || proxyPort < 0 || proxyPort > 65535)) {
    throw new Error('Proxy port must be 0 or 1024–65535');
  }
  const targetArg = value('--target', null);
  if (targetArg && !isLoopbackTarget(targetArg)) {
    throw new Error('Target URL must be loopback (127.0.0.1, localhost, ::1)');
  }

  const project = await fs.realpath(path.resolve(value('--project', path.join(here, 'examples/demo-project'))));
  const inst = createServer({ project, port, proxyPort, targetUrl: targetArg });
  inst.server.on('error', (e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
  inst.server.listen(port, '127.0.0.1', async () => {
    console.log(
      `Open View — LOCAL ONLY\nProject: ${project}\nhttp://127.0.0.1:${port}/#token=${inst.token}`,
    );
    if (targetArg) {
      try {
        const info = await inst.configureTarget(targetArg, `127.0.0.1:${port}`);
        console.log(`Proxy bridged: ${info.proxyUrl} -> ${info.targetUrl}`);
      } catch (err) {
        console.error(`Failed to start target proxy: ${err.message}`);
      }
    }
  });
}
