import fs from 'node:fs/promises';
import path from 'node:path';
import { redactConfigLines } from './redact.mjs';
import { isBloatPath, isAlwaysSkippedPath, hasAppSourceDir, isRouteEntryFile } from './scanner.mjs';

const ALLOWED_SOURCE_EXTS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.html',
  '.sql',
  '.vue',
  '.svelte',
  '.astro',
  '.dart',
  '.kt',
  '.kts',
  '.java',
  '.swift',
  '.xml',
  '.yaml',
  '.yml',
  '.gradle',
]);

const PUBLIC_ENV_PREFIX_RE = /^(?:NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_|NUXT_PUBLIC_|EXPO_PUBLIC_)/;
const PUBLIC_SECRET_RISK_RE = /(?:SERVICE_ROLE|SECRET|PRIVATE_KEY|DATABASE_URL|DB_URL|POSTGRES|PRISMA|ADMIN_KEY|MASTER_KEY|WEBHOOK_SECRET|OPENAI_API_KEY|ANTHROPIC_API_KEY|STRIPE_SECRET)/i;
const PUBLIC_SAFE_KEY_ALLOWLIST_RE = /(?:_FIREBASE_API_KEY|_SUPABASE_ANON_KEY|_SUPABASE_PUBLISHABLE_KEY|_STRIPE_PUBLISHABLE_KEY|_POSTHOG_KEY|_MAPBOX_ACCESS_TOKEN)$/i;
const RUNTIME_BUILTIN_ENV_KEYS = new Set(['NODE_ENV', 'PORT', 'HOST', 'TZ', 'CI', 'DEBUG', 'VERCEL', 'VERCEL_URL', 'NEXT_RUNTIME']);

const ENV_FILES = ['.env.development.local', '.env.local', '.env.development', '.env', '.env.example'];
const MAX_ENV_BYTES = 64 * 1024;
const DB_KEY_RE = /^(?:DATABASE|DIRECT|POSTGRES|PG|REDIS|SUPABASE|MYSQL|MONGO|PRISMA)(?:_[A-Z0-9]+)*$|_(?:DATABASE|DB|REDIS|POSTGRES|SUPABASE)_(?:URL|URI)$/i;
const FIREBASE_DB_KEY_RE = /^(?:FIREBASE_PROJECT_ID|(?:NEXT_PUBLIC_|VITE_(?:APP_)?|REACT_APP_|PUBLIC_|EXPO_PUBLIC_)?FIREBASE_(?:PROJECT_ID|DATABASE_URL|AUTH_DOMAIN|API_KEY|CONFIG|CREDENTIALS)|FIRESTORE_EMULATOR_HOST|FIREBASE_DATABASE_EMULATOR_HOST|GOOGLE_APPLICATION_CREDENTIALS)$/i;
const FIREBASE_JSON_KEY_RE = /FIREBASE_(?:CONFIG|CREDENTIALS)$/i;
const DB_PROTOCOLS = new Set(['postgres:', 'postgresql:', 'redis:', 'rediss:', 'mysql:', 'mysql2:', 'mongodb:', 'mongodb+srv:']);

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function detectLanguage(ext) {
  switch (ext.toLowerCase()) {
    case '.sql':
      return 'sql';
    case '.json':
      return 'json';
    case '.css':
    case '.scss':
    case '.sass':
    case '.less':
      return 'css';
    case '.html':
    case '.vue':
    case '.svelte':
    case '.astro':
      return 'html';
    case '.dart':
      return 'dart';
    case '.kt':
    case '.kts':
      return 'kotlin';
    case '.java':
      return 'java';
    case '.swift':
      return 'swift';
    case '.xml':
      return 'xml';
    case '.yaml':
    case '.yml':
      return 'yaml';
    case '.gradle':
      return 'gradle';
    default:
      return 'ts';
  }
}

