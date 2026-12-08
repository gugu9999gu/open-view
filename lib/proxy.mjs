import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { resolveNextServerActionId } from './route-adapters.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const BRIDGE_SCRIPT_PATH = new URL('../public/bridge.js', import.meta.url);
const RT_PROBE_SCRIPT_PATH = new URL('../public/rt-probe.js', import.meta.url);
let cachedBridgeScript = null;
let cachedRtProbeScript = null;

export function isLoopbackTarget(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

// Sign-in pages of OAuth providers refuse to be framed, so inside the Studio the login continues in a new tab.
const OAUTH_HOST_RE = /(?:^|\.)(?:accounts\.google\.com|kauth\.kakao\.com|nid\.naver\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com)$/i;
const OAUTH_PATH_RE = /\/(?:auth\/v1\/authorize|__\/auth\/handler|oauth2?\/(?:v\d+\/)?authorize|login\/oauth\/authorize|dialog\/oauth|authorize)(?:\/|$)/i;

export function isOAuthUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return false;
    return OAUTH_HOST_RE.test(u.hostname) || OAUTH_PATH_RE.test(u.pathname);
  } catch {
    return false;
  }
}

function parseTarget(rawUrl) {
  if (!isLoopbackTarget(rawUrl)) {
    throw new Error('Only loopback HTTP/HTTPS targets (127.0.0.1, localhost, ::1) are allowed.');
  }
  const u = new URL(rawUrl.trim());
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  return {
    origin: u.origin,
    protocol: u.protocol,
    hostname: u.hostname,
    port,
    hostHeader: u.host,
  };
}

function isStaticAssetPath(urlPath) {
  return (
    urlPath.startsWith('/_next/static/') ||
    urlPath.startsWith('/__nextjs') ||
    urlPath.startsWith('/@vite/') ||
    urlPath.includes('hot-update.json') ||
    urlPath === '/favicon.ico' ||
    /\.(css|js|mjs|map|png|jpg|jpeg|gif|svg|webp|ico|woff2?|ttf)$/i.test(urlPath)
  );
}

function matchStaticApi(reqPath, graph) {
  const clean = String(reqPath || '/').split('?')[0].replace(/\/+$/, '') || '/';
  const cleanSegs = clean.split('/').filter(Boolean);
  if (!graph || !Array.isArray(graph.nodes)) return null;

  const apiNodes = graph.nodes.filter((n) => n.kind === 'api');
  let matched = null;
  for (const api of apiNodes) {
    const labelClean = String(api.label || '').replace(/\/+$/, '') || '/';
    if (labelClean === clean) {
      matched = api;
      break;
    }
    const segs = labelClean.split('/').filter(Boolean);
    if (segs.length !== cleanSegs.length) continue;
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      if ((segs[i].startsWith('[') && segs[i].endsWith(']')) || segs[i].startsWith(':')) continue;
      if (segs[i] !== cleanSegs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matched = api;
      break;
    }
  }
  if (!matched) return null;

  const dbOps = graph.nodes.filter((n) => n.kind === 'db-op' && n.path === matched.path);
  return {
    matchedApiRoute: matched.label,
    matchedFile: matched.path,
    hasStaticLock: dbOps.some((d) => d.hasLock),
    hasStaticTx: dbOps.some((d) => d.inTransaction || d.opKind === 'transaction'),
  };
}

/**
 * Adapts an upstream Content-Security-Policy header so the local loopback bridge script can load
 * without weakening or breaking existing app policies (including strict nonce/strict-dynamic and legacy unsafe-inline).
 */
