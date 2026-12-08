import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import ts from 'typescript';

const SKIP_DIRS = new Set([
  // UI components never live in backend scripts, migrations, cloud functions or test trees.
  'scripts',
  'functions',
  'tools',
  'supabase',
  'migrations',
  'fixtures',
  '__tests__',
  '__mocks__',
  'e2e',
  'tests',
  'test',
  'cypress',
  'playwright',
  'node_modules',
  'dist',
  'build',
  'out',
  '_deploy',
  '_backups',
  '_refs',
  '_migration-evidence',
  'backups',
  'logs',
  'tmp',
  'temp',
  'public',
  'vendor',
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
]);

const BACKUP_DIR_RE = /(?:^|[._-])(?:bak|backup|old|archive)(?:[._-]|$)/i;

const PRIORITY_DIRS = new Set([
  'src',
  'app',
  'pages',
  'components',
  'features',
  'widgets',
  'views',
  'layouts',
  'styles',
  'ui',
  'modules',
]);

const CODE_EXT_RE = /\.(tsx?|jsx?|mts|cts)$/i;
const SFC_EXT_RE = /\.(vue|svelte)$/i;
const STYLE_EXT_RE = /\.(css|scss|sass|less)$/i;
const TAILWIND_CFG_RE = /^tailwind\.config\.(js|cjs|mjs|ts)$/i;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_PKG_BYTES = 128 * 1024;
const MAX_FILES = 4000;
const MAX_VISITED_ENTRIES = 50000;
const MAX_DEPTH = 12;
const MAX_SNAPSHOT_HTML = 48 * 1024;
const MAX_SNAPSHOT_BLOCKS_PER_ROUTE = 16;

const KIND_RE = {
  calendar: /calendar|datepicker|date-range|monthpicker|schedule|달력|캘린더/i,
  filter: /filter|toolbar|searchbar|search-bar|searchfilter|검색|필터/i,
  table: /table|datagrid|orderlist|datatable|목록|테이블/i,
  badge: /badge|pill|chip|status|tag|배지|상태/i,
  modal: /modal|dialog|drawer|popup|popover|모달|팝업/i,
  card: /card|kpi|metric|panel|summary|stat|widget|카드|요약/i,
};

const TAILWIND_CLASS_RE =
  /\b(?:flex|grid|grid-cols-\d+|inline-flex|block|hidden|gap-\d+|space-[xy]-\d+|p[xytrbl]?-\d+|m[xytrbl]?-\d+|w-\S+|h-\S+|min-[wh]-\S+|max-[wh]-\S+|text-(?:xs|sm|base|lg|xl|\dxl|left|center|right|slate|gray|zinc|neutral|white|black|indigo|blue|emerald|amber|rose|red|green)|bg-(?:white|black|transparent|slate|gray|zinc|indigo|blue|emerald|amber|rose|red|green)|border(?:-\S+)?|rounded(?:-\S+)?|shadow(?:-\S+)?|font-(?:medium|semibold|bold|normal|mono|sans)|items-\S+|justify-\S+)\b/;

// Unmistakable Tailwind utility tokens that do not collide with generic SCSS/BEM class names (e.g. `flex`, `hidden`, `border`).
const TAILWIND_STRICT_RE_G =
  /\b(?:grid-cols-\d+|space-[xy]-\d+|gap-\d+|p[xytrbl]?-\d+|m[xytrbl]?-\d+|text-(?:xs|sm|base|lg|xl|\dxl)|(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|rounded-(?:sm|md|lg|xl|2xl|3xl|full)|shadow-(?:sm|md|lg|xl|2xl|inner)|ring-\d+|divide-[xy]|tracking-(?:tight|wide|wider)|leading-(?:none|tight|snug|relaxed|loose)|(?:sm|md|lg|xl|2xl|hover|focus|dark):[a-z-]+)\b/g;

function countStrictTailwindTokens(cls = '') {
  const hits = String(cls || '').match(TAILWIND_STRICT_RE_G);
  return hits ? new Set(hits).size : 0;
}

async function detectTailwindPackageDep(rootReal) {
  const pkgPaths = [path.join(rootReal, 'package.json')];
  const probeDirs = ['apps', 'packages'];
  for (const direct of ['client', 'web', 'frontend', 'excalidraw-app']) {
    pkgPaths.push(path.join(rootReal, direct, 'package.json'));
  }
  for (const parent of probeDirs) {
    try {
      const parentFull = path.join(rootReal, parent);
      const st = await fs.lstat(parentFull);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const ents = await fs.readdir(parentFull, { withFileTypes: true });
      for (const ent of ents.slice(0, 16)) {
        if (ent.isDirectory() && !ent.name.startsWith('.')) {
          pkgPaths.push(path.join(parentFull, ent.name, 'package.json'));
        }
      }
    } catch {}
  }
  for (const p of pkgPaths.slice(0, 28)) {
    try {
      const lst = await fs.lstat(p);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_PKG_BYTES) continue;
      const real = await fs.realpath(p);
      const rel = path.relative(rootReal, real);
      if (rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      const pkg = JSON.parse(await fs.readFile(real, 'utf8'));
      const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
      for (const k of Object.keys(deps)) {
        if (k === 'tailwindcss' || k.startsWith('@tailwindcss/')) return true;
      }
    } catch {}
  }
  return false;
}

function toRelPosix(rootReal, fullPath) {
  return path.relative(rootReal, fullPath).replace(/\\/g, '/');
}

function stableId(prefix, key) {
  return `${prefix}:${crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 12)}`;
}

function inferKind(nameHint = '', tagSet = [], classStr = '', role = '', gridCols = 0) {
  const hay = `${nameHint} ${role} ${classStr}`;
  if (KIND_RE.calendar.test(hay) || /grid-cols-7|repeat\(7/.test(classStr) || gridCols === 7) return 'calendar';
  if (role === 'dialog' || KIND_RE.modal.test(hay)) return 'modal';
  if (tagSet.includes('table') || role === 'table' || KIND_RE.table.test(hay)) return 'table';
  if (role === 'search' || role === 'toolbar' || KIND_RE.filter.test(hay)) return 'filter';
  if (role === 'status' || KIND_RE.badge.test(hay)) return 'badge';
  if (KIND_RE.card.test(hay)) return 'card';
  return null;
}

export function normalizeClassTokens(rawClass = '') {
  return String(rawClass || '')
    .split(/\s+/)
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      // Normalize CSS Module hashed suffixes (e.g. PeriodPicker_grid__a1b2c -> grid)
      const mod = c.match(/^[A-Za-z0-9-]+_([A-Za-z0-9_-]+)__[A-Za-z0-9_-]{4,}$/);
      if (mod) return `mod:${mod[1]}`;
      // Normalize scoped/styled-jsx hashes
      if (/^jsx-[0-9a-f]+$/i.test(c) || /^css-[0-9a-z]+$/i.test(c)) return null;
      return c;
    })
    .filter(Boolean);
}

