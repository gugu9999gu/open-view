import fs from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_SOURCE_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.html',
  '.sql',
]);

const ENV_FILES = ['.env.local', '.env', '.env.development', '.env.example'];
const MAX_ENV_BYTES = 64 * 1024;
const DB_KEY_RE = /^(?:DATABASE|DIRECT|POSTGRES|PG|REDIS|SUPABASE|MYSQL|MONGO|PRISMA)(?:_[A-Z0-9]+)*$|_(?:DATABASE|DB|REDIS|POSTGRES|SUPABASE)_(?:URL|URI)$/i;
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
      return 'css';
    case '.html':
      return 'html';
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
  if (lst.size > maxBytes) {
    throw httpError('Source file exceeds byte limit.', 413);
  }

  const real = await fs.realpath(candidate);
  const relCheck = path.relative(resolvedRoot, real);
  if (relCheck.startsWith('..' + path.sep) || relCheck === '..' || path.isAbsolute(relCheck)) {
    throw httpError('Resolved source path escapes project root.', 403);
  }

  const content = await fs.readFile(real, 'utf8');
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
      const u = new URL(val);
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
        const poolerMode = /pooler|pgbouncer/i.test(u.hostname + u.search) ? 'Transaction Pooler' : 'Direct';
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
        // Prefer real configured .env/.env.local values over .env.example placeholders
        if (!prev || (prev.isExample && !isExample)) {
          envEntries.set(key, {
            key,
            maskedValue: isExample ? `(example) ${masked.maskedValue}` : masked.maskedValue,
            configured: !isExample && val.length > 0,
            sourceFile: fname,
            isExample,
            dbProfile: isExample ? null : masked.dbProfile,
          });
        }
      }
    } catch {
      // Optional .env file missing or unreadable.
    }
  }

  const locationsByKey = new Map();
  for (const ref of envRefs) {
    if (!ref?.key) continue;
    if (!locationsByKey.has(ref.key)) locationsByKey.set(ref.key, []);
    locationsByKey.get(ref.key).push({ file: ref.file, line: ref.line });
  }

  const allKeys = new Set([...envEntries.keys(), ...locationsByKey.keys()]);
  const variables = [];
  const dbConnections = [];
  const seenDbEndpoints = new Set();

  for (const key of allKeys) {
    const meta = envEntries.get(key);
    const locations = locationsByKey.get(key) || [];
    const isDbConnection = Boolean(meta?.dbProfile) || DB_KEY_RE.test(key);
    variables.push({
      key,
      maskedValue: meta ? meta.maskedValue : '(referenced in code, not in scanned .env)',
      configured: Boolean(meta?.configured),
      sourceFile: meta ? meta.sourceFile : null,
      locations,
      isDbConnection,
    });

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
  };
}