export function adaptCspForLocalBridge(cspValue, bridgeNonce = '') {
  if (typeof cspValue !== 'string' || !cspValue.trim()) {
    return { csp: '', scriptNonce: null };
  }
  const directives = cspValue
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean)
    .map((raw) => {
      const parts = raw.split(/\s+/);
      return { name: parts[0].toLowerCase(), tokens: parts.slice(1) };
    })
    .filter((d) => d.name !== 'frame-ancestors' && d.name !== 'report-uri' && d.name !== 'report-to');

  const findDir = (name) => directives.find((d) => d.name === name) || null;
  const scriptDir = findDir('script-src-elem') || findDir('script-src') || findDir('default-src');
  let scriptNonce = null;

  if (scriptDir) {
    const existingNonce = scriptDir.tokens
      .map((t) => /^'nonce-([^']+)'$/i.exec(t))
      .find(Boolean);
    if (existingNonce) {
      scriptNonce = existingNonce[1];
    } else {
      const hasHash = scriptDir.tokens.some((t) => /^'sha(?:256|384|512)-[^']+'$/i.test(t));
      const hasStrictDynamic = scriptDir.tokens.some((t) => t.toLowerCase() === "'strict-dynamic'");
      const hasUnsafeInline = scriptDir.tokens.some((t) => t.toLowerCase() === "'unsafe-inline'");
      const hasSelfOrWildcard = scriptDir.tokens.some((t) => t.toLowerCase() === "'self'" || t === '*');
      if ((hasStrictDynamic || hasHash) && bridgeNonce) {
        scriptNonce = `ov-${bridgeNonce}`;
        scriptDir.tokens.push(`'nonce-${scriptNonce}'`);
      } else if (!hasSelfOrWildcard) {
        // Legacy 'unsafe-inline' policies must NEVER receive a synthetic nonce (CSP3 would disable unsafe-inline).
        if (hasUnsafeInline || scriptDir.tokens.length) {
          scriptDir.tokens = scriptDir.tokens.filter((t) => t.toLowerCase() !== "'none'");
          scriptDir.tokens.push("'self'");
        }
      }
    }
  }

  const connectDir = findDir('connect-src');
  if (connectDir) {
    const allowsSelf = connectDir.tokens.some((t) => t.toLowerCase() === "'self'" || t === '*');
    if (!allowsSelf) {
      connectDir.tokens = connectDir.tokens.filter((t) => t.toLowerCase() !== "'none'");
      connectDir.tokens.push("'self'");
    }
  }

  const csp = directives
    .map((d) => (d.tokens.length ? `${d.name} ${d.tokens.join(' ')}` : d.name))
    .join('; ');
  return { csp, scriptNonce };
}

function escapeHtmlSimple(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripOvSessionCookie(cookieHeader) {
  if (!cookieHeader) return '';
  return String(cookieHeader)
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && !/^ov_session=/i.test(p))
    .join('; ');
}

function decompressBody(buf, encoding, allowPartial = false) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buf;
  const opts = allowPartial ? { finishFlush: zlib.constants.Z_SYNC_FLUSH } : undefined;
  if (enc.includes('gzip')) return zlib.gunzipSync(buf, opts);
  if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  if (enc.includes('deflate')) return zlib.inflateSync(buf, opts);
  return buf;
}

function makeRtProbeTag(uiOrigin, nonce, scriptNonce = null) {
  const nonceAttr = scriptNonce ? ` nonce="${escapeHtmlSimple(scriptNonce)}"` : '';
  return `<script${nonceAttr} src="/__open_view__/rt-probe.js" data-ov-origin="${escapeHtmlSimple(uiOrigin)}" data-ov-nonce="${escapeHtmlSimple(nonce)}"><\/script>`;
}

function makeBridgeTag(uiOrigin, nonce, scriptNonce = null) {
  const nonceAttr = scriptNonce ? ` nonce="${escapeHtmlSimple(scriptNonce)}"` : '';
  return `<script${nonceAttr} src="/__open_view__/bridge.js" data-ov-origin="${escapeHtmlSimple(uiOrigin)}" data-ov-nonce="${escapeHtmlSimple(nonce)}"><\/script>`;
}

function injectBridgeIntoHtml(html, uiOrigin, nonce, scriptNonce = null, { skipHeadProbe = false } = {}) {
  const probeTag = makeRtProbeTag(uiOrigin, nonce, scriptNonce);
  const tag = makeBridgeTag(uiOrigin, nonce, scriptNonce);
  let out = html;
  if (!skipHeadProbe) {
    if (/<head(?:\s[^>]*)?>/i.test(out)) {
      out = out.replace(/<head(?:\s[^>]*)?>/i, (m) => m + probeTag);
    } else if (/<\/body>/i.test(out)) {
      out = out.replace(/<\/body>/i, probeTag + tag + '</body>');
      return out;
    } else if (/<\/html>/i.test(out)) {
      out = out.replace(/<\/html>/i, probeTag + tag + '</html>');
      return out;
    } else {
      return probeTag + out + tag;
    }
  }
  if (/<\/body>/i.test(out)) {
    return out.replace(/<\/body>/i, tag + '</body>');
  }
  if (/<\/html>/i.test(out)) {
    return out.replace(/<\/html>/i, tag + '</html>');
  }
  return out + tag;
}