function jaccard(setA, setB) {
  if (!setA.size && !setB.size) return 0;
  let inter = 0;
  for (const x of setA) {
    if (setB.has(x)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function makeShingles(seq = [], size = 2) {
  const out = new Set();
  for (const item of seq) out.add(item);
  for (let i = 0; i <= seq.length - size; i++) {
    out.add(seq.slice(i, i + size).join('>'));
  }
  return out;
}

/**
 * Sanitizes captured runtime HTML snapshot from bridge.js to prevent XSS and strip PII/inputs.
 */
export function sanitizeDesignHtml(html = '') {
  let out = String(html || '');
  if (!out) return '';
  if (out.length > MAX_SNAPSHOT_HTML) out = out.slice(0, MAX_SNAPSHOT_HTML);
  out = out
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, '')
    .replace(/<(?:object|embed|base|meta)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript\s*:/gi, 'blocked:')
    .replace(/\bvalue\s*=\s*(?:"[^"]*"|'[^']*')/gi, 'value=""')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '•••@•••.••')
    .replace(/\b01[016789]-?\d{3,4}-?\d{4}\b/g, '010-••••-••••')
    .replace(/\b\d{10,}\b/g, (m) => '•'.repeat(Math.min(m.length, 12)));
  return out;
}

export function sanitizeDesignSnapshot(raw = {}) {
  const route = typeof raw.route === 'string' ? raw.route.split('?')[0].slice(0, 180) : '/';
  const rawBlocks = Array.isArray(raw.blocks) ? raw.blocks.slice(0, MAX_SNAPSHOT_BLOCKS_PER_ROUTE) : [];
  const blocks = [];
  for (const b of rawBlocks) {
    if (!b || typeof b !== 'object') continue;
    const html = sanitizeDesignHtml(b.html || '');
    if (!html) continue;
    const tagSeq = Array.isArray(b.tagSeq)
      ? b.tagSeq.slice(0, 120).map((t) => String(t).toLowerCase().replace(/[^a-z0-9_-]/g, ''))
      : [];
    const classTokens = normalizeClassTokens(Array.isArray(b.classTokens) ? b.classTokens.join(' ') : String(b.classTokens || '')).slice(0, 80);
    blocks.push({
      dsId: typeof b.dsId === 'string' ? b.dsId.slice(0, 64) : stableId('rt', `${route}:${b.kind || 'ui'}:${blocks.length}`),
      kind: typeof b.kind === 'string' ? b.kind.slice(0, 32) : 'card',
      name: typeof b.name === 'string' ? b.name.slice(0, 80) : (b.symbol ? String(b.symbol).slice(0, 80) : 'UI 요소'),
      route,
      file: typeof b.file === 'string' ? b.file.replace(/\\/g, '/').slice(0, 200) : null,
      line: Number.isInteger(b.line) && b.line > 0 ? b.line : null,
      symbol: typeof b.symbol === 'string' ? b.symbol.slice(0, 80) : null,
      styleTags: Array.isArray(b.styleTags) ? b.styleTags.slice(0, 6).map((s) => String(s).slice(0, 32)) : [],
      styleDetail: typeof b.styleDetail === 'string' ? b.styleDetail.slice(0, 300) : '',
      inlineClassList: typeof b.className === 'string' ? b.className.slice(0, 300) : '',
      rect: b.rect && typeof b.rect === 'object'
        ? { w: Math.round(Number(b.rect.w) || 0), h: Math.round(Number(b.rect.h) || 0) }
        : { w: 320, h: 160 },
      nodeCount: Number.isInteger(b.nodeCount) ? b.nodeCount : tagSeq.length,
      gridCols: Number.isInteger(b.gridCols) ? b.gridCols : 0,
      hasInlineStyle: Boolean(b.hasInlineStyle),
      tagSeq,
      classTokens,
      html,
      capturedAt: b.capturedAt || new Date().toISOString(),
    });
  }
  return { route, blocks, capturedAt: raw.capturedAt || new Date().toISOString() };
}

function isRoutePageFile(relPath) {
  return (
    /(?:^|\/)(?:app\/.*page|pages\/[^/]+|routes\/[^/]+)\.(?:tsx|jsx|ts|js)$/i.test(relPath) ||
    /(?:^|\/)routes\/(?:.*\/)?\+page\.svelte$/i.test(relPath)
  );
}

function routePathFromFile(relPath) {
  let clean = relPath.replace(/^(?:apps\/[^/]+\/)?(?:src\/)?/, '');
  if (/^app\//.test(clean)) {
    clean = clean.replace(/^app/, '').replace(/\/page\.[^.]+$/i, '');
    return clean || '/';
  }
  if (/^pages\//.test(clean)) {
    clean = clean.replace(/^pages/, '').replace(/\.[^.]+$/i, '').replace(/\/index$/i, '');
    return clean || '/';
  }
  if (/^routes\/(?:.*\/)?\+page\.svelte$/i.test(clean)) {
    const parts = clean
      .replace(/^routes\/?/, '')
      .replace(/(?:^|\/)\+page\.svelte$/i, '')
      .split('/')
      .filter((s) => s && !/^\([^)]+\)$/.test(s));
    return '/' + parts.join('/');
  }
  return relPath;
}

function resolveRelativeImport(fromRelPath, spec, fileSet) {
  if (!spec) return null;
  let candidateBase = null;
  if (spec.startsWith('./') || spec.startsWith('../')) {
    candidateBase = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), spec));
  } else if (spec.startsWith('@/')) {
    candidateBase = `src/${spec.slice(2)}`;
  } else if (spec.startsWith('$lib/')) {
    candidateBase = `src/lib/${spec.slice(5)}`;
  } else {
    return null;
  }
  const tries = [
    candidateBase,
    `${candidateBase}.tsx`,
    `${candidateBase}.ts`,
    `${candidateBase}.jsx`,
    `${candidateBase}.js`,
    `${candidateBase}.vue`,
    `${candidateBase}.svelte`,
    `${candidateBase}/index.tsx`,
    `${candidateBase}/index.ts`,
    `${candidateBase}/index.jsx`,
    `${candidateBase}/index.js`,
  ];
  for (const t of tries) {
    if (fileSet.has(t)) return t;
  }
  // Fallback ignoring src/ prefix
  if (spec.startsWith('@/')) {
    const noSrc = spec.slice(2);
    for (const ext of ['', '.tsx', '.ts', '.jsx', '.js', '.vue', '.svelte', '/index.tsx', '/index.ts']) {
      if (fileSet.has(`${noSrc}${ext}`)) return `${noSrc}${ext}`;
    }
  }
  return null;
}

