import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import ts from 'typescript';
import { languageStats } from './languages.mjs';

const SKIP = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  '_deploy',
  '_migration-evidence',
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

const ROOT_PRIORITY = new Map([
  ['src', 0],
  ['app', 1],
  ['pages', 2],
  ['components', 3],
  ['lib', 4],
  ['server', 5],
  ['api', 6],
  ['functions', 7],
]);

const TYPES = /\.(tsx?|jsx?|mjs|cjs|mts|cts)$/i;
const MAX_CONFIG_BYTES = 128 * 1024;
const EXTENSION_CANDIDATES = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.cts',
  '/index.js',
  '/index.jsx',
];

const UI_TAGS = new Set([
  'button',
  'input',
  'textarea',
  'select',
  'label',
  'form',
  'a',
  'section',
  'div',
  'header',
  'nav',
  'main',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'span',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tr',
  'td',
  'th',
  'article',
  'aside',
  'img',
  'Button',
  'Input',
  'Textarea',
  'Select',
  'Link',
]);

const CONTAINER_TAGS = new Set(['div', 'section', 'header', 'nav', 'main', 'footer', 'form', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'article', 'aside']);
const TEXT_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'span', 'label']);
const INTERACTIVE_TAGS = new Set(['button', 'input', 'textarea', 'select', 'a', 'Button', 'Input', 'Textarea', 'Select', 'Link']);
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const DB_OP_METHODS = new Set(['transaction', 'select', 'insert', 'update', 'delete', 'query', 'execute', 'from']);
const DB_RECEIVER_HINT = /(db|tx|sql|pool|client|prisma|supabase|drizzle|knex)/i;

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 20);
const normalize = (p) => p.split(path.sep).join('/');

