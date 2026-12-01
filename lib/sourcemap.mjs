import { isLoopbackTarget } from './proxy.mjs';

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

const MAX_MAP_BYTES = 4 * 1024 * 1024;
const VALID_MAP_TTL_MS = 10_000;
const FAILED_MAP_TTL_MS = 4_000;
const mapCache = new Map();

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

export function normalizeSourcePath(rawSource) {
  if (!rawSource) return '';
  let s = String(rawSource).replace(/\\/g, '/');
  s = s.replace(/^webpack:\/\/(?:[^/]*)\//, '');
  s = s.replace(/^turbopack:\/\/\[[^\]]+\]\//, '');
  s = s.replace(/^file:\/\/\/[A-Za-z]:\//, '');
  s = s.replace(/^file:\/\//, '');
  s = s.replace(/^\.\//, '');
  const srcIdx = s.lastIndexOf('/src/');
  if (srcIdx >= 0) s = s.slice(srcIdx + 1);
  return s;
}

export function resolveOriginalPosition(rawMap, genLine1Based, genCol0Based = 0) {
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
    file: normalizeSourcePath(rawFile),
    line: match.origLine + 1,
    column: match.origCol + 1,
    name: match.nameIdx >= 0 ? rawMap.names?.[match.nameIdx] || null : null,
  };
}

async function fetchSourceMapForAsset(assetUrl, proxyOrigin) {
  if (!proxyOrigin || !isLoopbackTarget(proxyOrigin)) return null;
  let u;
  try {
    u = new URL(assetUrl, proxyOrigin);
  } catch {
    return null;
  }
  if (u.origin !== proxyOrigin) return null;
  const mapUrl = `${u.origin}${u.pathname}.map`;
  const cached = mapCache.get(mapUrl);
  const now = Date.now();
  if (cached) {
    const ttl = cached.failed ? FAILED_MAP_TTL_MS : VALID_MAP_TTL_MS;
    if (now - cached.ts < ttl) {
      return cached.parsed;
    }
    mapCache.delete(mapUrl);
  }

  const cacheSet = (entry) => {
    if (mapCache.size >= 40) {
      const oldest = mapCache.keys().next().value;
      if (oldest) mapCache.delete(oldest);
    }
    mapCache.set(mapUrl, entry);
  };

  try {
    const res = await fetch(mapUrl, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) {
      cacheSet({ parsed: null, failed: true, ts: Date.now() });
      return null;
    }
    const contentLen = Number(res.headers.get('content-length') || '0');
    if (contentLen > MAX_MAP_BYTES) return null;

    let text;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_MAP_BYTES) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
      text = Buffer.concat(chunks).toString('utf8');
    } else {
      text = await res.text();
      if (text.length > MAX_MAP_BYTES) return null;
    }

    const parsed = JSON.parse(text);
    cacheSet({ parsed, failed: false, ts: Date.now() });
    return parsed;
  } catch {
    cacheSet({ parsed: null, failed: true, ts: Date.now() });
    return null;
  }
}

export async function resolveStackFrames(stackText, { proxyOrigin } = {}) {
  const lines = String(stackText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 12);
  const out = [];

  for (const rawLine of lines) {
    const m = /(https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/[^\s):]+\.(?:js|mjs|cjs)):(\d+):(\d+)/i.exec(rawLine);
    if (!m) {
      out.push({ raw: rawLine, resolved: false });
      continue;
    }
    const [, assetUrl, lineStr, colStr] = m;
    const rawMap = await fetchSourceMapForAsset(assetUrl, proxyOrigin);
    if (!rawMap) {
      out.push({ raw: rawLine, resolved: false });
      continue;
    }
    const pos = resolveOriginalPosition(rawMap, Number(lineStr), Math.max(0, Number(colStr) - 1));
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
