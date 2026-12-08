import { isLoopbackTarget } from './proxy.mjs';

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

const MAX_MAP_BYTES = 4 * 1024 * 1024;
const MAX_ASSET_BYTES = 6 * 1024 * 1024;
const VALID_MAP_TTL_MS = 10_000;
const FAILED_MAP_TTL_MS = 4_000;
const mapCache = new Map();

function effectivePort(u) {
  if (u.port) return String(u.port);
  return u.protocol === 'https:' ? '443' : '80';
}

export function isEquivalentLoopbackOrigin(candidateUrl, referenceOrigin) {
  if (!candidateUrl || !referenceOrigin) return false;
  if (!isLoopbackTarget(candidateUrl) || !isLoopbackTarget(referenceOrigin)) return false;
  try {
    const a = new URL(candidateUrl);
    const b = new URL(referenceOrigin);
    return a.protocol === b.protocol && effectivePort(a) === effectivePort(b);
  } catch {
    return false;
  }
}

function findMatchingReferenceOrigin(candidateUrl, allowedOrigins) {
  for (const ref of allowedOrigins) {
    if (isEquivalentLoopbackOrigin(candidateUrl, ref)) return ref;
  }
  return null;
}

function normalizeToReferenceHost(rawUrl, referenceOrigin) {
  const u = new URL(rawUrl, referenceOrigin);
  const ref = new URL(referenceOrigin);
  u.hostname = ref.hostname;
  return u;
}