export function routePattern(file) {
  let p = normalize(file).replace(/^src\//, '');
  if (/^(app)\/(?:.*\/)?page\.[jt]sx?$/.test(p)) {
    p = p
      .slice(4)
      .replace(/(?:^|\/)page\.[jt]sx?$/, '')
      .split('/')
      .filter((x) => !/^\(.*\)$/.test(x));
    if (p.some((x) => x.startsWith('@') || x.startsWith('('))) return null;
    return '/' + p.join('/');
  }
  if (/^pages\//.test(p) && !/^pages\/(api\/|_|404\.|500\.)/.test(p)) {
    return '/' + p.slice(6).replace(/\.[jt]sx?$/, '').replace(/(^|\/)index$/, '');
  }
  return null;
}

export function apiRoutePattern(file) {
  let p = normalize(file).replace(/^src\//, '');
  if (/^app\/(?:.*\/)?route\.[cm]?[jt]sx?$/.test(p)) {
    const parts = p
      .slice(4)
      .replace(/(?:^|\/)route\.[cm]?[jt]sx?$/, '')
      .split('/')
      .filter((x) => x && !/^\(.*\)$/.test(x));
    if (parts.some((x) => x.startsWith('@') || x.startsWith('('))) return null;
    return '/' + parts.join('/');
  }
  if (/^pages\/api\/.*\.[cm]?[jt]sx?$/.test(p)) {
    return '/' + p.slice(6).replace(/\.[cm]?[jt]sx?$/, '').replace(/(^|\/)index$/, '');
  }
  return null;
}

async function readSingleJsonConfig(resolvedRoot, candidatePath, depth = 0) {
  if (depth > 3) return null;
  try {
    const lst = await fs.lstat(candidatePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_CONFIG_BYTES) return null;
    const real = await fs.realpath(candidatePath);
    const rel = path.relative(resolvedRoot, real);
    if (rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
    const raw = await fs.readFile(real, 'utf8');
    const parsed = ts.parseConfigFileTextToJson(real, raw);
    if (!parsed.config || typeof parsed.config !== 'object') return null;

    let mergedOpts = { ...(parsed.config.compilerOptions || {}) };
    if (typeof parsed.config.extends === 'string' && parsed.config.extends.startsWith('.')) {
      let extTarget = path.resolve(path.dirname(real), parsed.config.extends);
      if (!extTarget.endsWith('.json')) extTarget += '.json';
      const parentCfg = await readSingleJsonConfig(resolvedRoot, extTarget, depth + 1);
      if (parentCfg) {
        mergedOpts = {
          ...parentCfg,
          ...mergedOpts,
          paths: { ...(parentCfg.paths || {}), ...(mergedOpts.paths || {}) },
        };
      }
    }
    return mergedOpts;
  } catch {
    return null;
  }
}

async function readPathAliasConfig(resolvedRoot) {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const candidate = path.join(resolvedRoot, name);
    const opts = await readSingleJsonConfig(resolvedRoot, candidate, 0);
    if (!opts) continue;
    const baseUrl = path.resolve(resolvedRoot, typeof opts.baseUrl === 'string' ? opts.baseUrl : '.');
    const paths = opts.paths && typeof opts.paths === 'object' ? opts.paths : {};
    return { baseUrl, paths, configFile: name };
  }
  return { baseUrl: resolvedRoot, paths: {}, configFile: null };
}

function resolveCandidateFile(basePath, fileMap) {
  const resolvedBase = path.resolve(basePath);
  for (const ext of EXTENSION_CANDIDATES) {
    const full = path.resolve(resolvedBase + ext);
    if (fileMap.has(full)) return full;
  }
  const tsSwapMatch = /^(.*)\.(js|jsx|mjs|cjs)$/i.exec(resolvedBase);
  if (tsSwapMatch) {
    const stem = tsSwapMatch[1];
    for (const altExt of ['.ts', '.tsx', '.mts', '.cts']) {
      const altFull = path.resolve(stem + altExt);
      if (fileMap.has(altFull)) return altFull;
    }
  }
  return null;
}

function resolveAliasImport(specifier, aliasConfig, fileMap) {
  const { baseUrl, paths } = aliasConfig;
  for (const [pattern, targets] of Object.entries(paths)) {
    if (!Array.isArray(targets)) continue;
    const starIdx = pattern.indexOf('*');
    if (starIdx === -1) {
      if (specifier !== pattern) continue;
      for (const t of targets) {
        const hit = resolveCandidateFile(path.resolve(baseUrl, t), fileMap);
        if (hit) return hit;
      }
      continue;
    }
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    const captured = specifier.slice(prefix.length, specifier.length - suffix.length);
    for (const t of targets) {
      const mapped = t.replace('*', captured);
      const hit = resolveCandidateFile(path.resolve(baseUrl, mapped), fileMap);
      if (hit) return hit;
    }
  }
  return null;
}

function detectSdkProvider(mod) {
  if (/supabase/.test(mod)) return 'Supabase';
  if (/firebase\/firestore|firebase-admin\/firestore|@google-cloud\/firestore/.test(mod)) return 'Firestore';
  if (/^firebase(?:\/(?:app|auth|database|storage|functions|analytics))?$|^firebase-admin(?:\/|$)/.test(mod)) return 'Firebase';
  if (/^(ioredis|redis)$/.test(mod)) return 'Redis';
  if (mod === 'pg' || mod === 'postgres' || mod === '@neondatabase/serverless' || mod === '@electric-sql/pglite') {
    return 'PostgreSQL';
  }
  if (mod === 'drizzle-orm' || mod.startsWith('drizzle-orm/')) return 'Drizzle ORM';
  if (mod === '@prisma/client') return 'Prisma';
  if (mod === 'mongodb' || mod === 'mongoose') return 'MongoDB';
  if (mod === 'mysql' || mod === 'mysql2') return 'MySQL';
  if (mod === 'better-sqlite3' || mod === 'sqlite3') return 'SQLite';
  return null;
}

function extractStaticUrlPattern(expr) {
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (ts.isTemplateExpression(expr)) {
    let out = expr.head.text;
    for (const span of expr.templateSpans) {
      out += '[param]' + span.literal.text;
    }
    return out;
  }
  return null;
}

function matchApiRoute(urlText, apiRoutes) {
  if (!urlText || !urlText.startsWith('/')) return null;
  const clean = urlText.split('?')[0].replace(/\/+$/, '') || '/';
  const cleanSegs = clean.split('/').filter(Boolean);
  for (const api of apiRoutes) {
    const apiClean = api.label.replace(/\/+$/, '') || '/';
    if (apiClean === clean) return api;
    const apiSegs = apiClean.split('/').filter(Boolean);
    if (apiSegs.length !== cleanSegs.length) continue;
    let matches = true;
    for (let i = 0; i < apiSegs.length; i++) {
      const a = apiSegs[i];
      const c = cleanSegs[i];
      const isDyn = (a.startsWith('[') && a.endsWith(']')) || a.startsWith(':');
      if (isDyn || c === '[param]') continue;
      if (a !== c) {
        matches = false;
        break;
      }
    }
    if (matches) return api;
  }
  return null;
}

function extractJsxText(node, sf) {
  if (!ts.isJsxElement(node)) return '';
  const parts = [];
  function walkChildren(children) {
    for (const ch of children) {
      if (parts.join(' ').length >= 60) break;
      if (ts.isJsxText(ch)) {
        const t = ch.getText(sf).replace(/\s+/g, ' ').trim();
        if (t) parts.push(t);
      } else if (ts.isJsxExpression(ch) && ch.expression) {
        if (ts.isStringLiteral(ch.expression) || ts.isNoSubstitutionTemplateLiteral(ch.expression)) {
          const t = ch.expression.text.replace(/\s+/g, ' ').trim();
          if (t) parts.push(t);
        } else if (ts.isTemplateExpression(ch.expression)) {
          const t = ch.expression.head.text.replace(/\s+/g, ' ').trim();
          if (t) parts.push(t);
        }
      } else if (ts.isJsxElement(ch)) {
        walkChildren(ch.children);
      } else if (ts.isJsxFragment(ch)) {
        walkChildren(ch.children);
      }
    }
  }
  walkChildren(node.children);
  return parts.join(' ').trim().slice(0, 60);
}

function hasForUpdateInChain(node, sf) {
  let cur = node;
  while (cur) {
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const methodName = cur.expression.name.text;
      if (methodName === 'forUpdate') return true;
      if (methodName === 'for' && cur.arguments?.[0] && ts.isStringLiteral(cur.arguments[0]) && cur.arguments[0].text.toLowerCase() === 'update') {
        return true;
      }
      if (/query/i.test(methodName) && cur.arguments?.[0] && /FOR\s+UPDATE/i.test(cur.arguments[0].getText(sf))) {
        return true;
      }
    }
    if (ts.isStatement(cur) || ts.isBlock(cur) || ts.isFunctionLike(cur) || ts.isSourceFile(cur)) break;
    cur = cur.parent;
  }
  return false;
}

function classifyDbOp(node, sf, hasDbImport) {
  if (ts.isTaggedTemplateExpression(node)) {
    const tagText = node.tag.getText(sf);
    if (tagText === 'sql' || tagText.endsWith('.sql')) {
      const rawSql = node.template.getText(sf);
      return {
        opKind: /FOR\s+UPDATE/i.test(rawSql) ? 'for-update' : 'sql',
        label: 'sql`...`',
        tableHint: null,
        hasLock: /FOR\s+UPDATE/i.test(rawSql),
      };
    }
    return null;
  }
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
  const method = node.expression.name.text;
  if (method === 'for' && node.arguments.length >= 1) {
    const firstArg = node.arguments[0];
    if (ts.isStringLiteral(firstArg) && firstArg.text.toLowerCase() === 'update') {
      return { opKind: 'for-update', label: ".for('update')", tableHint: null, hasLock: true };
    }
  }
  if (!DB_OP_METHODS.has(method)) return null;
  if (method === 'from') {
    // Only count .from(...) after .select() or on supabase-style client, avoid Array.from
    const recv = node.expression.expression.getText(sf);
    if (recv === 'Array' || recv === 'Buffer' || recv === 'Object') return null;
    if (!hasDbImport && !DB_RECEIVER_HINT.test(recv)) return null;
  }
  const recvText = node.expression.expression.getText(sf);
  if (!hasDbImport && !DB_RECEIVER_HINT.test(recvText)) return null;
  if (method === 'from') return null; // represented by surrounding insert/select/update/delete or tx
  let tableHint = null;
  if ((method === 'insert' || method === 'update' || method === 'delete') && node.arguments[0]) {
    tableHint = node.arguments[0].getText(sf).slice(0, 40);
  }
  const label = method === 'transaction' ? 'db.transaction()' : `${method}(${tableHint || ''})`;
  return {
    opKind: method,
    label,
    tableHint,
    hasLock: hasForUpdateInChain(node, sf),
  };
}

// Files a framework or tool loads by naming convention: their exports are entry points, not dead code.
function isEntryFile(rel) {
  return (
    /^(src\/)?app\/(?:.*\/)?(page|layout|template|loading|error|not-found|global-error|default|route|opengraph-image|twitter-image|icon|apple-icon|sitemap|robots|manifest)\.[cm]?[jt]sx?$/.test(rel) ||
    /^(src\/)?pages\//.test(rel) ||
    /^(src\/)?(middleware|instrumentation)\.[cm]?[jt]s$/.test(rel) ||
    /(^|\/)[^/]+\.config\.[cm]?[jt]s$/.test(rel) ||
    /^(src\/)?(main|index|server|app)\.[cm]?[jt]sx?$/.test(rel) ||
    /^(scripts|bin|tools)\//.test(rel) ||
    /^supabase\/functions\//.test(rel) ||
    !rel.includes('/') // root files are run by tooling (service workers, setup files) rather than imported
  );
}
// public/ holds assets served by URL, never imported.
const isSkippedForUnused = (rel) => /\.(test|spec|stories)\.[cm]?[jt]sx?$|(^|\/)__tests__\/|^tests?\/|\.d\.ts$|^public\//.test(rel);

// Declarations no identifier in the project resolves to (imports, JSX tags and shorthand properties included).
function findUnusedCode({ sources, checker, resolvedRoot, fileMap, aliasConfig, truncated }) {
  // A truncated scan may have skipped the importer, so cross-file verdicts need a human check.
  const crossFile = truncated ? 'check' : 'high';
  const relOf = (sf) => normalize(path.relative(resolvedRoot, sf.fileName));
  const lineOf = (sf, n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  const imported = new Set();
  const dynamicTargets = new Set();
  for (const sf of sources) {
    const visit = (n) => {
      let spec = null, dynamic = false;
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) spec = n.moduleSpecifier.text;
      else if (ts.isCallExpression(n) && n.arguments.length === 1 && ts.isStringLiteralLike(n.arguments[0]) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) {
        spec = n.arguments[0].text;
        dynamic = true;
      }
      if (spec) {
        const hit = spec.startsWith('.')
          ? resolveCandidateFile(path.resolve(path.dirname(sf.fileName), spec), fileMap)
          : resolveAliasImport(spec, aliasConfig, fileMap);
        if (hit && hit !== path.resolve(sf.fileName)) {
          imported.add(hit);
          if (dynamic) dynamicTargets.add(hit);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  const refCount = new Map();
  for (const sf of sources) {
    const visit = (n) => {
      if (ts.isIdentifier(n)) {
        const p = n.parent;
        const isDeclName = p && p.name === n && (ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isVariableDeclaration(p) ||
          ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isParameter(p) || ts.isBindingElement(p) ||
          ts.isFunctionExpression(p) || ts.isClassExpression(p));
        if (!isDeclName && !ts.isExportSpecifier(p) && !ts.isExportAssignment(p)) {
          let sym = ts.isShorthandPropertyAssignment(p) && p.name === n ? checker.getShorthandAssignmentValueSymbol(p) : checker.getSymbolAtLocation(n);
          if (sym && sym.flags & ts.SymbolFlags.Alias) {
            try { sym = checker.getAliasedSymbol(sym); } catch { /* unresolved alias */ }
          }
          if (sym) refCount.set(sym, (refCount.get(sym) || 0) + 1);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  const items = [];
  for (const sf of sources) {
    const rel = relOf(sf);
    const full = path.resolve(sf.fileName);
    if (isSkippedForUnused(rel)) continue;
    const entry = isEntryFile(rel) || dynamicTargets.has(full);
    if (!entry && !imported.has(full)) {
      items.push({ kind: 'file', name: path.basename(rel), file: rel, line: 1, exported: false, confidence: crossFile, reason: '어떤 파일에서도 import되지 않음' });
      continue; // its declarations are unreachable too; one finding per file is enough
    }
    const exportedNames = new Set();
    for (const st of sf.statements) {
      if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) exportedNames.add((el.propertyName || el.name).text);
      } else if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) exportedNames.add(st.expression.text);
    }
    const visit = (n) => {
      let nameNode = null, kind = 'function', declNode = n;
      if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) {
        nameNode = n.name;
        if (ts.isClassDeclaration(n)) kind = 'class';
      } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
        nameNode = n.name;
        declNode = n.initializer;
      }
      if (nameNode) {
        const exported = Boolean(ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Export) || exportedNames.has(nameNode.text);
        const sym = checker.getSymbolAtLocation(nameNode);
        if (!(entry && exported) && sym && !refCount.get(sym)) {
          items.push({
            kind: kind === 'function' && /^[A-Z]/.test(nameNode.text) ? 'component' : kind,
            name: nameNode.text, file: rel, line: lineOf(sf, declNode), exported, confidence: exported ? crossFile : 'high',
            reason: exported ? '내보냈지만 프로젝트 안에서 import·사용되지 않음 (외부 공개 API면 정상)' : '선언됐지만 어디에서도 호출·참조되지 않음',
          });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return items;
}

export async function scanProject(root, { maxFiles = 2500, maxBytes = 512 * 1024, maxTotalBytes = 24 * 1024 * 1024 } = {}) {
  const resolvedRoot = await fs.realpath(root);
  if (!(await fs.stat(resolvedRoot)).isDirectory()) throw new Error('Project root must be a directory');

  const files = [];
  const notices = [];
  let bytes = 0;
  let truncated = false;

  async function walk(dir, depth = 0) {
    if (depth > 20) {
      truncated = true;
      notices.push({ kind: 'depth-limit' });
      return;
    }
    const dirName = path.basename(dir);
    const rawEntries = await fs.readdir(dir, { withFileTypes: true });
    const isFunctionsDir = depth === 1 && dirName === 'functions';
    const hasFunctionsSrc = isFunctionsDir && rawEntries.some((e) => e.name === 'src' && e.isDirectory());

    const sortedEntries = rawEntries.sort((a, b) => {
      if (depth === 0) {
        const pa = ROOT_PRIORITY.get(a.name) ?? 99;
        const pb = ROOT_PRIORITY.get(b.name) ?? 99;
        if (pa !== pb) return pa - pb;
      } else if (isFunctionsDir) {
        if (a.name === 'src' && b.name !== 'src') return -1;
        if (b.name === 'src' && a.name !== 'src') return 1;
      }
      return a.name.localeCompare(b.name);
    });

    for (const entry of sortedEntries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) {
        notices.push({
          kind: 'symlink-skipped',
          path: normalize(path.relative(resolvedRoot, path.join(dir, entry.name))),
        });
        continue;
      }
      if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
      if (hasFunctionsSrc && entry.isDirectory() && entry.name === 'lib') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && TYPES.test(entry.name)) {
        const real = await fs.realpath(full);
        const relative = path.relative(resolvedRoot, real);
        if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
        const stat = await fs.stat(real);
        if (stat.size > maxBytes || bytes + stat.size > maxTotalBytes) {
          truncated = true;
          continue;
        }
        const text = await fs.readFile(real, 'utf8');
        bytes += stat.size;
        files.push({ full: real, relative: normalize(relative), text });
      }
    }
  }

  await walk(resolvedRoot);
  const aliasConfig = await readPathAliasConfig(resolvedRoot);
  const fileMap = new Map(files.map((f) => [f.full, f]));

  // Compiler host only serves files already accepted by the bounded scanner.
  const host = {
    getSourceFile: (name, languageVersion) => {
      const f = fileMap.get(path.resolve(name));
      return f ? ts.createSourceFile(f.full, f.text, languageVersion, true) : undefined;
    },
    getDefaultLibFileName: () => '',
    writeFile: () => {},
    getCurrentDirectory: () => resolvedRoot,
    getDirectories: () => [],
    fileExists: (n) => fileMap.has(path.resolve(n)),
    readFile: (n) => fileMap.get(path.resolve(n))?.text,
    getCanonicalFileName: (n) => n,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    resolveModuleNames: (names, containingFile) =>
      names.map((name) => {
        if (name.startsWith('.')) {
          const hit = resolveCandidateFile(path.resolve(path.dirname(containingFile), name), fileMap);
          return hit ? { resolvedFileName: hit, isExternalLibraryImport: false } : undefined;
        }
        const aliasHit = resolveAliasImport(name, aliasConfig, fileMap);
        return aliasHit ? { resolvedFileName: aliasHit, isExternalLibraryImport: false } : undefined;
      }),
  };

  const program = ts.createProgram(
    files.map((f) => f.full),
    {
      allowJs: true,
      noLib: true,
      noEmit: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.Preserve,
    },
    host,
  );
  const checker = program.getTypeChecker();

  const nodes = [];
  const edges = [];
  const functions = new Map();
  const sources = [];
  const findings = [];
  const apiRoutes = [];
  const uiElements = {};
  const envRefs = [];
  const envRefSeen = new Set();
  const fileMeta = {};
  const fileDbResources = new Map();
  const fileStateVars = new Map();

  const addNode = (n) => {
    nodes.push(n);
    return n;
  };
  const edge = (source, target, kind, evidence) =>
    edges.push({
      id: hash(source + '|' + target + '|' + kind + '|' + JSON.stringify(evidence)),
      source,
      target,
      kind,
      basis: 'static',
      evidence,
    });

  const projectId = 'project:' + hash(resolvedRoot);
  addNode({
    id: projectId,
    kind: 'project',
    label: path.basename(resolvedRoot),
    path: resolvedRoot,
    basis: 'static',
    status: 'scanned',
  });

  const fnKinds = (n) =>
    ts.isFunctionDeclaration(n) ||
    ts.isFunctionExpression(n) ||
    ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n);

  const loc = (sf, n) => ({
    file: normalize(path.relative(resolvedRoot, sf.fileName)),
    line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
  });

  const addEnvRef = (key, file, line) => {
    if (!key) return;
    const dedupe = `${key}|${file}|${line}`;
    if (envRefSeen.has(dedupe)) return;
    envRefSeen.add(dedupe);
    envRefs.push({ key, file, line });
  };

  for (const f of files) {
    const sf = program.getSourceFile(f.full);
    if (!sf) continue;
    sources.push(sf);

    const id = 'file:' + hash(f.relative);
    const route = routePattern(f.relative);
    const apiRoute = apiRoutePattern(f.relative);
    const imports = [];
    const resourceIdsForFile = [];

    addNode({ id, kind: 'file', label: path.basename(f.relative), path: f.relative, basis: 'static' });
    edge(projectId, id, 'contains', { file: f.relative });

    if (route !== null) {
      const rid = 'route:' + hash(f.relative);
      addNode({
        id: rid,
        kind: 'route',
        label: route,
        path: f.relative,
        basis: 'static',
        status: route.includes('[') ? 'needs-parameter' : 'not-visited',
      });
      edge(rid, id, 'implemented-by', { file: f.relative });
    }

    if (apiRoute !== null) {
      const methods = [];
      for (const st of sf.statements) {
        const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
        const isExport = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (!isExport) continue;
        if (ts.isFunctionDeclaration(st) && st.name && HTTP_METHODS.has(st.name.text)) {
          methods.push(st.name.text);
        } else if (ts.isVariableStatement(st)) {
          for (const decl of st.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && HTTP_METHODS.has(decl.name.text)) {
              methods.push(decl.name.text);
            }
          }
        }
      }
      const aid = 'api:' + hash(f.relative);
      const apiNode = addNode({
        id: aid,
        kind: 'api',
        label: apiRoute,
        path: f.relative,
        methods,
        basis: 'static',
        status: 'not-observed',
      });
      apiRoutes.push(apiNode);
      edge(aid, id, 'implemented-by', { file: f.relative });
    }

    if (/(^|\/)(__mocks__|mocks?|fixtures?|seeds?)(\/|\.)/i.test(f.relative)) {
      findings.push({
        kind: 'sample-candidate',
        file: f.relative,
        reason: 'Mock/fixture/seed path naming; not proof of runtime use.',
        certainty: 'heuristic',
      });
    }

    for (const imp of sf.statements.filter(ts.isImportDeclaration)) {
      const mod = imp.moduleSpecifier.text;
      if (!mod) continue;
      imports.push(mod);
      if (mod.startsWith('.')) continue;
      const provider = detectSdkProvider(mod);
      if (provider) {
        const rid = 'resource:' + hash(provider);
        if (!nodes.some((n) => n.id === rid)) {
          addNode({
            id: rid,
            kind: 'resource',
            label: provider,
            basis: 'static',
            status: 'dependency-only',
            environment: 'unknown',
            provenance: 'unknown',
          });
        }
        resourceIdsForFile.push(rid);
        edge(id, rid, 'imports-sdk', loc(sf, imp));
      }
      if (/(^|\/)(msw|faker)(\/|$)|@faker-js/.test(mod)) {
        findings.push({
          kind: 'mock-library-import',
          file: f.relative,
          line: loc(sf, imp).line,
          reason: mod,
          certainty: 'static-import',
        });
      }
    }

    const exportsList = [];
    for (const st of sf.statements) {
      const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
      const isExport = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      if (!isExport) continue;
      if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
        exportsList.push(st.name.text);
      } else if (ts.isVariableStatement(st)) {
        for (const decl of st.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) exportsList.push(decl.name.text);
        }
      }
    }

    fileDbResources.set(f.relative, [...new Set(resourceIdsForFile)]);
    fileMeta[f.relative] = {
      lineCount: sf.getLineAndCharacterOfPosition(sf.getEnd()).line + 1,
      route,
      apiRoute,
      imports,
      exports: exportsList,
    };

    const stateEntries = [];
    fileStateVars.set(f.relative, stateEntries);

    function visitPass1(n, ownerFnId = null) {
      let currentFnId = ownerFnId;
      if (fnKinds(n) && n.body) {
        const location = loc(sf, n);
        const name =
          n.name?.getText(sf) ||
          (ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)
            ? n.parent.name.text
            : ts.isJsxExpression(n.parent)
              ? 'inline handler'
              : 'anonymous');
        const fid = 'function:' + hash(f.relative + ':' + n.getStart(sf));
        functions.set(n, fid);
        addNode({
          id: fid,
          kind: 'function',
          label: name,
          path: f.relative,
          line: location.line,
          endLine: sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1,
          basis: 'static',
          status: 'not-observed',
        });
        edge(id, fid, 'declares', location);
        currentFnId = fid;
      }

      if (ts.isVariableDeclaration(n) && ts.isArrayBindingPattern(n.name) && n.initializer && ts.isCallExpression(n.initializer)) {
        const callee = ts.isPropertyAccessExpression(n.initializer.expression)
          ? n.initializer.expression.name.text
          : ts.isIdentifier(n.initializer.expression)
            ? n.initializer.expression.text
            : '';
        if (callee === 'useState' || callee === 'useReducer') {
          const els = n.name.elements;
          const stateEl = els[0] && ts.isBindingElement(els[0]) && ts.isIdentifier(els[0].name) ? els[0].name.text : null;
          const setterEl = els[1] && ts.isBindingElement(els[1]) && ts.isIdentifier(els[1].name) ? els[1].name.text : null;
          if (stateEl) {
            const location = loc(sf, n);
            const sid = 'state:' + hash(f.relative + ':' + n.getStart(sf));
            const stateLabel = setterEl ? `${stateEl} / ${setterEl}` : stateEl;
            addNode({
              id: sid,
              kind: 'state',
              label: stateLabel,
              stateVar: stateEl,
              setter: setterEl,
              path: f.relative,
              line: location.line,
              basis: 'static',
              status: 'not-observed',
            });
            edge(id, sid, 'declares-state', location);
            if (currentFnId) edge(currentFnId, sid, 'owns-state', location);
            stateEntries.push({ sid, stateName: stateEl, setterName: setterEl });
          }
        }
      }

      ts.forEachChild(n, (c) => visitPass1(c, currentFnId));
    }
    visitPass1(sf);

    if (sf.parseDiagnostics.length) {
      notices.push({ kind: 'parse-diagnostic', file: f.relative, count: sf.parseDiagnostics.length });
    }
  }

  function resolveFunction(expr) {
    if (!expr) return null;
    if (functions.has(expr)) return functions.get(expr);
    let sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expr) ? expr.name : expr);
    if (sym?.flags & ts.SymbolFlags.Alias) {
      try {
        sym = checker.getAliasedSymbol(sym);
      } catch {
        return null;
      }
    }
    for (const d of sym?.declarations || []) {
      if (functions.has(d)) return functions.get(d);
      if (d.initializer && functions.has(d.initializer)) return functions.get(d.initializer);
    }
    return null;
  }

  for (const sf of sources) {
    const relFile = normalize(path.relative(resolvedRoot, sf.fileName));
    const fileId = 'file:' + hash(relFile);
    const fileResources = fileDbResources.get(relFile) || [];
    const hasDbImport = fileResources.length > 0;
    const stateEntries = fileStateVars.get(relFile) || [];
    const fileUiList = [];

    function visitPass2(n, owner = null, inTx = false) {
      const current = functions.get(n) || owner;
      let nextInTx = inTx;

      if (ts.isCallExpression(n)) {
        const callerId = current || fileId;
        const target = resolveFunction(n.expression);
        if (target) edge(callerId, target, 'calls', loc(sf, n));

        // fetch('/api/...') edge
        const isFetch =
          (ts.isIdentifier(n.expression) && n.expression.text === 'fetch') ||
          (ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === 'fetch' &&
            /^(window|globalThis|self)$/.test(n.expression.expression.getText(sf)));
        if (isFetch && n.arguments[0]) {
          const urlPattern = extractStaticUrlPattern(n.arguments[0]);
          const matchedApi = matchApiRoute(urlPattern, apiRoutes);
          if (matchedApi) {
            edge(callerId, matchedApi.id, 'fetches-api', { ...loc(sf, n), url: urlPattern });
          }
        }

        // State setter call
        if (ts.isIdentifier(n.expression) && stateEntries.length) {
          const stMatch = stateEntries.find((s) => s.setterName && s.setterName === n.expression.text);
          if (stMatch) {
            edge(callerId, stMatch.sid, 'updates-state', loc(sf, n));
          }
        }

        // DB / ORM operation detection
        const dbOp = classifyDbOp(n, sf, hasDbImport);
        if (dbOp) {
          const location = loc(sf, n);
          const did = 'db-op:' + hash(relFile + ':' + n.getStart(sf));
          addNode({
            id: did,
            kind: 'db-op',
            label: dbOp.label,
            opKind: dbOp.opKind,
            tableHint: dbOp.tableHint,
            path: relFile,
            line: location.line,
            inTransaction: inTx || dbOp.opKind === 'transaction',
            hasLock: dbOp.hasLock,
            basis: 'static',
            status: 'not-observed',
          });
          edge(callerId, did, 'queries-db', location);
          for (const rid of fileResources) {
            edge(did, rid, 'uses-resource', location);
          }
          if (dbOp.opKind === 'transaction') nextInTx = true;
        }
      } else if (ts.isTaggedTemplateExpression(n)) {
        const dbOp = classifyDbOp(n, sf, hasDbImport);
        if (dbOp) {
          const location = loc(sf, n);
          const did = 'db-op:' + hash(relFile + ':' + n.getStart(sf));
          addNode({
            id: did,
            kind: 'db-op',
            label: dbOp.label,
            opKind: dbOp.opKind,
            tableHint: dbOp.tableHint,
            path: relFile,
            line: location.line,
            inTransaction: inTx,
            hasLock: dbOp.hasLock,
            basis: 'static',
            status: 'not-observed',
          });
          edge(current || fileId, did, 'queries-db', location);
          for (const rid of fileResources) {
            edge(did, rid, 'uses-resource', location);
          }
        }
      }

      // Env reference scanning (identifiers & bracket accesses on process.env / import.meta.env)
      if (ts.isPropertyAccessExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const objText = n.expression.getText(sf);
        if (objText === 'process.env' || objText === 'import.meta.env') {
          addEnvRef(n.name.text, relFile, loc(sf, n).line);
        }
      } else if (ts.isElementAccessExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const objText = n.expression.getText(sf);
        if ((objText === 'process.env' || objText === 'import.meta.env') && n.argumentExpression && ts.isStringLiteral(n.argumentExpression)) {
          addEnvRef(n.argumentExpression.text, relFile, loc(sf, n).line);
        }
      }

      // JSX handlers + UI element collection
      if (ts.isJsxAttribute(n) && /^on[A-Z]/.test(n.name.text) && n.initializer && ts.isJsxExpression(n.initializer) && n.initializer.expression) {
        const target = resolveFunction(n.initializer.expression);
        if (target) edge(fileId, target, 'handler:' + n.name.text, loc(sf, n));
      }

      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
        const opening = ts.isJsxElement(n) ? n.openingElement : n;
        const tag = opening.tagName.getText(sf);
        if (UI_TAGS.has(tag)) {
          const attrs = {};
          const handlers = [];
          for (const attr of opening.attributes.properties) {
            if (!ts.isJsxAttribute(attr)) continue;
            const attrName = attr.name.text;
            if (attr.initializer && ts.isStringLiteral(attr.initializer)) {
              attrs[attrName] = attr.initializer.text;
            } else if (
              attr.initializer &&
              ts.isJsxExpression(attr.initializer) &&
              attr.initializer.expression &&
              (ts.isStringLiteral(attr.initializer.expression) ||
                ts.isNoSubstitutionTemplateLiteral(attr.initializer.expression))
            ) {
              attrs[attrName] = attr.initializer.expression.text;
            } else if (/^on[A-Z]/.test(attrName) && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
              const targetNodeId = resolveFunction(attr.initializer.expression);
              const exprText = attr.initializer.expression.getText(sf).slice(0, 60);
              handlers.push({
                event: attrName,
                targetName: exprText,
                targetNodeId: targetNodeId || null,
                line: loc(sf, attr).line,
              });
            }
          }
          const startLine = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          const endLine = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
          const role = INTERACTIVE_TAGS.has(tag) ? 'interactive' : CONTAINER_TAGS.has(tag) ? 'container' : TEXT_TAGS.has(tag) ? 'text' : 'element';
          fileUiList.push({
            tag,
            role,
            text: extractJsxText(n, sf),
            id: attrs.id || null,
            name: attrs.name || null,
            href: attrs.href || null,
            ariaLabel: attrs['aria-label'] || null,
            dataUiFeature: attrs['data-ui-feature'] || null,
            placeholder: attrs.placeholder || null,
            className: attrs.className ? attrs.className.slice(0, 80) : null,
            line: startLine,
            endLine,
            handlers,
          });
        }
      }

      ts.forEachChild(n, (c) => visitPass2(c, current, nextInTx));
    }

    visitPass2(sf);
    if (fileUiList.length) uiElements[relFile] = fileUiList;
  }

  const unusedItems = findUnusedCode({ sources, checker, resolvedRoot, fileMap, aliasConfig, truncated });
  const unusedAt = new Set(unusedItems.map((u) => `${u.file}:${u.line}`));
  for (const n of nodes) if (n.kind === 'function' && unusedAt.has(`${n.path}:${n.line}`)) n.unused = true;

  return {
    schemaVersion: 1,
    languages: await languageStats(resolvedRoot),
    unused: {
      items: unusedItems.slice(0, 500),
      total: unusedItems.length,
      limitations: [
        'Static references only: names used through strings, reflection, eval or a package consumer outside this project are not seen.',
        'Framework convention files (Next.js app/pages, middleware, *.config, main/index, scripts) and dynamically imported files count as entry points.',
        'Test, spec, stories and .d.ts files are not checked.',
      ],
    },
    mode: 'static',
    root: resolvedRoot,
    generatedAt: new Date().toISOString(),
    nodes,
    edges: [...new Map(edges.map((e) => [e.id, e])).values()],
    findings,
    notices,
    uiElements,
    envRefs,
    fileMeta,
    coverage: {
      files: files.length,
      truncated,
      runtime: 'not-instrumented',
      tsconfigPaths: Boolean(aliasConfig.configFile && Object.keys(aliasConfig.paths || {}).length > 0),
      limitations: [
        aliasConfig.configFile
          ? `Relative imports + ${aliasConfig.configFile} paths resolved; no package exports or dynamic imports.`
          : 'Relative imports only; no tsconfig aliases, dynamic imports or full type/data-flow analysis.',
        'Route inference: Next-style app/page, app/api/route, and pages file conventions only.',
        'SDK imports do not establish connection, environment, database access, or data authenticity.',
        'No project code is executed; no .env values or request payloads are read by scanProject.',
      ],
    },
  };
}