export async function readProjectSource(root, relPath, { maxBytes = 512 * 1024 } = {}) {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) {
    throw httpError('Invalid source path.', 400);
  }
  const normalized = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('/')) {
    throw httpError('Absolute paths are not permitted.', 403);
  }
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (!segments.length) throw httpError('Empty source path.', 400);
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.startsWith('.') || seg === 'node_modules') {
      throw httpError('Access to hidden or restricted path segments is denied.', 403);
    }
  }
  const cleanRel = segments.join('/');
  const ext = path.extname(cleanRel).toLowerCase();
  if (!ALLOWED_SOURCE_EXTS.has(ext)) {
    throw httpError('File extension is not permitted for source viewing.', 403);
  }

  const resolvedRoot = await fs.realpath(root);
  const candidate = path.resolve(resolvedRoot, ...segments);

  let lst;
  try {
    lst = await fs.lstat(candidate);
  } catch {
    throw httpError('Source file not found.', 404);
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw httpError('Symbolic links and non-file targets cannot be read.', 403);
  }
  const effectiveMaxBytes = isRouteEntryFile(cleanRel) ? Math.max(maxBytes, 2 * 1024 * 1024) : maxBytes;
  if (lst.size > effectiveMaxBytes) {
    throw httpError('Source file exceeds byte limit.', 413);
  }

  const real = await fs.realpath(candidate);
  const relCheck = path.relative(resolvedRoot, real);
  if (relCheck.startsWith('..' + path.sep) || relCheck === '..' || path.isAbsolute(relCheck)) {
    throw httpError('Resolved source path escapes project root.', 403);
  }

  let content = await fs.readFile(real, 'utf8');
  if (ext === '.json') {
    const looksLikeCredFile = /(?:^|\/)(?:service[-_]?account|firebase[-_]?admin|credentials?|secrets?)[^/]*\.json$/i.test(cleanRel);
    try {
      const parsedJson = JSON.parse(content);
      const hasSecretField = (obj) => {
        if (!obj || typeof obj !== 'object') return false;
        for (const [k, v] of Object.entries(obj)) {
          if (/private_key|client_secret|refresh_token|api_key|secret_key|password/i.test(k)) return true;
          if (v && typeof v === 'object' && hasSecretField(v)) return true;
        }
        return false;
      };
      if (looksLikeCredFile || hasSecretField(parsedJson)) {
        const scrubJson = (obj) => {
          if (obj === null || typeof obj !== 'object') return '[REDACTED]';
          if (Array.isArray(obj)) return obj.map(scrubJson);
          const out = {};
          for (const [k, v] of Object.entries(obj)) {
            if (/type|project_id|client_email|client_id|auth_uri|token_uri/i.test(k) && typeof v === 'string') {
              out[k] = k === 'client_email' ? v.replace(/^[^@]+/, '***') : v;
            } else {
              out[k] = typeof v === 'object' && v !== null ? scrubJson(v) : '[REDACTED]';
            }
          }
          return out;
        };
        content = JSON.stringify(scrubJson(parsedJson), null, 2);
      }
    } catch {
      if (looksLikeCredFile) {
        content = '// Redacted credential JSON file';
      }
    }
  } else if (ext === '.xml' || ext === '.yaml' || ext === '.yml' || ext === '.gradle' || cleanRel.toLowerCase().endsWith('.gradle.kts')) {
    content = redactConfigLines(content, ext);
  }
  const rawLines = content.replace(/\r\n/g, '\n').split('\n');
  return {
    file: cleanRel,
    totalLines: rawLines.length,
    language: detectLanguage(ext),
    entries: rawLines.map((text, idx) => ({ n: idx + 1, text })),
  };
}

