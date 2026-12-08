import fs from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_IDE_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.css', '.scss', '.sass', '.less',
  '.html', '.sql', '.vue', '.svelte', '.astro',
  '.dart', '.kt', '.kts', '.java', '.swift',
  '.xml', '.yaml', '.yml', '.gradle',
]);

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function clampPosInt(v, fallback = 1) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(1_000_000, Math.trunc(n)));
}

/**
 * Validates that a target file is a non-symlink allowed source inside projectRoot,
 * then builds a safe IDE URI (Option A: zero child process spawning).
 */
export async function buildVerifiedIdeUri(projectRoot, { file, line = 1, column = 1, editor = 'auto' } = {}) {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0')) {
    throw httpError('Invalid source file path.', 400);
  }
  const normalized = file.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('/')) {
    throw httpError('Absolute paths are not permitted.', 403);
  }
  const segments = normalized.split('/').filter(Boolean);
  if (!segments.length) throw httpError('Empty source file path.', 400);
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.startsWith('.') || seg === 'node_modules') {
      throw httpError('Access to hidden, parent, or restricted path segments is denied.', 403);
    }
  }
  const cleanRel = segments.join('/');
  const ext = path.extname(cleanRel).toLowerCase();
  if (!ALLOWED_IDE_EXTS.has(ext)) {
    throw httpError('File extension is not permitted for IDE open.', 403);
  }

  const resolvedRoot = await fs.realpath(projectRoot);
  const candidate = path.resolve(resolvedRoot, ...segments);

  let lst;
  try {
    lst = await fs.lstat(candidate);
  } catch {
    throw httpError('Source file not found.', 404);
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw httpError('Symbolic links and non-file targets cannot be opened.', 403);
  }

  const real = await fs.realpath(candidate);
  const relCheck = path.relative(resolvedRoot, real);
  if (relCheck.startsWith('..' + path.sep) || relCheck === '..' || path.isAbsolute(relCheck)) {
    throw httpError('Resolved source path escapes project root.', 403);
  }

  const safeLine = clampPosInt(line, 1);
  const safeCol = clampPosInt(column, 1);
  const chosenEditor = editor === 'cursor' ? 'cursor' : 'vscode';
  const posixReal = real.replace(/\\/g, '/');
  const uriPath = /^[A-Za-z]:\//.test(posixReal) ? `/${posixReal}` : posixReal;
  const encodedPath = uriPath
    .split('/')
    .map((seg, idx) => (idx === 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');

  return {
    ok: true,
    mode: 'uri',
    editor: chosenEditor,
    file: cleanRel,
    line: safeLine,
    column: safeCol,
    uri: `${chosenEditor}://file${encodedPath}:${safeLine}:${safeCol}`,
  };
}