function inspectSfcMarkup(markupText, localComponentMap, sharedImportsSet) {
  const tagSeq = [];
  const rawClasses = [];
  const usedComponents = new Set();
  const roles = [];
  let hasInlineStyle = false;
  let hasTailwind = false;
  const strictTwTokens = new Set();
  let gridCols = 0;

  const cleanMarkup = String(markupText || '').replace(/<!--[\s\S]*?-->/g, '');
  const tagRe = /<([A-Za-z][A-Za-z0-9_:-]*)(\s[^>]*?)?\/?>/g;
  for (const m of cleanMarkup.matchAll(tagRe)) {
    if (tagSeq.length >= 120) break;
    const tagName = m[1];
    const attrText = m[2] || '';
    const isCustom = /^[A-Z]/.test(tagName) || localComponentMap.has(tagName);
    if (isCustom) {
      tagSeq.push(`C:${tagName}`);
      const importedFrom = localComponentMap.get(tagName);
      if (importedFrom) {
        usedComponents.add(`${importedFrom}::${tagName}`);
        sharedImportsSet.add(`${importedFrom}::${tagName}`);
      }
    } else {
      tagSeq.push(tagName.toLowerCase());
    }
    const roleMatch = /\brole\s*=\s*["']([^"']+)["']/i.exec(attrText);
    if (roleMatch) roles.push(roleMatch[1].toLowerCase());
    if (/\b(?:style|:style|v-bind:style)\s*=/.test(attrText)) hasInlineStyle = true;
    for (const cm of attrText.matchAll(/\bclass\s*=\s*(?:"([^"]+)"|'([^']+)')/g)) {
      const cls = cm[1] || cm[2] || '';
      if (TAILWIND_CLASS_RE.test(cls)) hasTailwind = true;
      for (const hit of cls.match(TAILWIND_STRICT_RE_G) || []) strictTwTokens.add(hit);
      const gm = cls.match(/grid-cols-(\d+)/);
      if (gm) gridCols = Math.max(gridCols, Number(gm[1]));
      rawClasses.push(...normalizeClassTokens(cls));
    }
  }

  return {
    tagSeq,
    classTokens: [...new Set(rawClasses)].slice(0, 60),
    usedComponents: [...usedComponents],
    roles,
    hasInlineStyle,
    hasCssModuleClass: false,
    hasTailwind,
    strictTailwindCount: strictTwTokens.size,
    gridCols,
    nodeCount: tagSeq.length,
  };
}