export function maskEnvValue(key, rawValue) {
  const val = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!val) {
    return { maskedValue: '(not set)', isUrl: false, dbProfile: null };
  }
  const looksLikeUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(val);
  if (looksLikeUrl && DB_KEY_RE.test(String(key || ''))) {
    try {
      let sanitizedInput = val;
      const protoEnd = val.indexOf('://');
      const rest = val.slice(protoEnd + 3);
      const lastAt = rest.lastIndexOf('@');
      if (lastAt >= 0) {
        const afterAt = rest.slice(lastAt + 1);
        const beforeAt = rest.slice(0, lastAt);
        const colonIdx = beforeAt.indexOf(':');
        const safeUser = colonIdx >= 0 ? 'user:redacted' : 'user';
        sanitizedInput = `${val.slice(0, protoEnd + 3)}${safeUser}@${afterAt}`;
      }
      const u = new URL(sanitizedInput);
      const protoLower = u.protocol.toLowerCase();
      const isDbProto = DB_PROTOCOLS.has(protoLower) || /supabase\.co$/i.test(u.hostname);
      if (u.hostname && isDbProto) {
        const cleanPath = u.pathname && u.pathname !== '/' ? u.pathname : '';
        const maskedHost = /supabase\.co$/i.test(u.hostname) && !/pooler/i.test(u.hostname)
          ? '***.supabase.co'
          : u.hostname;
        const endpoint = `${u.protocol}//***@${maskedHost}${u.port ? ':' + u.port : ''}${cleanPath}`;
        let provider = u.protocol.replace(/:$/, '').toUpperCase();
        if (/^postgres/i.test(u.protocol)) provider = 'PostgreSQL';
        else if (/^redis/i.test(u.protocol)) provider = 'Redis';
        else if (/^mysql/i.test(u.protocol)) provider = 'MySQL';
        else if (/^mongodb/i.test(u.protocol)) provider = 'MongoDB';
        if (/supabase/i.test(u.hostname)) provider = 'Supabase PostgreSQL';
        const isLocal = ['127.0.0.1', 'localhost', '::1', 'postgres', 'db'].includes(u.hostname.toLowerCase());
        let poolerMode = 'Direct';
    const port = u.port || (u.protocol.startsWith('postgres') ? '5432' : '');
    if (port === '6543' || /pgbouncer=true/i.test(u.search)) {
      poolerMode = 'Transaction Pooler';
    } else if (/pooler/i.test(u.hostname)) {
      poolerMode = port === '5432' ? 'Session Pooler' : 'Transaction Pooler';
    }
        return {
          maskedValue: endpoint,
          isUrl: true,
          dbProfile: {
            provider,
            host: maskedHost,
            port: u.port || null,
            database: cleanPath.replace(/^\/+/, '') || null,
            isLocal,
            poolerMode,
          },
        };
      }
    } catch {
      // Fall through to full opaque redaction on parse failure.
    }
  }
  return {
    maskedValue: '•••••••• (configured)',
    isUrl: false,
    dbProfile: null,
  };
}

function parseEnvLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const cleaned = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
  const eqIdx = cleaned.indexOf('=');
  if (eqIdx <= 0) return null;
  const key = cleaned.slice(0, eqIdx).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;
  let val = cleaned.slice(eqIdx + 1).trim();
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    val = val.slice(1, -1);
  } else {
    const hashIdx = val.indexOf(' #');
    if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
  }
  return { key, val };
}