export function createHtmlBridgeInjectorStream(uiOrigin, nonce, scriptNonce = null) {
  const probeTag = makeRtProbeTag(uiOrigin, nonce, scriptNonce);
  const tag = makeBridgeTag(uiOrigin, nonce, scriptNonce);
  const decoder = new StringDecoder('utf8');
  let tail = '';
  let headInjected = false;
  let injected = false;
  const TAIL_KEEP = 48;

  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        let text = tail + decoder.write(chunk);
        if (injected) {
          tail = '';
          cb(null, Buffer.from(text, 'utf8'));
          return;
        }
        if (!headInjected) {
          const hm = /<head(?:\s[^>]*)?>/i.exec(text);
          if (hm) {
            headInjected = true;
            const insertAt = hm.index + hm[0].length;
            text = text.slice(0, insertAt) + probeTag + text.slice(insertAt);
          }
        }
        const m = /<\/body>/i.exec(text);
        if (m) {
          injected = true;
          tail = '';
          const before = headInjected ? tag : probeTag + tag;
          headInjected = true;
          const out = text.slice(0, m.index) + before + text.slice(m.index);
          cb(null, Buffer.from(out, 'utf8'));
          return;
        }
        if (text.length > TAIL_KEEP) {
          const emitPart = text.slice(0, text.length - TAIL_KEEP);
          tail = text.slice(text.length - TAIL_KEEP);
          cb(null, Buffer.from(emitPart, 'utf8'));
        } else {
          tail = text;
          cb();
        }
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      try {
        const text = tail + decoder.end();
        tail = '';
        if (injected) {
          if (text) this.push(Buffer.from(text, 'utf8'));
          cb();
          return;
        }
        injected = true;
        this.push(Buffer.from(injectBridgeIntoHtml(text, uiOrigin, nonce, scriptNonce, { skipHeadProbe: headInjected }), 'utf8'));
        cb();
      } catch (err) {
        cb(err);
      }
    },
  });
}

export function buildBridgeScript() {
  if (!cachedBridgeScript) {
    cachedBridgeScript = fs.readFileSync(BRIDGE_SCRIPT_PATH, 'utf8');
  }
  return cachedBridgeScript;
}

export function buildRtProbeScript() {
  if (!cachedRtProbeScript) {
    cachedRtProbeScript = fs.readFileSync(RT_PROBE_SCRIPT_PATH, 'utf8');
  }
  return cachedRtProbeScript;
}