function decodeVlqSegment(str, startIdx, state) {
  let idx = startIdx;
  const values = [];
  while (idx < str.length) {
    const ch = str.charCodeAt(idx);
    if (ch === 44 || ch === 59) break; // ',' or ';'
    let result = 0;
    let shift = 0;
    let continuation = true;
    while (continuation && idx < str.length) {
      const code = str.charCodeAt(idx++);
      const digit = code < 128 ? B64_LOOKUP[code] : 255;
      if (digit === 255) throw new Error('Invalid base64 VLQ character in source map');
      continuation = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    const isNeg = (result & 1) === 1;
    const shifted = result >> 1;
    values.push(isNeg ? -shifted : shifted);
  }
  if (values.length === 0) return { nextIdx: idx, seg: null };
  state.genCol += values[0];
  if (values.length >= 4) {
    state.sourceIdx += values[1];
    state.origLine += values[2];
    state.origCol += values[3];
    if (values.length >= 5) state.nameIdx += values[4];
    return {
      nextIdx: idx,
      seg: {
        genCol: state.genCol,
        sourceIdx: state.sourceIdx,
        origLine: state.origLine,
        origCol: state.origCol,
        nameIdx: values.length >= 5 ? state.nameIdx : -1,
      },
    };
  }
  return {
    nextIdx: idx,
    seg: { genCol: state.genCol, sourceIdx: -1, origLine: -1, origCol: -1, nameIdx: -1 },
  };
}

export function decodeMappings(mappingsStr) {
  const lines = [];
  const state = { genCol: 0, sourceIdx: 0, origLine: 0, origCol: 0, nameIdx: 0 };
  let curLine = [];
  let i = 0;
  const len = String(mappingsStr || '').length;

  while (i < len) {
    const code = mappingsStr.charCodeAt(i);
    if (code === 59) {
      lines.push(curLine);
      curLine = [];
      state.genCol = 0;
      i++;
    } else if (code === 44) {
      i++;
    } else {
      const { nextIdx, seg } = decodeVlqSegment(mappingsStr, i, state);
      if (seg) curLine.push(seg);
      i = nextIdx;
    }
  }
  lines.push(curLine);
  return lines;
}

export function normalizeSourcePath(rawSource, projectRoot = '') {
  if (!rawSource) return '';
  let s = String(rawSource).split('?')[0].split('#')[0].replace(/\\/g, '/');
  s = s.replace(/^webpack:\/\/(?:[^/]*)\//, '');
  s = s.replace(/^turbopack:\/\/\[[^\]]+\]\//, '');
  s = s.replace(/^\/@fs\//, '');
  s = s.replace(/^file:\/\/\/([A-Za-z]:\/)/, '$1');
  s = s.replace(/^file:\/\//, '');
  if (projectRoot) {
    const normRoot = String(projectRoot).replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    if (s.toLowerCase().startsWith(normRoot.toLowerCase())) {
      s = s.slice(normRoot.length);
    }
  }
  s = s.replace(/^[A-Za-z]:\//, '');
  s = s.replace(/^\.\//, '');
  const srcIdx = s.lastIndexOf('/src/');
  if (srcIdx >= 0) s = s.slice(srcIdx + 1);
  if (s.split('/').some((seg) => seg === '..')) return '';
  return s;
}

export function resolveOriginalPosition(rawMap, genLine1Based, genCol0Based = 0, projectRoot = '') {
  if (!rawMap || typeof rawMap !== 'object' || typeof rawMap.mappings !== 'string') return null;
  if (!rawMap._decodedLines) {
    rawMap._decodedLines = decodeMappings(rawMap.mappings);
  }
  const lineIdx = Math.max(0, Number(genLine1Based) - 1);
  const segs = rawMap._decodedLines[lineIdx];
  if (!segs || !segs.length) return null;

  let lo = 0;
  let hi = segs.length - 1;
  let match = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].genCol <= genCol0Based) {
      match = segs[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!match || match.sourceIdx < 0) return null;
  const rawFile = rawMap.sources?.[match.sourceIdx] || '';
  return {
    file: normalizeSourcePath(rawFile, projectRoot),
    line: match.origLine + 1,
    column: match.origCol + 1,
    name: match.nameIdx >= 0 ? rawMap.names?.[match.nameIdx] || null : null,
  };
}

async function readBoundedText(res, maxBytes) {
  const contentLen = Number(res.headers.get('content-length') || '0');
  if (contentLen > maxBytes) return null;

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return null;
  return text;
}

function parseInlineSourceMapDataUrl(ref) {
  const m = /^data:application\/json(?:;charset=[^;]+)?;base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(ref || '').trim());
  if (!m) return null;
  const b64 = m[1].replace(/\s+/g, '');
  if (b64.length > Math.ceil((MAX_MAP_BYTES * 4) / 3)) return null;
  try {
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    if (Buffer.byteLength(decoded, 'utf8') > MAX_MAP_BYTES) return null;
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' && typeof parsed.mappings === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function extractSourceMappingUrl(code) {
  const text = String(code || '');
  const tail = text.length > 65536 ? text.slice(-65536) : text;
  const matches = [...tail.matchAll(/\/\/[#@]\s*sourceMappingURL=([^\s*]+)/g)];
  if (!matches.length) return null;
  return matches[matches.length - 1][1].trim();
}

async function fetchJsonMap(mapUrl) {
  try {
    const res = await fetch(mapUrl, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const text = await readBoundedText(res, MAX_MAP_BYTES);
    if (!text) return null;
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && typeof parsed.mappings === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

async function fetchSourceMapForAsset(assetUrl, allowedOrigins) {
  const validRefs = (Array.isArray(allowedOrigins) ? allowedOrigins : []).filter((o) => isLoopbackTarget(o));
  if (!validRefs.length) return null;

  let parsedAsset;
  try {
    parsedAsset = new URL(assetUrl);
  } catch {
    return null;
  }
  const refOrigin = findMatchingReferenceOrigin(parsedAsset.href, validRefs);
  if (!refOrigin) return null;

  const normAsset = normalizeToReferenceHost(parsedAsset.href, refOrigin);
  const cacheKey = `${normAsset.origin}${normAsset.pathname}${normAsset.search}`;
  const cached = mapCache.get(cacheKey);
  const now = Date.now();
  if (cached) {
    const ttl = cached.failed ? FAILED_MAP_TTL_MS : VALID_MAP_TTL_MS;
    if (now - cached.ts < ttl) return cached.parsed;
    mapCache.delete(cacheKey);
  }

  const cacheSet = (entry) => {
    if (mapCache.size >= 40) {
      const oldest = mapCache.keys().next().value;
      if (oldest) mapCache.delete(oldest);
    }
    mapCache.set(cacheKey, entry);
  };

  try {
    const preferAssetFirst = Boolean(normAsset.search) || /\.(?:tsx?|jsx)$/i.test(normAsset.pathname);

    const tryFromAsset = async () => {
      const res = await fetch(normAsset.href, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return null;
      const headerRef = res.headers.get('sourcemap') || res.headers.get('x-sourcemap');
      let ref = headerRef ? headerRef.trim() : null;
      if (!ref) {
        const bodyText = await readBoundedText(res, MAX_ASSET_BYTES);
        if (!bodyText) return null;
        ref = extractSourceMappingUrl(bodyText);
      } else {
        res.body?.cancel?.().catch(() => {});
      }
      if (!ref) return null;
      if (/^data:/i.test(ref)) {
        return parseInlineSourceMapDataUrl(ref);
      }
      let resolvedRef;
      try {
        resolvedRef = new URL(ref, normAsset.href);
      } catch {
        return null;
      }
      if (!isEquivalentLoopbackOrigin(resolvedRef.href, refOrigin)) return null;
      return fetchJsonMap(normalizeToReferenceHost(resolvedRef.href, refOrigin).href);
    };

    const tryDirectMap = async () => fetchJsonMap(`${normAsset.origin}${normAsset.pathname}.map`);

    let parsed = preferAssetFirst ? await tryFromAsset() : await tryDirectMap();
    if (!parsed) {
      parsed = preferAssetFirst ? await tryDirectMap() : await tryFromAsset();
    }

    cacheSet({ parsed: parsed || null, failed: !parsed, ts: Date.now() });
    return parsed || null;
  } catch {
    cacheSet({ parsed: null, failed: true, ts: Date.now() });
    return null;
  }
}

export async function resolveStackFrames(stackText, { proxyOrigin = null, allowedOrigins = [], projectRoot = '' } = {}) {
  const origins = [...new Set([proxyOrigin, ...(Array.isArray(allowedOrigins) ? allowedOrigins : [])].filter(Boolean))];
  const lines = String(stackText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 12);
  const out = [];
  const frameRe = /(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/[^\s):]+?\.(?:[cm]?[jt]sx?)(?:\?[^\s):]*)?):(\d+):(\d+)/i;

  for (const rawLine of lines) {
    const m = frameRe.exec(rawLine);
    if (!m) {
      out.push({ raw: rawLine, resolved: false });
      continue;
    }
    const [, assetUrl, lineStr, colStr] = m;
    const rawMap = await fetchSourceMapForAsset(assetUrl, origins);
    if (!rawMap) {
      out.push({ raw: rawLine, resolved: false });
      continue;
    }
    const pos = resolveOriginalPosition(rawMap, Number(lineStr), Math.max(0, Number(colStr) - 1), projectRoot);
    if (!pos || !pos.file) {
      out.push({ raw: rawLine, resolved: false });
      continue;
    }
    out.push({
      raw: rawLine,
      resolved: true,
      file: pos.file,
      line: pos.line,
      column: pos.column,
      name: pos.name,
    });
  }
  return out;
}