export async function inspectEnvMetadata(root, { envRefs = [], resources = [] } = {}) {
  const resolvedRoot = await fs.realpath(root);
  const envFilesDetected = [];
  const envEntries = new Map();

  for (const fname of ENV_FILES) {
    const candidate = path.join(resolvedRoot, fname);
    try {
      const lst = await fs.lstat(candidate);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_ENV_BYTES) continue;
      const real = await fs.realpath(candidate);
      const relCheck = path.relative(resolvedRoot, real);
      if (relCheck.startsWith('..' + path.sep) || path.isAbsolute(relCheck)) continue;

      envFilesDetected.push(fname);
      const isExample = fname === '.env.example';
      const rawText = await fs.readFile(real, 'utf8');
      for (const line of rawText.replace(/\r\n/g, '\n').split('\n')) {
        const parsed = parseEnvLine(line);
        if (!parsed) continue;
        const { key, val } = parsed;
        const masked = maskEnvValue(key, val);
        const prev = envEntries.get(key);
        let configured = !isExample && val.length > 0;
        let firebaseJsonRemote = false;
        if (configured && FIREBASE_JSON_KEY_RE.test(key)) {
          try {
            const fbObj = JSON.parse(val);
            if (fbObj && typeof fbObj === 'object' && !Array.isArray(fbObj)) {
              const hasRemoteFields = Boolean(
                (typeof fbObj.projectId === 'string' && fbObj.projectId.trim()) ||
                (typeof fbObj.project_id === 'string' && fbObj.project_id.trim()) ||
                (typeof fbObj.databaseURL === 'string' && fbObj.databaseURL.trim()) ||
                (typeof fbObj.apiKey === 'string' && fbObj.apiKey.trim()),
              );
              const isLocalUrl = typeof fbObj.databaseURL === 'string' && /^https?:\/\/(?:localhost|127\.0\.0\.1)\b/i.test(fbObj.databaseURL);
              if (!hasRemoteFields) configured = false;
              else if (!isLocalUrl) firebaseJsonRemote = true;
            }
          } catch {
            // Non-JSON string value (e.g. path or opaque token): keep configured=true
          }
        }
        // Prefer real configured .env/.env.local values over .env.example placeholders
        if (!prev || (prev.isExample && !isExample)) {
          envEntries.set(key, {
            key,
            maskedValue: isExample ? `(example) ${masked.maskedValue}` : masked.maskedValue,
            configured,
            sourceFile: fname,
            isExample,
            dbProfile: isExample ? null : masked.dbProfile,
            firebaseJsonRemote,
          });
        }
      }
    } catch {
      // Optional .env file missing or unreadable.
    }
  }

  const locationsByKey = new Map();
  // Script/test/fixture and nested-worktree refs are not app config; keep them only for script-only projects.
  const skipBloat = await hasAppSourceDir(resolvedRoot);
  for (const ref of envRefs) {
    if (!ref?.key) continue;
    const refFile = String(ref.file || '').split(path.sep).join('/');
    if (/(?:^|\/)\.claude\/worktrees\//.test(refFile)) continue;
    if (isAlwaysSkippedPath(refFile)) continue;
    if (skipBloat && isBloatPath(refFile)) continue;
    if (!locationsByKey.has(ref.key)) locationsByKey.set(ref.key, []);
    locationsByKey.get(ref.key).push({
      file: ref.file,
      line: ref.line,
      hasFallback: Boolean(ref.hasFallback),
      isClientComponent: Boolean(ref.isClientComponent),
      sourceObj: ref.sourceObj || 'process.env',
    });
  }

  const allKeys = new Set([...envEntries.keys(), ...locationsByKey.keys()]);
  const variables = [];
  const dbConnections = [];
  const envDiagnostics = [];
  const seenDbEndpoints = new Set();

  for (const key of allKeys) {
    const meta = envEntries.get(key);
    const locations = locationsByKey.get(key) || [];
    const isDbConnection = Boolean(meta?.dbProfile) || DB_KEY_RE.test(key) || FIREBASE_DB_KEY_RE.test(key);
    const isConfigured = Boolean(meta?.configured);
    variables.push({
      key,
      maskedValue: meta ? meta.maskedValue : '(referenced in code, not in scanned .env)',
      configured: isConfigured,
      sourceFile: meta ? meta.sourceFile : null,
      locations: locations.map(({ file, line, sourceObj }) => (sourceObj && sourceObj !== 'process.env' ? { file, line, sourceObj } : { file, line })),
      isDbConnection,
    });

    if (PUBLIC_ENV_PREFIX_RE.test(key) && PUBLIC_SECRET_RISK_RE.test(key) && !PUBLIC_SAFE_KEY_ALLOWLIST_RE.test(key)) {
      envDiagnostics.push({
        id: `env-diag:public-secret:${key}`,
        kind: 'public-secret-exposure',
        severity: 'error',
        key,
        file: locations[0]?.file || meta?.sourceFile || null,
        line: locations[0]?.line || 1,
        summary: `공개 클라이언트 접두사 키(${key})에 서버 전용 비밀/DB 식별자가 포함됨 — 브라우저 번들 노출 위험`,
      });
    }

    const clientLeakLoc = locations.find(
      (l) => l.isClientComponent && l.sourceObj === 'process.env' && key !== 'NODE_ENV' && !PUBLIC_ENV_PREFIX_RE.test(key),
    );
    if (clientLeakLoc) {
      envDiagnostics.push({
        id: `env-diag:client-env:${key}:${clientLeakLoc.file}:${clientLeakLoc.line}`,
        kind: 'server-env-in-client',
        severity: 'warning',
        key,
        file: clientLeakLoc.file,
        line: clientLeakLoc.line,
        summary: `'use client' 파일(${clientLeakLoc.file}:${clientLeakLoc.line})에서 비공개 process.env.${key} 참조 — 클라이언트 번들에서 undefined 처리됨`,
      });
    }

    const missingLoc = !isConfigured && !RUNTIME_BUILTIN_ENV_KEYS.has(key)
      ? locations.find((l) => !l.hasFallback && (l.sourceObj === 'process.env' || l.sourceObj === 'import.meta.env'))
      : null;
    if (missingLoc) {
      envDiagnostics.push({
        id: `env-diag:missing:${key}`,
        kind: 'missing-required-env',
        severity: 'warning',
        key,
        file: missingLoc.file,
        line: missingLoc.line,
        summary: `기본값 없이 참조된 환경변수(${key})가 실제 .env* 파일에 설정되지 않음 (${missingLoc.file}:${missingLoc.line})`,
      });
    }

    if (meta?.dbProfile) {
      const ep = meta.maskedValue;
      if (!seenDbEndpoints.has(ep)) {
        seenDbEndpoints.add(ep);
        dbConnections.push({
          id: 'env-db:' + key,
          name: `${meta.dbProfile.provider} (${key})`,
          provider: meta.dbProfile.provider,
          endpoint: ep,
          source: `${meta.sourceFile} · ${key}`,
          poolerMode: meta.dbProfile.poolerMode,
          status: meta.dbProfile.isLocal ? 'configured-local' : 'configured-remote',
        });
      }
    }
  }

  const firebaseKeys = [...allKeys].filter((k) => FIREBASE_DB_KEY_RE.test(k));
  const configuredFirebaseKeys = firebaseKeys.filter((k) => envEntries.get(k)?.configured);
  if (configuredFirebaseKeys.length > 0) {
    const hasEmulator = configuredFirebaseKeys.some((k) => /EMULATOR_HOST$/i.test(k));
    const sourceKey =
      configuredFirebaseKeys.find((k) => /PROJECT_ID$/i.test(k)) ||
      configuredFirebaseKeys.find((k) => /DATABASE_URL$/i.test(k)) ||
      configuredFirebaseKeys[0];
    const sourceFile = envEntries.get(sourceKey)?.sourceFile || '.env';
    dbConnections.push({
      id: 'env-db:firebase',
      name: `Firebase / Firestore (${configuredFirebaseKeys.length} keys)`,
      provider: 'Firebase / Firestore',
      endpoint: hasEmulator ? 'emulator-host (configured)' : 'firestore.googleapis.com (configured)',
      source: `${sourceFile} · ${sourceKey}`,
      poolerMode: 'Serverless (HTTP / gRPC)',
      status: hasEmulator ? 'configured-local' : 'configured-remote',
    });
  }

  for (const res of resources) {
    if (!res?.label) continue;
    dbConnections.push({
      id: res.id || 'sdk:' + res.label,
      name: res.label,
      provider: res.label,
      endpoint: '(static SDK import — runtime target depends on env)',
      source: 'package import (AST)',
      poolerMode: 'unknown',
      status: res.status || 'dependency-only',
    });
  }

  variables.sort((a, b) => {
    if (a.isDbConnection !== b.isDbConnection) return a.isDbConnection ? -1 : 1;
    if (a.configured !== b.configured) return a.configured ? -1 : 1;
    return a.key.localeCompare(b.key);
  });

  return {
    envFilesDetected,
    variables,
    dbConnections,
    envDiagnostics,
  };
}