function oauthHandoffPage(loginUrl, uiOrigin, nonce) {
  const msg = JSON.stringify({ channel: 'open-view', nonce, type: 'oauth-blocked', payload: { url: loginUrl } }).replace(/</g, '\\u003c');
  let port = '';
  try { port = new URL(uiOrigin).port; } catch {}
  const origins = JSON.stringify([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  return `<!doctype html><meta charset="utf-8"><title>Login</title>
<body style="font:14px system-ui,sans-serif;padding:24px;color:#0f172a">
<p>이 로그인 화면은 미리보기 안에서 열 수 없어요.</p>
<p><a href="${escapeHtmlSimple(loginUrl)}" target="_blank" rel="noopener">새 탭에서 로그인 계속 ↗</a></p>
<script>(function(){var m=${msg};${origins}.forEach(function(o){try{parent.postMessage(m,o)}catch(e){}});})();</script>`;
}

export function createTargetProxy({
  targetUrl,
  uiOrigin,
  bridgeNonce = crypto.randomBytes(16).toString('hex'),
  traceHub,
  getGraph = () => null,
  chaosEngine = null,
  projectRoot = null,
}) {
  let currentTarget = parseTarget(targetUrl);
  let activeUiOrigin = uiOrigin;
  let actualProxyOrigin = '';
  let actualProxyPort = 0;
  const bridgeScript = buildBridgeScript();
  const rtProbeScript = buildRtProbeScript();
  const replayCache = new Map();
  let rtEventTimestamps = [];
  const MAX_REPLAY_ENTRIES = 50;

  function saveReplayEntry(traceId, entry) {
    replayCache.set(traceId, entry);
    if (replayCache.size > MAX_REPLAY_ENTRIES) {
      const oldest = replayCache.keys().next().value;
      replayCache.delete(oldest);
    }
  }

  function setTarget(nextUrl) {
    currentTarget = parseTarget(nextUrl);
    replayCache.clear();
    return currentTarget.origin;
  }

  function setProjectRoot(nextRoot) {
    projectRoot = nextRoot || null;
    replayCache.clear();
    return projectRoot;
  }

  function setUiOrigin(nextOrigin) {
    if (nextOrigin && typeof nextOrigin === 'string') {
      activeUiOrigin = nextOrigin;
    }
    return activeUiOrigin;
  }

  const server = http.createServer(async (req, res) => {
    const reqHost = req.headers.host || '';
    if (reqHost !== `127.0.0.1:${actualProxyPort}` && reqHost !== `localhost:${actualProxyPort}`) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Host denied');
      return;
    }

    const parsedUrl = new URL(req.url || '/', `http://${reqHost}`);
    if (parsedUrl.pathname === '/__open_view__/bridge.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(bridgeScript);
      return;
    }
    if (parsedUrl.pathname === '/__open_view__/rt-probe.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(rtProbeScript);
      return;
    }

    if (parsedUrl.pathname === '/__open_view__/events') {
      if (req.method !== 'POST' || req.headers['x-open-view-nonce'] !== bridgeNonce) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const chunks = [];
      let total = 0;
      let aborted = false;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > 768 * 1024) {
          aborted = true;
          res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Payload too large');
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (traceHub && parsed && typeof parsed === 'object') {
            if (parsed.type === 'design-snapshot') {
              traceHub.recordDesignSnapshot(parsed.payload || parsed);
            } else if (parsed.type === 'page-snapshot') {
              traceHub.recordPageSnapshot(parsed.payload || parsed);
            } else if (parsed.type === 'rt-batch') {
              const now = Date.now();
              rtEventTimestamps = rtEventTimestamps.filter((t) => now - t < 1000);
              if (rtEventTimestamps.length < 2) {
                rtEventTimestamps.push(now);
                traceHub.recordLiveDigest(parsed.payload || parsed);
              }
            } else {
              traceHub.recordEvent({
                ...(parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : {}),
                kind: parsed.type || 'interaction',
                channel: 'BROWSER (STANDALONE)',
              });
            }
          }
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Invalid JSON');
        }
      });
      return;
    }

    const t = currentTarget;
    const client = t.protocol === 'https:' ? https : http;
    const isHtmlAccept = /\btext\/html\b/i.test(String(req.headers.accept || ''));
    const shouldTraceReq = !isStaticAssetPath(parsedUrl.pathname);
    const rawTraceHdr = req.headers['x-open-view-trace'];
    const traceId = typeof rawTraceHdr === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(rawTraceHdr)
      ? rawTraceHdr
      : crypto.randomUUID();

    const upstreamHeaders = { ...req.headers };
    if (upstreamHeaders.cookie) {
      const cleanedCookie = stripOvSessionCookie(upstreamHeaders.cookie);
      if (cleanedCookie) upstreamHeaders.cookie = cleanedCookie;
      else delete upstreamHeaders.cookie;
    }
    upstreamHeaders.host = t.hostHeader;
    if (isHtmlAccept) {
      upstreamHeaders['accept-encoding'] = 'identity';
    }
    upstreamHeaders['x-open-view-trace'] = traceId;
    if (upstreamHeaders.origin) {
      upstreamHeaders.origin = t.origin;
    }
    if (upstreamHeaders.referer) {
      try {
        const refU = new URL(upstreamHeaders.referer);
        upstreamHeaders.referer = `${t.origin}${refU.pathname}${refU.search}`;
      } catch {
        delete upstreamHeaders.referer;
      }
    }

    const MAX_CAPTURE_BYTES = 16 * 1024;
    const MAX_REPLAY_BYTES = 256 * 1024;
    const reqCaptureChunks = [];
    let reqCaptureBytes = 0;
    const replayBodyChunks = [];
    let replayBodyBytes = 0;
    let replayBodyTruncated = false;
    const shouldCaptureReqBody =
      shouldTraceReq &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method || 'GET').toUpperCase());
    if (shouldCaptureReqBody) {
      req.on('data', (chunk) => {
        if (reqCaptureBytes < MAX_CAPTURE_BYTES) {
          const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - reqCaptureBytes);
          reqCaptureChunks.push(slice);
          reqCaptureBytes += slice.length;
        }
        if (replayBodyBytes + chunk.length <= MAX_REPLAY_BYTES) {
          replayBodyChunks.push(chunk);
          replayBodyBytes += chunk.length;
        } else {
          replayBodyTruncated = true;
        }
      });
    }

    const staticMatch = shouldTraceReq ? matchStaticApi(parsedUrl.pathname, getGraph()) : null;
    const rawIntId = req.headers['x-open-view-interaction'];
    const interactionId = typeof rawIntId === 'string' && rawIntId.trim() ? rawIntId.trim().slice(0, 120) : null;
    const nextActionHeader = req.headers['next-action'];
    const nextActionId = typeof nextActionHeader === 'string' && nextActionHeader.trim() ? nextActionHeader.trim() : null;
    let resolvedAction = null;
    if (shouldTraceReq && nextActionId) {
      resolvedAction = await resolveNextServerActionId(projectRoot, nextActionId, getGraph()).catch(() => null);
    }

    const chaosMatch = chaosEngine ? chaosEngine.consumeMatch(req.method, parsedUrl.pathname) : null;
    if (chaosMatch && traceHub) {
      traceHub.broadcast({ kind: 'chaos-updated', rules: chaosEngine.listRules() });
    }
    const chaosSummary = chaosMatch
      ? `[CHAOS 주입] ${chaosMatch.delayMs ? `${chaosMatch.delayMs}ms 지연` : ''}${chaosMatch.delayMs && chaosMatch.status ? ' + ' : ''}${chaosMatch.status ? `상태 ${chaosMatch.status}` : ''}`.trim()
      : null;

    if (shouldTraceReq && traceHub) {
      traceHub.startProxyRequest({
        traceId,
        interactionId,
        method: req.method,
        path: parsedUrl.pathname,
        matchedApiRoute: staticMatch?.matchedApiRoute || null,
        matchedFile: resolvedAction?.file || staticMatch?.matchedFile || null,
        hasStaticLock: Boolean(staticMatch?.hasStaticLock),
        hasStaticTx: Boolean(staticMatch?.hasStaticTx),
        isServerAction: Boolean(nextActionId),
        serverActionName: resolvedAction?.name || null,
        chaosInjected: Boolean(chaosMatch),
        chaosSummary,
        reqHeaders: upstreamHeaders,
      });
    }

    const startTime = performance.now();
    let settled = false;
    const markFinished = (status, error = null, resHeaders = null, resBody = null) => {
      if (settled) return;
      settled = true;
      if (shouldTraceReq) {
        const rawReqBody = reqCaptureChunks.length ? Buffer.concat(reqCaptureChunks).toString('utf8') : null;
        if (status !== 499) {
          const fullBodyBuffer = !replayBodyTruncated && replayBodyChunks.length
            ? Buffer.concat(replayBodyChunks)
            : null;
          saveReplayEntry(traceId, {
            traceId,
            method: String(req.method || 'GET').toUpperCase(),
            pathWithSearch: parsedUrl.pathname + parsedUrl.search,
            headers: { ...upstreamHeaders },
            bodyBuffer: fullBodyBuffer,
            bodyTruncated: replayBodyTruncated,
          });
        }
        if (traceHub) {
          traceHub.finishProxyRequest(traceId, {
            status,
            durationMs: performance.now() - startTime,
            error,
            reqBody: rawReqBody,
            resHeaders,
            resBody,
          });
        }
      }
    };

    if (chaosMatch) {
      if (chaosMatch.delayMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, chaosMatch.delayMs);
          if (typeof timer.unref === 'function') timer.unref();
          res.once('close', () => { clearTimeout(timer); resolve(); });
        });
        if (res.writableEnded || res.destroyed) {
          markFinished(499, 'Client closed during CHAOS delay');
          return;
        }
      }
      if (chaosMatch.status === 'abort') {
        markFinished(499, chaosSummary || '[CHAOS 주입] 연결 강제 종료');
        try { req.socket?.destroy(); } catch {}
        return;
      }
      if (typeof chaosMatch.status === 'number') {
        const errBody = JSON.stringify({
          error: 'Injected by Open View Chaos',
          chaosRuleId: chaosMatch.id,
          status: chaosMatch.status,
        });
        const chaosHeaders = {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-open-view-chaos': '1',
        };
        res.writeHead(chaosMatch.status, chaosHeaders);
        res.end(errBody);
        markFinished(chaosMatch.status, chaosSummary, chaosHeaders, errBody);
        return;
      }
    }

    const reqUiOrigin = (() => {
      try {
        if (req.headers.origin && /^(?:127\.0\.0\.1|localhost)$/.test(new URL(req.headers.origin).hostname)) {
          return req.headers.origin;
        }
      } catch {}
      return activeUiOrigin;
    })();

    const upstreamReq = client.request(
      {
        hostname: t.hostname,
        port: t.port,
        method: req.method,
        path: parsedUrl.pathname + parsedUrl.search,
        headers: upstreamHeaders,
      },
      (upstreamRes) => {
        const respHeaders = { ...upstreamRes.headers };
        delete respHeaders['x-frame-options'];
        let scriptNonce = null;
        if (typeof respHeaders['content-security-policy'] === 'string') {
          const adapted = adaptCspForLocalBridge(respHeaders['content-security-policy'], bridgeNonce);
          scriptNonce = adapted.scriptNonce;
          if (adapted.csp) respHeaders['content-security-policy'] = adapted.csp;
          else delete respHeaders['content-security-policy'];
        }
        if (typeof respHeaders.location === 'string' && isLoopbackTarget(respHeaders.location)) {
          const loc = new URL(respHeaders.location);
          const locPort = loc.port ? Number(loc.port) : loc.protocol === 'https:' ? 443 : 80;
          if (loc.protocol === t.protocol && locPort === t.port) {
            respHeaders.location = `http://${reqHost}` + loc.pathname + loc.search + loc.hash;
          }
        }

        if (req.headers['sec-fetch-dest'] === 'iframe' && typeof respHeaders.location === 'string' && isOAuthUrl(respHeaders.location)) {
          upstreamRes.resume();
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            ...(respHeaders['set-cookie'] ? { 'Set-Cookie': respHeaders['set-cookie'] } : {}),
          });
          res.end(oauthHandoffPage(respHeaders.location, activeUiOrigin, bridgeNonce));
          markFinished(upstreamRes.statusCode || 302, null, respHeaders, null);
          return;
        }

        const ctype = String(respHeaders['content-type'] || '');
        const isHtmlResponse = /\btext\/html\b/i.test(ctype);
        const isSseResponse = /\btext\/event-stream\b/i.test(ctype);

        if (isSseResponse) {
          let ttfbMs = null;
          let sseBuf = '';
          let frameCount = 0;
          const MAX_SSE_FRAMES = 80;
          const sseDecoder = new StringDecoder('utf8');
          if (shouldTraceReq && traceHub) {
            upstreamRes.on('data', (chunk) => {
              if (ttfbMs === null) {
                ttfbMs = Math.round((performance.now() - startTime) * 10) / 10;
              }
              if (frameCount >= MAX_SSE_FRAMES) return;
              sseBuf += sseDecoder.write(chunk);
              const parts = sseBuf.split(/\r?\n\r?\n/);
              sseBuf = parts.pop() || '';
              for (const rawFrame of parts) {
                if (frameCount >= MAX_SSE_FRAMES) break;
                const trimmed = rawFrame.trim();
                if (!trimmed || trimmed.startsWith(':')) continue;
                frameCount += 1;
                traceHub.recordStreamFrame({
                  kind: 'sse',
                  traceId,
                  url: parsedUrl.pathname,
                  direction: 'in',
                  ttfbMs,
                  index: frameCount,
                  data: trimmed.slice(0, 2048),
                });
              }
            });
          }
          res.writeHead(upstreamRes.statusCode || 200, respHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on('end', () => {
            if (shouldTraceReq && traceHub && sseBuf.trim() && frameCount < MAX_SSE_FRAMES) {
              frameCount += 1;
              traceHub.recordStreamFrame({
                kind: 'sse',
                traceId,
                url: parsedUrl.pathname,
                direction: 'in',
                ttfbMs,
                index: frameCount,
                data: sseBuf.trim().slice(0, 2048),
              });
            }
            markFinished(
              upstreamRes.statusCode || 200,
              null,
              respHeaders,
              `[SSE Stream · ${frameCount} frames${ttfbMs !== null ? ` · TTFB ${ttfbMs}ms` : ''}]`,
            );
          });
          upstreamRes.on('error', (err) => markFinished(502, err.message, respHeaders, null));
          return;
        }

        if (!isHtmlResponse) {
          const captureRes = shouldTraceReq && /\b(?:json|text\/plain|xml)\b/i.test(ctype);
          const resCapChunks = [];
          let resCapBytes = 0;
          let resCapTruncated = false;
          if (captureRes) {
            upstreamRes.on('data', (chunk) => {
              if (resCapBytes < MAX_CAPTURE_BYTES) {
                const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - resCapBytes);
                resCapChunks.push(slice);
                resCapBytes += slice.length;
                if (slice.length < chunk.length) resCapTruncated = true;
              } else {
                resCapTruncated = true;
              }
            });
          }
          res.writeHead(upstreamRes.statusCode || 200, respHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on('end', () => {
            let capturedResText = null;
            if (captureRes && resCapChunks.length) {
              try {
                const rawBuf = Buffer.concat(resCapChunks);
                capturedResText = decompressBody(rawBuf, respHeaders['content-encoding'], resCapTruncated).toString('utf8');
              } catch {
                const cEnc = String(respHeaders['content-encoding'] || '').toLowerCase();
                capturedResText = cEnc && cEnc !== 'identity'
                  ? `[Compressed ${cEnc} response body skipped]`
                  : Buffer.concat(resCapChunks).toString('utf8');
              }
            }
            markFinished(upstreamRes.statusCode || 200, null, respHeaders, capturedResText);
          });
          upstreamRes.on('error', (err) => markFinished(502, err.message, respHeaders, null));
          return;
        }

        const isChunkedUncompressedHtml =
          !respHeaders['content-encoding'] &&
          (/\bchunked\b/i.test(String(respHeaders['transfer-encoding'] || '')) || !respHeaders['content-length']);

        if (isChunkedUncompressedHtml) {
          delete respHeaders['content-length'];
          respHeaders['cache-control'] = 'no-store';
          res.writeHead(upstreamRes.statusCode || 200, respHeaders);
          const injector = createHtmlBridgeInjectorStream(reqUiOrigin, bridgeNonce, scriptNonce);
          upstreamRes.pipe(injector).pipe(res);
          injector.on('finish', () => markFinished(upstreamRes.statusCode || 200, null, respHeaders, null));
          upstreamRes.on('error', (err) => {
            injector.destroy();
            markFinished(502, err.message, respHeaders, null);
          });
          return;
        }

        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          try {
            const raw = Buffer.concat(chunks);
            const decoded = decompressBody(raw, respHeaders['content-encoding']);
            const html = decoded.toString('utf8');
            const injected = injectBridgeIntoHtml(html, reqUiOrigin, bridgeNonce, scriptNonce);
            const outBuf = Buffer.from(injected, 'utf8');

            delete respHeaders['content-encoding'];
            delete respHeaders['transfer-encoding'];
            respHeaders['content-length'] = String(outBuf.length);
            respHeaders['cache-control'] = 'no-store';

            res.writeHead(upstreamRes.statusCode || 200, respHeaders);
            res.end(outBuf);
            markFinished(upstreamRes.statusCode || 200, null, respHeaders, null);
          } catch (err) {
            markFinished(502, err.message, respHeaders, null);
            if (!res.headersSent) {
              res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Open View proxy HTML injection failed: ' + err.message);
            }
          }
        });
        upstreamRes.on('error', (err) => {
          markFinished(502, err.message, respHeaders, null);
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Upstream response error: ' + err.message);
          }
        });
      },
    );

    upstreamReq.on('error', (err) => {
      markFinished(502, err.message);
      if (res.headersSent) return;
      const html = `<!doctype html><html lang="ko"><meta charset="utf-8"><body style="font-family:system-ui,sans-serif;padding:32px;background:#f8fafc;color:#0f172a;">
        <h2 style="margin:0 0 8px;">대상 개발서버(${escapeHtmlSimple(t.origin)})에 연결할 수 없습니다</h2>
        <p style="color:#475569;font-size:14px;">오류: <code>${escapeHtmlSimple(err.message)}</code></p>
        <p style="color:#475569;font-size:13px;">대상 프로젝트(예: <code>npm run dev</code>)가 해당 포트에서 실행 중인지 확인한 뒤 다시 시도해 주세요.</p>
      </body></html>`;
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });

    res.on('close', () => {
      if (!settled && !res.writableEnded) {
        upstreamReq.destroy();
        markFinished(499, 'Client aborted request');
      }
    });

    req.pipe(upstreamReq);
  });

  // WebSocket HMR / Realtime upgrade tunneling on loopback only (enforce Host + Origin, rewrite Origin & strip ov_session)
  server.on('upgrade', (req, clientSocket, head) => {
    const reqHost = req.headers.host || '';
    if (reqHost !== `127.0.0.1:${actualProxyPort}` && reqHost !== `localhost:${actualProxyPort}`) {
      clientSocket.destroy();
      return;
    }
    const reqOrigin = req.headers.origin;
    if (
      reqOrigin &&
      reqOrigin !== `http://127.0.0.1:${actualProxyPort}` &&
      reqOrigin !== `http://localhost:${actualProxyPort}`
    ) {
      clientSocket.destroy();
      return;
    }
    const t = currentTarget;
    const onConnect = () => {
      let rawReq = `${req.method || 'GET'} ${req.url || '/'} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const kl = k.toLowerCase();
        let val = v;
        if (kl === 'host') val = t.hostHeader;
        else if (kl === 'origin') val = t.origin;
        else if (kl === 'cookie') {
          const cleaned = stripOvSessionCookie(Array.isArray(v) ? v.join('; ') : v);
          if (!cleaned) continue;
          val = cleaned;
        }
        if (Array.isArray(val)) {
          for (const item of val) rawReq += `${k}: ${item}\r\n`;
        } else {
          rawReq += `${k}: ${val}\r\n`;
        }
      }
      rawReq += '\r\n';
      upstreamSocket.write(rawReq);
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    };

    const upstreamSocket =
      t.protocol === 'https:'
        ? tls.connect({ host: t.hostname, port: t.port, servername: t.hostname }, onConnect)
        : net.connect({ host: t.hostname, port: t.port }, onConnect);

    upstreamSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstreamSocket.destroy());
  });

  async function listen(port = 0) {
    await new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      server.once('error', onErr);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onErr);
        const addr = server.address();
        actualProxyPort = typeof addr === 'object' && addr ? addr.port : port;
        actualProxyOrigin = `http://127.0.0.1:${actualProxyPort}`;
        resolve();
      });
    });
    return {
      proxyPort: actualProxyPort,
      proxyUrl: actualProxyOrigin,
      targetUrl: currentTarget.origin,
      bridgeNonce,
    };
  }

  async function close() {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    listen,
    close,
    setTarget,
    setUiOrigin,
    setProjectRoot,
    getReplayableRequest: (traceId) => replayCache.get(traceId) || null,
    clearReplayCache: () => replayCache.clear(),
    getInfo: () => ({
      proxyPort: actualProxyPort,
      proxyUrl: actualProxyOrigin,
      targetUrl: currentTarget.origin,
      bridgeNonce,
    }),
  };
}