function inspectJsxSubtree(node, sourceFile, localComponentMap, sharedImportsSet) {
  const tagSeq = [];
  const rawClasses = [];
  const usedComponents = new Set();
  const roles = [];
  let hasInlineStyle = false;
  let hasCssModuleClass = false;
  let hasTailwind = false;
  const strictTwTokens = new Set();
  let gridCols = 0;

  function visit(n, depth) {
    if (!n || depth > 8) return;
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tagName = n.tagName.getText(sourceFile);
      const isCustom = /^[A-Z]/.test(tagName) && tagName !== 'Fragment';
      if (isCustom) {
        tagSeq.push(`C:${tagName}`);
        const importedFrom = localComponentMap.get(tagName);
        if (importedFrom) {
          usedComponents.add(`${importedFrom}::${tagName}`);
          sharedImportsSet.add(`${importedFrom}::${tagName}`);
        }
      } else {
        tagSeq.push(tagName.toLowerCase());
      }

      for (const attr of n.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || !attr.initializer) continue;
        const propName = attr.name.getText(sourceFile);
        if (propName === 'role' && ts.isStringLiteral(attr.initializer)) {
          roles.push(attr.initializer.text.toLowerCase());
        } else if (propName === 'style') {
          hasInlineStyle = true;
        } else if (propName === 'className' || propName === 'class') {
          const initText = attr.initializer.getText(sourceFile);
          if (/styles\.[A-Za-z0-9_]+|classes\.[A-Za-z0-9_]+/.test(initText)) {
            hasCssModuleClass = true;
            const mods = [...initText.matchAll(/(?:styles|classes)\.([A-Za-z0-9_]+)/g)].map((m) => `mod:${m[1]}`);
            rawClasses.push(...mods);
          }
          // Extract string literals inside className (ignores variable expressions & handlers)
          for (const lit of initText.matchAll(/['"`]([^'"`]+)['"`]/g)) {
            const cls = lit[1];
            if (TAILWIND_CLASS_RE.test(cls)) hasTailwind = true;
            for (const hit of cls.match(TAILWIND_STRICT_RE_G) || []) strictTwTokens.add(hit);
            const gm = cls.match(/grid-cols-(\d+)/);
            if (gm) gridCols = Math.max(gridCols, Number(gm[1]));
            rawClasses.push(...normalizeClassTokens(cls));
          }
        }
      }
    }
    ts.forEachChild(n, (c) => visit(c, depth + 1));
  }
  visit(node, 0);

  return {
    tagSeq,
    classTokens: [...new Set(rawClasses)].slice(0, 60),
    usedComponents: [...usedComponents],
    roles,
    hasInlineStyle,
    hasCssModuleClass,
    hasTailwind,
    strictTailwindCount: strictTwTokens.size,
    gridCols,
    nodeCount: tagSeq.length,
  };
}

function hasAnyJsxReturn(node) {
  let found = false;
  function walk(n) {
    if (found) return;
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function getLineNumber(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * Classifies UI design elements across pages into shared, shared-wrapper, duplicate, or unique.
 * Crucially guards against flagging shared containers/classes or different bound variables/handlers as duplicates.
 */
export function classifyDesignElements(elements = []) {
  const byKey = new Map();
  for (const item of elements) byKey.set(item.id, item);

  // Build transitive usage count per file+symbol
  for (const item of elements) {
    const pageSet = new Set(item.pages || []);
    item.pages = [...pageSet];
    item.reuseCount = Math.max(item.reuseCount || 0, item.pages.length || 1);
  }

  for (const item of elements) {
    // 1. Same component imported/rendered on >= 2 routes -> shared component (NEVER duplicate)
    if (item.reuseCount >= 2 && item.file) {
      item.reuseStatus = 'shared';
      item.reuseLabel = `공통 컴포넌트 · ${item.reuseCount}페이지`;
      continue;
    }

    // 2. Compare against other items from DIFFERENT files
    let bestPair = null;
    let bestScore = 0;

    const itemTags = makeShingles(item.tagSeq || [], 2);
    const itemClasses = new Set(item.classTokens || []);
    const itemSharedSet = new Set(item.sharedComponentImports || []);

    // Generic containers (< 4 structural tags or plain container div/section) are NEVER flagged as duplicate
    const isGenericContainer =
      (item.nodeCount || (item.tagSeq || []).length) < 4 ||
      item.isGenericContainer === true;

    for (const other of elements) {
      if (other.id === item.id) continue;
      if (other.file && item.file && other.file === item.file && other.symbol === item.symbol) continue;
      if (other.file && item.file && other.file === item.file) continue;

      const otherSharedSet = new Set(other.sharedComponentImports || []);
      // Shared component wrapper check: if both wrap the same underlying shared component, mark shared-wrapper, NOT duplicate!
      let sharedChildOverlap = false;
      for (const s of itemSharedSet) {
        if (otherSharedSet.has(s)) {
          sharedChildOverlap = true;
          break;
        }
      }
      if (sharedChildOverlap) {
        if (!item.sharedWrapperOf) item.sharedWrapperOf = [...itemSharedSet].filter((s) => otherSharedSet.has(s));
        continue;
      }

      if (isGenericContainer) continue;
      if ((other.nodeCount || (other.tagSeq || []).length) < 4 || other.isGenericContainer === true) continue;
      if (item.kind && other.kind && item.kind !== other.kind) continue;

      const otherTags = makeShingles(other.tagSeq || [], 2);
      const otherClasses = new Set(other.classTokens || []);

      const structSim = jaccard(itemTags, otherTags);
      // Require genuine structural tree match (>= 0.55) so sharing only utility/container CSS classes NEVER triggers false duplicate
      if (structSim < 0.55) continue;

      const classSim = jaccard(itemClasses, otherClasses);
      const gridBonus = item.gridCols > 0 && item.gridCols === other.gridCols ? 1 : 0;
      const ratioSim =
        item.rect?.w > 0 && other.rect?.w > 0
          ? 1 - Math.min(1, Math.abs(item.rect.w / Math.max(1, item.rect.h) - other.rect.w / Math.max(1, other.rect.h)) / 2)
          : 0.7;
      const visualSim = item.gridCols || other.gridCols ? 0.5 * gridBonus + 0.5 * ratioSim : ratioSim;

      const totalScore = Math.round((0.6 * structSim + 0.2 * classSim + 0.2 * visualSim) * 100);
      if (totalScore >= 80 && totalScore > bestScore) {
        bestScore = totalScore;
        bestPair = other;
      }
    }

    if (item.sharedWrapperOf?.length) {
      item.reuseStatus = 'shared-wrapper';
      item.reuseLabel = '공통 기반 래퍼';
    } else if (bestPair) {
      item.reuseStatus = 'duplicate';
      item.pairId = bestPair.id;
      item.pairName = bestPair.name;
      item.similarity = bestScore;
      item.reuseLabel = `중복 의심 · 유사도 ${bestScore}%`;
      const sA = (item.styleTags || [])[0] || 'CSS';
      const sB = (bestPair.styleTags || [])[0] || 'CSS';
      item.comparisonHint =
        sA !== sB
          ? `외형·구조는 유사(${bestScore}%)하지만 ${sA} vs ${sB} 방식으로 서로 다른 파일에 구현되었습니다.`
          : `서로 다른 파일(${item.file} vs ${bestPair.file})에 동일 UI 구조가 개별 구현되었습니다.`;
    } else {
      item.reuseStatus = 'unique';
      item.reuseLabel = '단독 구현';
    }
  }

  return elements;
}

export async function scanDesignSources(projectRoot, runtimeSnapshots = []) {
  const startedAt = Date.now();
  const rootReal = await fs.realpath(projectRoot);
  const allCodeFiles = [];
  const allSfcFiles = [];
  const stylesheets = [];
  const tailwindFiles = [];
  let truncated = false;
  let scannedFiles = 0;
  let visitedEntries = 0;

  async function walk(dir, depth) {
    if (depth > MAX_DEPTH || scannedFiles >= MAX_FILES || visitedEntries >= MAX_VISITED_ENTRIES) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      const aPri = a.isDirectory() && PRIORITY_DIRS.has(a.name) ? 0 : 1;
      const bPri = b.isDirectory() && PRIORITY_DIRS.has(b.name) ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (visitedEntries >= MAX_VISITED_ENTRIES || scannedFiles >= MAX_FILES) {
        truncated = true;
        return;
      }
      visitedEntries += 1;
      if (ent.name.startsWith('.')) continue;
      if (ent.isDirectory() && (SKIP_DIRS.has(ent.name) || BACKUP_DIR_RE.test(ent.name))) continue;
      const full = path.join(dir, ent.name);
      let lst;
      try {
        lst = await fs.lstat(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;

      if (lst.isDirectory()) {
        await walk(full, depth + 1);
      } else if (lst.isFile()) {
        const rel = toRelPosix(rootReal, full);
        if (TAILWIND_CFG_RE.test(ent.name)) {
          scannedFiles += 1;
          tailwindFiles.push({ path: rel, bytes: lst.size });
        } else if (STYLE_EXT_RE.test(ent.name)) {
          scannedFiles += 1;
          stylesheets.push({
            path: rel,
            bytes: lst.size,
            kind: /\.module\./i.test(ent.name) ? 'CSS Module' : 'Global CSS',
          });
        } else if (
          CODE_EXT_RE.test(ent.name) &&
          !/\.(test|spec|stories|mock|min|bundle)\./i.test(ent.name) &&
          !/^(?:test-|spec-)/i.test(ent.name) &&
          !ent.name.endsWith('.d.ts')
        ) {
          scannedFiles += 1;
          allCodeFiles.push({ rel, full, size: lst.size });
        } else if (SFC_EXT_RE.test(ent.name) && !/\.(test|spec|stories)\./i.test(ent.name)) {
          scannedFiles += 1;
          allSfcFiles.push({ rel, full, size: lst.size });
        }
      }
    }
  }

  await walk(rootReal, 0);

  // Inspect CSS variables & Tailwind directives across stylesheets
  const cssVars = [];
  const stylesheetGridCols = new Map();
  let hasTailwindCssDirective = false;
  for (const sheet of stylesheets) {
    if (sheet.bytes > MAX_TEXT_BYTES) continue;
    try {
      const content = await fs.readFile(path.join(rootReal, sheet.path), 'utf8');
      if (/@import\s+["']tailwindcss["']|@tailwind\s+|@theme\b/.test(content)) {
        hasTailwindCssDirective = true;
      }
      const rm = content.match(/grid-template-columns\s*:\s*repeat\(\s*(\d+)/i);
      if (rm) stylesheetGridCols.set(sheet.path, Number(rm[1]));
      sheet.lineCount = content.split(/\r?\n/).length;
      const varMatches = [...content.matchAll(/(--[A-Za-z0-9_-]+)\s*:\s*([^;\n}]+)/g)];
      sheet.varCount = varMatches.length;
      for (const vm of varMatches.slice(0, 60)) {
        const line = content.slice(0, vm.index).split(/\r?\n/).length;
        cssVars.push({ name: vm[1], value: vm[2].trim().slice(0, 80), file: sheet.path, line });
      }
    } catch {
      // ignore unreadable stylesheet
    }
  }

  const hasTailwindPkgDep = await detectTailwindPackageDep(rootReal);
  const hasTailwindProject = tailwindFiles.length > 0 || hasTailwindCssDirective || hasTailwindPkgDep;
  const fileSet = new Set([
    ...allCodeFiles.map((f) => f.rel),
    ...allSfcFiles.map((f) => f.rel),
    ...stylesheets.map((s) => s.path),
  ]);
  const staticComponents = [];
  const routeUsageMap = new Map(); // canonicalKey -> Set<route>
  let strictTailwindComponentCount = 0;

  for (const f of allCodeFiles) {
    if (f.size > MAX_TEXT_BYTES) continue;
    let src;
    try {
      src = await fs.readFile(f.full, 'utf8');
    } catch {
      continue;
    }
    const isJsx = /x$/i.test(f.rel) || /<[A-Za-z]/.test(src);
    if (!isJsx) continue;

    const scriptKind = /\.tsx$/i.test(f.rel) ? ts.ScriptKind.TSX : /\.jsx$/i.test(f.rel) ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(f.rel, src, ts.ScriptTarget.Latest, true, scriptKind);

    const localComponentMap = new Map(); // localIdent -> targetFileRel
    const cssImports = [];

    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      const resolved = resolveRelativeImport(f.rel, spec, fileSet);
      if (STYLE_EXT_RE.test(spec)) {
        cssImports.push(resolved || spec);
      } else if (resolved && stmt.importClause) {
        if (stmt.importClause.name) {
          localComponentMap.set(stmt.importClause.name.text, resolved);
        }
        const named = stmt.importClause.namedBindings;
        if (named && ts.isNamedImports(named)) {
          for (const el of named.elements) {
            localComponentMap.set(el.name.text, resolved);
          }
        }
      }
    }

    const isRoute = isRoutePageFile(f.rel);
    const routeUrl = isRoute ? routePathFromFile(f.rel) : null;

    if (isRoute) {
      for (const [, targetRel] of localComponentMap.entries()) {
        if (!routeUsageMap.has(targetRel)) routeUsageMap.set(targetRel, new Set());
        routeUsageMap.get(targetRel).add(routeUrl);
      }
    }

    // Collect top-level React/UI components or route JSX blocks
    const seenSymbols = new Set();
    const recordComponent = (symbol, node) => {
      if (!symbol || seenSymbols.has(symbol) || !hasAnyJsxReturn(node)) return;
      seenSymbols.add(symbol);
      const sharedImportsSet = new Set();
      const sig = inspectJsxSubtree(node, sf, localComponentMap, sharedImportsSet);
      const line = getLineNumber(sf, node);
      const resolvedGridCols = sig.gridCols || cssImports.reduce((mx, c) => Math.max(mx, stylesheetGridCols.get(c) || 0), 0);
      const kind = inferKind(`${f.rel} ${symbol}`, sig.tagSeq, sig.classTokens.join(' '), sig.roles.join(' '), resolvedGridCols);
      const effectiveTailwind = hasTailwindProject ? sig.hasTailwind : sig.strictTailwindCount >= 2;
      if (sig.strictTailwindCount >= 2) strictTailwindComponentCount += 1;
      const styleTags = [];
      if (effectiveTailwind) styleTags.push('Tailwind');
      if (sig.hasCssModuleClass || cssImports.some((c) => /\.module\./i.test(c))) styleTags.push('CSS Module');
      if (cssImports.some((c) => !/\.module\./i.test(c)) || (sig.classTokens.length > 0 && !effectiveTailwind && !sig.hasCssModuleClass)) {
        styleTags.push('Global CSS');
      }
      if (sig.hasInlineStyle) styleTags.push('Inline');
      if (!styleTags.length && hasTailwindProject) styleTags.push('Tailwind');

      const styleParts = [];
      if (effectiveTailwind) {
        const sampleTw = sig.classTokens.filter((c) => !c.startsWith('mod:')).slice(0, 6).join(' ');
        styleParts.push(`Tailwind${sampleTw ? ` (${sampleTw})` : ''}`);
      }
      if (cssImports.length) styleParts.push(cssImports.join(', '));
      if (sig.hasInlineStyle) styleParts.push('inline style prop');

      const isGenericContainer =
        !kind ||
        sig.nodeCount < 4 ||
        (sig.tagSeq.filter((t) => !t.startsWith('c:')).length < 4 && sig.usedComponents.length > 0);

      if (!kind && sig.nodeCount < 4) return;

      staticComponents.push({
        id: stableId('ds', `${f.rel}:${symbol}`),
        name: symbol,
        symbol,
        kind: kind || 'card',
        file: f.rel,
        line,
        pages: isRoute ? [routeUrl] : [],
        styleTags: [...new Set(styleTags)],
        styleDetail: styleParts.join(' · ') || 'Tailwind / CSS',
        cssImports,
        sharedComponentImports: [...sharedImportsSet],
        tagSeq: sig.tagSeq,
        classTokens: sig.classTokens,
        gridCols: resolvedGridCols,
        nodeCount: sig.nodeCount,
        hasInlineStyle: sig.hasInlineStyle,
        isGenericContainer,
        previewHtml: null,
        rect: { w: 320, h: 160 },
        source: 'static',
      });
    };

    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && /^[A-Z]/.test(stmt.name.text)) {
        recordComponent(stmt.name.text, stmt);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && /^[A-Z]/.test(decl.name.text) && decl.initializer) {
            recordComponent(decl.name.text, decl.initializer);
          }
        }
      } else if (isRoute && ts.isFunctionDeclaration(stmt) && stmt.name) {
        recordComponent(stmt.name.text, stmt);
      }
    }
  }

  // Scan Vue (.vue) and Svelte (.svelte) SFC templates & styles
  for (const f of allSfcFiles) {
    if (f.size > MAX_TEXT_BYTES) continue;
    let src;
    try {
      src = await fs.readFile(f.full, 'utf8');
    } catch {
      continue;
    }
    const isVue = /\.vue$/i.test(f.rel);
    const localComponentMap = new Map();
    const cssImports = [];

    for (const sm of src.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi)) {
      const styleBody = sm[2] || '';
      if (/@import\s+["']tailwindcss["']|@tailwind\s+|@theme\b/.test(styleBody)) {
        hasTailwindCssDirective = true;
      }
      const varMatches = [...styleBody.matchAll(/(--[A-Za-z0-9_-]+)\s*:\s*([^;\n}]+)/g)];
      for (const vm of varMatches.slice(0, 20)) {
        const offset = sm.index + sm[0].indexOf('>') + 1 + vm.index;
        const line = src.slice(0, offset).split(/\r?\n/).length;
        cssVars.push({ name: vm[1], value: vm[2].trim().slice(0, 80), file: f.rel, line });
      }
    }

    for (const scm of src.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
      const scriptBody = scm[1] || '';
      for (const im of scriptBody.matchAll(/import\s+(?:([A-Za-z_$][A-Za-z0-9_$]*)|\{([^}]+)\})\s+from\s+['"]([^'"]+)['"]/g)) {
        const spec = im[3];
        const resolved = resolveRelativeImport(f.rel, spec, fileSet);
        if (STYLE_EXT_RE.test(spec)) {
          cssImports.push(resolved || spec);
        } else if (resolved) {
          if (im[1]) localComponentMap.set(im[1], resolved);
          if (im[2]) {
            for (const part of im[2].split(',')) {
              const name = part.trim().split(/\s+as\s+/).pop()?.trim();
              if (name) localComponentMap.set(name, resolved);
            }
          }
        }
      }
    }

    let markup = '';
    let markupLine = 1;
    if (isVue) {
      const startMatch = /<template(?:\s[^>]*)?>/i.exec(src);
      const endIdx = src.lastIndexOf('</template>');
      if (startMatch && endIdx > startMatch.index) {
        markup = src.slice(startMatch.index + startMatch[0].length, endIdx);
        markupLine = src.slice(0, startMatch.index).split(/\r?\n/).length;
      }
    } else {
      markup = src
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
    }
    if (!markup.trim()) continue;

    const isRoute = isRoutePageFile(f.rel);
    const routeUrl = isRoute ? routePathFromFile(f.rel) : null;
    if (isRoute) {
      for (const [, targetRel] of localComponentMap.entries()) {
        if (!routeUsageMap.has(targetRel)) routeUsageMap.set(targetRel, new Set());
        routeUsageMap.get(targetRel).add(routeUrl);
      }
    }

    const baseName = path.posix.basename(f.rel, path.posix.extname(f.rel));
    const symbol = baseName.startsWith('+')
      ? `${path.posix.basename(path.posix.dirname(f.rel)) || 'root'}/${baseName}`
      : baseName;
    const sharedImportsSet = new Set();
    const sig = inspectSfcMarkup(markup, localComponentMap, sharedImportsSet);
    const kind = inferKind(`${f.rel} ${symbol}`, sig.tagSeq, sig.classTokens.join(' '), sig.roles.join(' '), sig.gridCols);
    if (!kind && sig.nodeCount < 4) continue;

    const effectiveTwProject = hasTailwindProject || hasTailwindCssDirective;
    const effectiveTailwind = effectiveTwProject ? sig.hasTailwind : sig.strictTailwindCount >= 2;
    if (sig.strictTailwindCount >= 2) strictTailwindComponentCount += 1;
    const hasScopedStyle = /<style\b[^>]*\bscoped\b/i.test(src);
    const styleTags = [];
    if (effectiveTailwind) styleTags.push('Tailwind');
    if (hasScopedStyle) styleTags.push('Scoped CSS');
    if (cssImports.length || (!effectiveTailwind && !hasScopedStyle && (/<style\b/i.test(src) || sig.classTokens.length > 0))) {
      styleTags.push('Global CSS');
    }
    if (sig.hasInlineStyle) styleTags.push('Inline');

    const styleParts = [];
    if (effectiveTailwind) {
      const sampleTw = sig.classTokens.slice(0, 6).join(' ');
      styleParts.push(`Tailwind${sampleTw ? ` (${sampleTw})` : ''}`);
    }
    if (hasScopedStyle) styleParts.push(isVue ? 'Vue <style scoped>' : 'Svelte <style>');
    if (cssImports.length) styleParts.push(cssImports.join(', '));

    const isGenericContainer = !kind || sig.nodeCount < 4;
    staticComponents.push({
      id: stableId('ds', `${f.rel}:${symbol}`),
      name: symbol,
      symbol,
      kind: kind || 'card',
      file: f.rel,
      line: markupLine,
      pages: isRoute ? [routeUrl] : [],
      styleTags: [...new Set(styleTags)],
      styleDetail: styleParts.join(' · ') || (isVue ? 'Vue SFC' : 'Svelte SFC'),
      cssImports,
      sharedComponentImports: [...sharedImportsSet],
      tagSeq: sig.tagSeq,
      classTokens: sig.classTokens,
      gridCols: sig.gridCols,
      nodeCount: sig.nodeCount,
      hasInlineStyle: sig.hasInlineStyle,
      isGenericContainer,
      previewHtml: null,
      rect: { w: 320, h: 160 },
      source: 'static',
    });
  }

  // Attach route usages discovered from static imports
  for (const item of staticComponents) {
    const used = routeUsageMap.get(item.file);
    if (used) {
      item.pages = [...new Set([...item.pages, ...used])];
    }
  }

  // Merge runtime rendered snapshots from visited routes
  const merged = [...staticComponents];
  for (const snap of Array.isArray(runtimeSnapshots) ? runtimeSnapshots : []) {
    const cleanSnap = sanitizeDesignSnapshot(snap);
    for (const blk of cleanSnap.blocks) {
      let matched = null;
      if (blk.file) {
        // React 18 reports absolute source paths; static items hold project-relative ones.
        const sameFile = (m) => m.file === blk.file || blk.file.endsWith(`/${m.file}`);
        matched =
          merged.find((m) => sameFile(m) && blk.symbol && m.symbol === blk.symbol) ||
          merged.find((m) => sameFile(m) && m.line && blk.line && Math.abs(m.line - blk.line) <= 25) ||
          merged.find((m) => sameFile(m));
      }
      if (!matched && blk.symbol) {
        // React 19 drops source locations, so a captured component is matched by name: the one used on this page, else the only one.
        const same = merged.filter((m) => m.source === 'static' && m.symbol === blk.symbol);
        matched = same.find((m) => m.pages.includes(blk.route)) || (same.length === 1 ? same[0] : null);
      }
      if (matched) {
        if (!matched.pages.includes(blk.route)) matched.pages.push(blk.route);
        if (!matched.previewHtml) matched.previewHtml = blk.html;
        if (blk.rect?.w) matched.rect = blk.rect;
        if (blk.classTokens.length) matched.classTokens = [...new Set([...matched.classTokens, ...blk.classTokens])].slice(0, 80);
        if (blk.styleTags.length) matched.styleTags = [...new Set([...matched.styleTags, ...blk.styleTags])];
        if (blk.styleDetail && !matched.styleDetail.includes(blk.styleDetail)) {
          matched.styleDetail = matched.styleDetail ? `${matched.styleDetail} · ${blk.styleDetail}` : blk.styleDetail;
        }
        matched.liveCaptured = true;
        matched.dsId = blk.dsId;
      } else {
        // Runtime block without static file match (e.g. direct DOM/external wrapper)
        merged.push({
          id: blk.dsId || stableId('rt', `${blk.route}:${blk.kind}:${blk.name}`),
          dsId: blk.dsId,
          name: blk.name,
          symbol: blk.symbol || blk.name,
          kind: blk.kind || 'card',
          file: blk.file || `${blk.route} (런타임 캡처)`,
          line: blk.line || 1,
          pages: [blk.route],
          styleTags: blk.styleTags.length ? blk.styleTags : ['Global CSS'],
          styleDetail: blk.styleDetail || blk.inlineClassList || 'computed style',
          cssImports: [],
          sharedComponentImports: [],
          tagSeq: blk.tagSeq,
          classTokens: blk.classTokens,
          gridCols: blk.gridCols,
          nodeCount: blk.nodeCount,
          hasInlineStyle: blk.hasInlineStyle,
          isGenericContainer: blk.nodeCount < 4,
          previewHtml: blk.html,
          rect: blk.rect,
          liveCaptured: true,
          source: 'runtime',
        });
      }
    }
  }

  classifyDesignElements(merged);

  // Order duplicates & live-captured items first so they are immediately visible
  const rank = { duplicate: 0, shared: 1, 'shared-wrapper': 2, unique: 3 };
  merged.sort((a, b) => {
    const lc = (b.liveCaptured ? 1 : 0) - (a.liveCaptured ? 1 : 0);
    if (lc !== 0) return lc;
    const rc = (rank[a.reuseStatus] ?? 9) - (rank[b.reuseStatus] ?? 9);
    if (rc !== 0) return rc;
    return String(a.name).localeCompare(String(b.name));
  });

  const summary = {
    total: merged.length,
    shared: merged.filter((m) => m.reuseStatus === 'shared' || m.reuseStatus === 'shared-wrapper').length,
    duplicates: merged.filter((m) => m.reuseStatus === 'duplicate').length,
    unique: merged.filter((m) => m.reuseStatus === 'unique').length,
    liveCaptured: merged.filter((m) => m.liveCaptured).length,
    stylingStack: {
      tailwind: hasTailwindProject || hasTailwindCssDirective || strictTailwindComponentCount >= 3,
      cssModules: stylesheets.some((s) => s.kind === 'CSS Module') || merged.some((m) => m.styleTags.includes('CSS Module')),
      globalCss: stylesheets.some((s) => s.kind === 'Global CSS') || cssVars.length > 0,
      inline: merged.some((m) => m.styleTags.includes('Inline')),
    },
    guardNote: '공통 컨테이너·클래스나 서로 다른 변수·함수를 바인딩한 공통 컴포넌트/래퍼는 중복 의심에서 자동 제외됩니다.',
  };

  return {
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    root: '.',
    truncated,
    summary,
    items: merged.slice(0, 600),
    componentNames: [...new Set(staticComponents.map((c) => c.symbol))].slice(0, 800),
    stylesheets: stylesheets.slice(0, 60),
    tailwindFiles,
    cssVars: cssVars.slice(0, 80),
  };
}
