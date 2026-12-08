import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  '_deploy',
  '_backups',
  '_refs',
  '_migration-evidence',
  'backups',
  'scratchpad',
  'tmp',
  'temp',
  'logs',
  'commerce_api_docs',
  'coverage',
  '.next',
  '.open-next',
  '.vercel',
  '.firebase',
  '.turbo',
  '.svelte-kit',
  '.nuxt',
  '.output',
  'storybook-static',
  '.git',
  '.harness',
  '.leerness',
  '.open-view',
  '.dart_tool',
  '.gradle',
  'Pods',
  'DerivedData',
]);

const BACKUP_DIR_RE = /(?:^|[._-])(?:bak|backup|old|archive)(?:[._-]|$)/i;
const CODE_RE = /\.(?:tsx?|jsx?|mjs|cjs|mts|cts|dart|kt|kts|java|swift|xml)$/i;
const STYLE_RE = /\.(?:css|scss|sass|less)$/i;
const ROOT_ENV_RE = /^\.env(?:\.[a-z0-9._-]+)?$/i;

function normalizeRel(raw) {
  return String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function classifyWatchTarget(rel) {
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1 && ROOT_ENV_RE.test(parts[0])) return 'env';
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg.startsWith('.') || SKIP_DIRS.has(seg)) return null;
    if (i < parts.length - 1 && BACKUP_DIR_RE.test(seg)) return null;
  }
  const base = parts[parts.length - 1];
  if (CODE_RE.test(base)) return 'code';
  if (STYLE_RE.test(base)) return 'style';
  return null;
}

export function createProjectWatcher(
  projectRoot,
  {
    onFilesChanged = () => {},
    onStyleChanged = () => {},
    onEnvChanged = () => {},
    debounceMs = 180,
  } = {},
) {
  let watcher = null;
  let timer = null;
  let closed = false;
  const pendingCode = new Set();
  const pendingStyle = new Set();
  const pendingEnv = new Set();

  function flush() {
    timer = null;
    if (closed) return;
    if (pendingCode.size) {
      const files = [...pendingCode];
      pendingCode.clear();
      Promise.resolve(onFilesChanged(files)).catch(() => {});
    }
    if (pendingStyle.size) {
      const files = [...pendingStyle];
      pendingStyle.clear();
      Promise.resolve(onStyleChanged(files)).catch(() => {});
    }
    if (pendingEnv.size) {
      const files = [...pendingEnv];
      pendingEnv.clear();
      Promise.resolve(onEnvChanged(files)).catch(() => {});
    }
  }

  function scheduleFlush() {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  try {
    const resolved = fs.realpathSync(projectRoot);
    watcher = fs.watch(resolved, { recursive: true, persistent: false }, (_eventType, filename) => {
      if (closed || !filename) return;
      const rel = normalizeRel(filename);
      const kind = classifyWatchTarget(rel);
      if (!kind) return;
      if (kind === 'code') pendingCode.add(rel);
      else if (kind === 'style') pendingStyle.add(rel);
      else if (kind === 'env') pendingEnv.add(rel);
      scheduleFlush();
    });
    watcher.on('error', () => {
      // Fail-open: never crash Studio on transient OS watcher errors.
    });
  } catch {
    watcher = null;
  }

  return {
    active: Boolean(watcher),
    close() {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pendingCode.clear();
      pendingStyle.clear();
      pendingEnv.clear();
      if (watcher) {
        try {
          watcher.close();
        } catch {}
        watcher = null;
      }
    },
  };
}