export async function scanSingleFileUpdate(prevGraph, root, relPath, { maxBytes = 512 * 1024 } = {}) {
  if (!prevGraph) return scanProject(root);
  const resolvedRoot = await fs.realpath(root);
  const cleanRel = normalize(String(relPath || '').replace(/^\.\//, ''));
  if (!cleanRel || path.isAbsolute(cleanRel) || cleanRel.split('/').some((s) => s === '..' || s.startsWith('.') || s === 'node_modules')) {
    return prevGraph;
  }
  const full = path.resolve(resolvedRoot, cleanRel);
  const lst = await fs.lstat(full).catch(() => null);
  if (!lst) {
    const nextNodes = (prevGraph.nodes || []).filter((n) => n.path !== cleanRel);
    const keepIds = new Set(nextNodes.map((n) => n.id));
    const nextEdges = (prevGraph.edges || []).filter((e) => keepIds.has(e.from) && keepIds.has(e.to));
    const nextUi = { ...(prevGraph.uiElements || {}) };
    delete nextUi[cleanRel];
    const nextMeta = { ...(prevGraph.fileMeta || {}) };
    delete nextMeta[cleanRel];
    const nextEnv = (prevGraph.envRefs || []).filter((r) => r.file !== cleanRel);
    return {
      ...prevGraph,
      generatedAt: new Date().toISOString(),
      nodes: nextNodes,
      edges: nextEdges,
      uiElements: nextUi,
      fileMeta: nextMeta,
      envRefs: nextEnv,
    };
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxBytes || !TYPES.test(cleanRel)) {
    return prevGraph;
  }
  const real = await fs.realpath(full);
  const relCheck = path.relative(resolvedRoot, real);
  if (relCheck.startsWith('..' + path.sep) || path.isAbsolute(relCheck)) return prevGraph;

  const text = await fs.readFile(real, 'utf8');
  const sf = ts.createSourceFile(real, text, ts.ScriptTarget.ESNext, true);
  const exportsList = [];
  const imports = [];
  let hasDbImport = false;
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && st.moduleSpecifier?.text) {
      imports.push(st.moduleSpecifier.text);
      if (detectSdkProvider(st.moduleSpecifier.text) || /drizzle|prisma|typeorm|kysely|knex/i.test(st.moduleSpecifier.text)) {
        hasDbImport = true;
      }
    }
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    if (!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) exportsList.push(st.name.text);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) exportsList.push(d.name.text);
      }
    }
  }

  const locLine = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const route = routePattern(cleanRel);
  const apiRoute = apiRoutePattern(cleanRel);
  const fileNodeId = `file:${hash(cleanRel)}`;
  const newFileNodes = [
    { id: fileNodeId, kind: 'file', label: path.basename(cleanRel), path: cleanRel, line: 1, runtime: 'static-ast' },
  ];
  if (route) newFileNodes.push({ id: `route:${hash(cleanRel)}`, kind: 'route', label: route, path: cleanRel, line: 1, runtime: 'static-ast' });
  if (apiRoute) newFileNodes.push({ id: `api:${hash(cleanRel)}`, kind: 'api', label: apiRoute, path: cleanRel, line: 1, runtime: 'static-ast' });

  const localFnIds = new Map();
  const seenDbLines = new Set();
  const pendingHandlers = [];
  const fileUiList = [];
  const nextFileEnvRefs = [];
  const seenEnv = new Set();

  const fnNameForNode = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
    if (ts.isMethodDeclaration(n) && n.name) return n.name.getText(sf);
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) {
      return n.parent.name.text;
    }
    return null;
  };

  function visit(n, ownerId = fileNodeId) {
    let nextOwner = ownerId;
    if (ts.isFunctionLike(n)) {
      const fnName = fnNameForNode(n);
      if (fnName) {
        const line = locLine(n);
        const fnId = `fn:${hash(`${cleanRel}:${fnName}:${line}`)}`;
        localFnIds.set(fnName, fnId);
        newFileNodes.push({ id: fnId, kind: 'function', label: fnName, path: cleanRel, line, runtime: 'static-ast' });
        nextOwner = fnId;
      }
    }

    if (ts.isPropertyAccessExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const o = n.expression.getText(sf);
      if (o === 'process.env' || o === 'import.meta.env') {
        const line = locLine(n);
        const k = `${n.name.text}|${line}`;
        if (!seenEnv.has(k)) { seenEnv.add(k); nextFileEnvRefs.push({ key: n.name.text, file: cleanRel, line }); }
      }
    } else if (ts.isElementAccessExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const o = n.expression.getText(sf);
      if ((o === 'process.env' || o === 'import.meta.env') && n.argumentExpression && ts.isStringLiteral(n.argumentExpression)) {
        const envName = n.argumentExpression.text;
        const line = locLine(n);
        const k = `${envName}|${line}`;
        if (!seenEnv.has(k)) { seenEnv.add(k); nextFileEnvRefs.push({ key: envName, file: cleanRel, line }); }
      }
    }

    const dbOp = classifyDbOp(n, sf, hasDbImport);
    if (dbOp) {
      const line = locLine(n);
      const dk = `${dbOp.label}|${line}`;
      if (!seenDbLines.has(dk)) {
        seenDbLines.add(dk);
        newFileNodes.push({
          id: `dbop:${hash(`${cleanRel}:${line}:${dbOp.label}`)}`,
          kind: 'db-op',
          opKind: dbOp.opKind,
          label: dbOp.label,
          tableHint: dbOp.tableHint,
          hasLock: Boolean(dbOp.hasLock),
          inTransaction: false,
          path: cleanRel,
          line,
          runtime: 'static-ast',
        });
      }
    }

    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
      const opening = ts.isJsxElement(n) ? n.openingElement : n;
      const tag = opening.tagName.getText(sf);
      if (UI_TAGS.has(tag)) {
        const attrs = {};
        const handlers = [];
        for (const attr of opening.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) continue;
          const attrName = attr.name.text;
          if (attr.initializer && ts.isStringLiteral(attr.initializer)) {
            attrs[attrName] = attr.initializer.text;
          } else if (
            attr.initializer &&
            ts.isJsxExpression(attr.initializer) &&
            attr.initializer.expression &&
            (ts.isStringLiteral(attr.initializer.expression) || ts.isNoSubstitutionTemplateLiteral(attr.initializer.expression))
          ) {
            attrs[attrName] = attr.initializer.expression.text;
          } else if (/^on[A-Z]/.test(attrName) && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            const targetName = attr.initializer.expression.getText(sf).slice(0, 60);
            const hObj = { event: attrName, targetName, targetNodeId: null, line: locLine(attr) };
            handlers.push(hObj);
            pendingHandlers.push(hObj);
          }
        }
        const role = INTERACTIVE_TAGS.has(tag) ? 'interactive' : CONTAINER_TAGS.has(tag) ? 'container' : TEXT_TAGS.has(tag) ? 'text' : 'element';
        fileUiList.push({
          tag, role, text: extractJsxText(n, sf), id: attrs.id || null, name: attrs.name || null, href: attrs.href || null,
          ariaLabel: attrs['aria-label'] || null, dataUiFeature: attrs['data-ui-feature'] || null, placeholder: attrs.placeholder || null,
          className: attrs.className ? attrs.className.slice(0, 80) : null,
          line: locLine(n), endLine: sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1, handlers,
        });
      }
    }
    ts.forEachChild(n, (c) => visit(c, nextOwner));
  }
  visit(sf, fileNodeId);

  for (const h of pendingHandlers) {
    const cleanExpr = h.targetName.replace(/\(\)\s*$/, '').split('.').pop();
    if (localFnIds.has(cleanExpr)) h.targetNodeId = localFnIds.get(cleanExpr);
  }

  const replaceableKinds = new Set(['file', 'route', 'api', 'function', 'db-op']);
  const keptNodes = (prevGraph.nodes || []).filter((n) => !(n.path === cleanRel && replaceableKinds.has(n.kind)));
  const nextNodes = keptNodes.concat(newFileNodes);

  const nextUiElements = { ...(prevGraph.uiElements || {}) };
  if (fileUiList.length) nextUiElements[cleanRel] = fileUiList;
  else delete nextUiElements[cleanRel];

  const nextFileMeta = {
    ...(prevGraph.fileMeta || {}),
    [cleanRel]: {
      lineCount: sf.getLineAndCharacterOfPosition(sf.getEnd()).line + 1,
      route,
      apiRoute,
      imports,
      exports: exportsList,
    },
  };

  const nextEnvRefs = (prevGraph.envRefs || []).filter((r) => r.file !== cleanRel).concat(nextFileEnvRefs);
  return {
    ...prevGraph,
    generatedAt: new Date().toISOString(),
    nodes: nextNodes,
    uiElements: nextUiElements,
    fileMeta: nextFileMeta,
    envRefs: nextEnvRefs,
  };
}
