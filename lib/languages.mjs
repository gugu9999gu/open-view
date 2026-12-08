import fs from 'node:fs/promises';
import path from 'node:path';

// Extension → language. Data and prose (JSON, YAML, Markdown) are left out, like GitHub's language bar.
const LANGUAGES = {
  TypeScript: ['.ts', '.tsx', '.mts', '.cts'],
  JavaScript: ['.js', '.jsx', '.mjs', '.cjs'],
  CSS: ['.css'],
  SCSS: ['.scss', '.sass'],
  Less: ['.less'],
  HTML: ['.html', '.htm'],
  Vue: ['.vue'],
  Svelte: ['.svelte'],
  Astro: ['.astro'],
  Python: ['.py'],
  Go: ['.go'],
  Rust: ['.rs'],
  Java: ['.java'],
  Kotlin: ['.kt', '.kts'],
  Swift: ['.swift'],
  Ruby: ['.rb'],
  PHP: ['.php'],
  'C#': ['.cs'],
  C: ['.c', '.h'],
  'C++': ['.cpp', '.cc', '.cxx', '.hpp'],
  Dart: ['.dart'],
  SQL: ['.sql'],
  Shell: ['.sh', '.bash'],
  PowerShell: ['.ps1', '.psm1'],
};
const BY_EXT = new Map(Object.entries(LANGUAGES).flatMap(([lang, exts]) => exts.map((e) => [e, lang])));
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
  'storybook-static',
  'coverage',
  'vendor',
  'target',
  'bin',
  'obj',
  '__pycache__',
  'venv',
  'Pods',
  'DerivedData',
]);

// Byte share per language. Only file sizes are read, never contents; symlinks and hidden folders are skipped.
export async function languageStats(root, { maxFiles = 50000 } = {}) {
  const totals = new Map();
  const pending = [];
  let seen = 0;
  let truncated = false;
  const walk = async (dir) => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await walk(full);
      } else if (e.isFile()) {
        if (++seen > maxFiles) { truncated = true; return; }
        const lang = BY_EXT.get(path.extname(e.name).toLowerCase());
        if (!lang || /\.min\.[cm]?js$/i.test(e.name)) continue;
        pending.push({ full, lang });
      }
      if (truncated) return;
    }
  };
  await walk(path.resolve(root));
  const CONCURRENCY = 24;
  for (let i = 0; i < pending.length; i += CONCURRENCY) {
    const chunk = pending.slice(i, i + CONCURRENCY);
    const sizes = await Promise.all(chunk.map((item) => fs.stat(item.full).then((s) => s.size, () => 0)));
    for (let j = 0; j < chunk.length; j++) {
      const lang = chunk[j].lang;
      const t = totals.get(lang) || { bytes: 0, files: 0 };
      t.bytes += sizes[j];
      t.files += 1;
      totals.set(lang, t);
    }
  }
  const total = [...totals.values()].reduce((n, t) => n + t.bytes, 0);
  const languages = [...totals.entries()]
    .map(([name, t]) => ({ name, bytes: t.bytes, files: t.files, percent: total ? Math.round((t.bytes / total) * 1000) / 10 : 0 }))
    .sort((a, b) => b.bytes - a.bytes);
  return { totalBytes: total, languages, truncated };
}
