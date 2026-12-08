import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import ts from 'typescript';
import { languageStats } from './languages.mjs';
import { extractFrameworkMetadataForFile } from './route-adapters.mjs';
import { extractFlowForFile } from './flow-scanner.mjs';
import { detectMobileProject } from './mobile-detector.mjs';
import {
  MOBILE_SOURCE_RE,
  MOBILE_XML_RE,
  RN_UI_TAGS,
  RN_INTERACTIVE_TAGS,
  RN_CONTAINER_TAGS,
  RN_TEXT_TAGS,
  scanMobileSources,
  mergeMobileIntoGraph,
} from './mobile-scanner.mjs';

const SKIP = new Set([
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
// Route/layout/middleware files may exceed maxBytes (a 559KB page.tsx is real) up to this cap.
const MAX_ENTRY_FILE_BYTES = 2 * 1024 * 1024;
const OVERSIZED_UI_CAP = 60;
const ROUTE_ENTRY_RE = /(?:^|\/)(?:page|layout|route|middleware|proxy)\.[cm]?[jt]sx?$|(?:^|\/)pages\/.+\.[cm]?[jt]sx?$/i;
// Test/script/fixture trees inflate the graph without adding app routes, APIs or components.
const BLOAT_PATH_RES = [
  /(?:^|\/)(?:__tests__|__mocks__|fixtures)\//i,
  /\.(?:test|spec|stories)\.[cm]?[jt]sx?$/i,
  /(?:^|\/)functions\/scripts\//i,
  /(?:^|\/)scripts\/migrations?\//i,
  /(?:^|\/)scripts\/(?:.+\/)?(?:test-|rehearse-|attest-|parity-|apply-|reconcile-|backfill-)[^/]+\.[cm]?[jt]sx?$/i,
];

/** Collapses repeated call sites between the same two functions into one edge (first site kept, count recorded). */
function dedupeEdges(edges) {
  const out = new Map();
  for (const e of edges) {
    const key = e.kind === 'calls' ? `calls|${e.source}|${e.target}` : e.id;
    const prev = out.get(key);
    if (prev) {
      if (e.kind === 'calls') prev.evidence = { ...prev.evidence, count: (prev.evidence?.count || 1) + 1 };
      continue;
    }
    out.set(key, e);
  }
  return [...out.values()];
}

export function isRouteEntryFile(rel) {
  return ROUTE_ENTRY_RE.test(rel);
}

export function isBloatPath(rel) {
  return BLOAT_PATH_RES.some((re) => re.test(rel));
}

/** Projects with src/, app/ or pages/ have a real app tree, so script/test bloat can be skipped safely. */
export async function hasAppSourceDir(root) {
  for (const d of ['src', 'app', 'pages']) {
    try {
      if ((await fs.stat(path.join(root, d))).isDirectory()) return true;
    } catch {}
  }
  return false;
}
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

  const candidateNames = new Set();
  for (const sf of sources) {
    const collectNames = (n) => {
      if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) {
        candidateNames.add(n.name.text);
      } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
        candidateNames.add(n.name.text);
      } else if (ts.isImportClause(n) && n.name) {
        candidateNames.add(n.name.text);
      } else if (ts.isImportSpecifier(n)) {
        candidateNames.add(n.name.text);
      } else if (ts.isNamespaceImport(n)) {
        candidateNames.add(n.name.text);
      } else if (ts.isExportSpecifier(n)) {
        candidateNames.add(n.name.text);
        if (n.propertyName) candidateNames.add(n.propertyName.text);
      }
      ts.forEachChild(n, collectNames);
    };
    collectNames(sf);
  }

  const refCount = new Map();
  for (const sf of sources) {
    const visit = (n) => {
      if (ts.isIdentifier(n) && candidateNames.has(n.text)) {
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

const MOCK_SYMBOL_RE = /^(?:mock|dummy|sample|fixture|fallback)[A-Z_][A-Za-z0-9_]*$/i;

function detectCatchFallbackCandidate(tryStmt, sf, mockImportedIdents, hasDbImport) {
  if (!ts.isTryStatement(tryStmt) || !tryStmt.catchClause) return null;
  let tryHasNetworkOrDb = false;
  function checkTry(node) {
    if (tryHasNetworkOrDb) return;
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
        tryHasNetworkOrDb = true;
        return;
      }
      if (classifyDbOp(node, sf, hasDbImport)) {
        tryHasNetworkOrDb = true;
        return;
      }
    }
    ts.forEachChild(node, checkTry);
  }
  checkTry(tryStmt.tryBlock);
  if (!tryHasNetworkOrDb) return null;

  let hasThrow = false;
  let hasErrorStatus = false;
  let matchedSymbol = null;
  function checkCatch(node) {
    if (ts.isThrowStatement(node)) {
      hasThrow = true;
      return;
    }
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'status' && ts.isNumericLiteral(node.initializer)) {
      const code = Number(node.initializer.text);
      if (code >= 400) hasErrorStatus = true;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'status' && node.arguments[0] && ts.isNumericLiteral(node.arguments[0])) {
      const code = Number(node.arguments[0].text);
      if (code >= 400) hasErrorStatus = true;
    }
    if (!matchedSymbol && (ts.isReturnStatement(node) || ts.isCallExpression(node))) {
      const scanIdents = (sub) => {
        if (matchedSymbol) return;
        if (ts.isIdentifier(sub) && (mockImportedIdents.has(sub.text) || MOCK_SYMBOL_RE.test(sub.text))) {
          matchedSymbol = sub.text;
          return;
        }
        ts.forEachChild(sub, scanIdents);
      };
      if (ts.isReturnStatement(node) && node.expression) scanIdents(node.expression);
      else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^set[A-Z]/.test(node.expression.text) && node.arguments[0]) {
        scanIdents(node.arguments[0]);
      }
    }
    ts.forEachChild(node, checkCatch);
  }
  checkCatch(tryStmt.catchClause.block);
  if (hasThrow || hasErrorStatus || !matchedSymbol) return null;
  return matchedSymbol;
}

export async function scanProject(root, { maxFiles = 2500, maxBytes = 512 * 1024, maxTotalBytes = 24 * 1024 * 1024 } = {}) {
  const resolvedRoot = await fs.realpath(root);
  if (!(await fs.stat(resolvedRoot)).isDirectory()) throw new Error('Project root must be a directory');

  const files = [];
  const notices = [];
  let bytes = 0;
  let truncated = false;
  const rawPaths = [];
  const candidates = [];
  // Collect paths cheaply past maxFiles so route/layout files deep in the tree still win the read budget.
  const candidateCap = maxFiles * 8;
  const skipBloat = await hasAppSourceDir(resolvedRoot);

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
      if (rawPaths.length >= candidateCap) {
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
        if (skipBloat && isBloatPath(normalize(path.relative(resolvedRoot, full)) + '/')) continue;
        await walk(full, depth + 1);
      } else if (entry.isFile() && TYPES.test(entry.name)) {
        const approxRel = normalize(path.relative(resolvedRoot, full));
        if (skipBloat && isBloatPath(approxRel)) continue;
        rawPaths.push(full);
      }
    }
  }

  await walk(resolvedRoot);
  const IO_BATCH = 24;
  for (let i = 0; i < rawPaths.length; i += IO_BATCH) {
    const chunk = rawPaths.slice(i, i + IO_BATCH);
    const meta = await Promise.all(
      chunk.map(async (full) => {
        try {
          const real = await fs.realpath(full);
          const relative = path.relative(resolvedRoot, real);
          if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
          const rel = normalize(relative);
          if (skipBloat && isBloatPath(rel)) return null;
          const stat = await fs.stat(real);
          return { full: real, relative: rel, size: stat.size, entry: isRouteEntryFile(rel) };
        } catch {
          return null;
        }
      }),
    );
    for (const m of meta) {
      if (m) candidates.push(m);
    }
  }
  // Stable: route/layout/middleware entries first, everything else keeps walk order.
  candidates.sort((a, b) => Number(b.entry) - Number(a.entry));
  const selected = [];
  for (const c of candidates) {
    if (selected.length >= maxFiles) {
      truncated = true;
      break;
    }
    const oversized = c.size > maxBytes;
    if ((oversized && !(c.entry && c.size <= MAX_ENTRY_FILE_BYTES)) || bytes + c.size > maxTotalBytes) {
      truncated = true;
      continue;
    }
    bytes += c.size;
    selected.push({ ...c, oversized });
  }
  for (let i = 0; i < selected.length; i += IO_BATCH) {
    const chunk = selected.slice(i, i + IO_BATCH);
    const texts = await Promise.all(chunk.map((c) => fs.readFile(c.full, 'utf8').catch(() => null)));
    for (let j = 0; j < chunk.length; j++) {
      if (texts[j] === null) continue;
      files.push({ full: chunk[j].full, relative: chunk[j].relative, text: texts[j], oversized: chunk[j].oversized });
    }
  }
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
  const seenResourceIds = new Set();
  const seenRouteKeys = new Set();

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

  const addEnvRef = (key, file, line, extra = {}) => {
    if (!key) return;
    const dedupe = `${key}|${file}|${line}`;
    if (envRefSeen.has(dedupe)) return;
    envRefSeen.add(dedupe);
    envRefs.push({
      key,
      file,
      line,
      hasFallback: Boolean(extra.hasFallback),
      isClientComponent: Boolean(extra.isClientComponent),
      sourceObj: extra.sourceObj || 'process.env',
    });
  };

  const hasEnvFallback = (exprNode) => {
    const p = exprNode?.parent;
    if (!p) return false;
    if (ts.isBinaryExpression(p) && p.left === exprNode && (
      p.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    )) {
      return true;
    }
    if (ts.isConditionalExpression(p) && p.condition === exprNode) return true;
    if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return true;
    if (ts.isIfStatement(p) && p.expression === exprNode) return true;
    return false;
  };

  const serverActionsByName = new Map();
  const pendingActionInvocations = [];
  const fileIsClientMap = new Map();
  const mobileDetection = detectMobileProject(resolvedRoot);
  const isRnProject = Boolean(
    mobileDetection.detected &&
    (mobileDetection.stacks || []).some((s) => s.id === 'expo' || s.id === 'react-native'),
  );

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
      seenRouteKeys.add(`${route}\0${f.relative}`);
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
        if (!seenResourceIds.has(rid)) {
          seenResourceIds.add(rid);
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
    const fwMeta = extractFrameworkMetadataForFile(sf, f.relative, {
      hashFn: hash,
      lineOf: (s, n) => s.getLineAndCharacterOfPosition(n.getStart(s)).line + 1,
      mobile: mobileDetection,
    });
    fileIsClientMap.set(f.relative, fwMeta.isUseClientModule);

    for (const sc of fwMeta.screens || []) {
      const scid = 'screen:' + hash(`rn:${sc.path}:${sc.name}:${sc.line}`);
      addNode({
        id: scid,
        kind: 'screen',
        label: sc.name,
        component: sc.component || null,
        path: sc.path,
        line: sc.line,
        platform: mobileDetection.primary || 'react-native',
        basis: 'static',
        status: 'not-visited',
      });
      edge(id, scid, 'declares', { file: sc.path, line: sc.line });
    }

    for (const act of fwMeta.serverActions) {
      addNode({
        id: act.id,
        kind: 'server-action',
        label: act.name,
        path: act.path,
        line: act.line,
        endLine: act.endLine,
        inline: act.inline,
        basis: 'static',
        status: 'not-observed',
      });
      edge(id, act.id, 'declares', { file: act.path, line: act.line });
      if (!serverActionsByName.has(act.name)) serverActionsByName.set(act.name, []);
      serverActionsByName.get(act.name).push(act);
    }
    for (const inv of fwMeta.actionInvocations) {
      pendingActionInvocations.push({ ...inv, fileId: id });
    }
    for (const xr of fwMeta.extraRoutes) {
      const routeKey = `${xr.route}\0${xr.path}`;
      if (!seenRouteKeys.has(routeKey)) {
        seenRouteKeys.add(routeKey);
        const xrid = 'route:' + hash(`${xr.framework}:${xr.path}:${xr.route}:${xr.line}`);
        addNode({
          id: xrid,
          kind: 'route',
          label: xr.route,
          path: xr.path,
          line: xr.line,
          framework: xr.framework,
          basis: 'static',
          status: xr.route.includes(':') || xr.route.includes('[') ? 'needs-parameter' : 'not-visited',
        });
        edge(xrid, id, 'implemented-by', { file: f.relative, line: xr.line });
      }
    }
    for (const xa of fwMeta.extraApiRoutes) {
      const xaid = 'api:' + hash(`fw:${xa.path}:${xa.method}:${xa.route}:${xa.line}`);
      const apiNode = addNode({
        id: xaid,
        kind: 'api',
        label: xa.route,
        path: xa.path,
        line: xa.line,
        methods: [xa.method],
        handlerName: xa.handlerName || null,
        basis: 'static',
        status: 'not-observed',
      });
      apiRoutes.push(apiNode);
      edge(xaid, id, 'implemented-by', { file: f.relative, line: xa.line });
    }

    const flowMeta = extractFlowForFile(sf, f.relative, {
      checker,
      lineOf: (s, n) => s.getLineAndCharacterOfPosition(n.getStart(s)).line + 1,
    });
    const resolvedImports = [];
    const seenImp = new Set();
    for (const mod of imports) {
      let hit = null;
      if (mod.startsWith('.')) {
        hit = resolveCandidateFile(path.resolve(path.dirname(f.full), mod), fileMap);
      } else {
        hit = resolveAliasImport(mod, aliasConfig, fileMap);
      }
      if (hit) {
        const relImp = normalize(path.relative(resolvedRoot, hit));
        if (relImp && !seenImp.has(relImp)) {
          seenImp.add(relImp);
          resolvedImports.push(relImp);
        }
      }
    }

    fileMeta[f.relative] = {
      lineCount: sf.getLineAndCharacterOfPosition(sf.getEnd()).line + 1,
      route,
      apiRoute,
      isClient: fwMeta.isUseClientModule,
      isServerActions: fwMeta.isUseServerModule,
      imports,
      resolvedImports,
      exports: exportsList,
      navRefs: flowMeta.navRefs,
      guardRefs: flowMeta.guardRefs,
      isLayout: flowMeta.isLayout,
      layoutScope: flowMeta.layoutScope,
      isMiddleware: flowMeta.isMiddleware,
      middlewareMatchers: flowMeta.middlewareMatchers,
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
    const mockImportedIdents = new Set();
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.moduleSpecifier?.text || !st.importClause) continue;
      if (!/(^|\/)(__mocks__|mocks?|fixtures?|seeds?)(\/|\.)/i.test(st.moduleSpecifier.text)) continue;
      if (st.importClause.name) mockImportedIdents.add(st.importClause.name.text);
      const nb = st.importClause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) mockImportedIdents.add(el.name.text);
      }
    }

    function visitPass2(n, owner = null, inTx = false) {
      const current = functions.get(n) || owner;
      let nextInTx = inTx;

      if (ts.isTryStatement(n)) {
        const fbSym = detectCatchFallbackCandidate(n, sf, mockImportedIdents, hasDbImport);
        if (fbSym) {
          findings.push({
            kind: 'fallback-catch-candidate',
            file: relFile,
            line: loc(sf, n.catchClause).line,
            symbol: fbSym,
            reason: `try 내부 네트워크/DB 호출 실패 시 catch 블록에서 ${fbSym} 반환·상태 설정 (오류 미전파)`,
            certainty: 'static-ast',
          });
        }
      }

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
          addEnvRef(n.name.text, relFile, loc(sf, n).line, {
            hasFallback: hasEnvFallback(n),
            isClientComponent: Boolean(fileIsClientMap.get(relFile)),
            sourceObj: objText,
          });
        }
      } else if (ts.isElementAccessExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const objText = n.expression.getText(sf);
        if ((objText === 'process.env' || objText === 'import.meta.env') && n.argumentExpression && ts.isStringLiteral(n.argumentExpression)) {
          addEnvRef(n.argumentExpression.text, relFile, loc(sf, n).line, {
            hasFallback: hasEnvFallback(n),
            isClientComponent: Boolean(fileIsClientMap.get(relFile)),
            sourceObj: objText,
          });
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
        if (UI_TAGS.has(tag) || (isRnProject && RN_UI_TAGS.has(tag))) {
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
          const role = INTERACTIVE_TAGS.has(tag) || (isRnProject && RN_INTERACTIVE_TAGS.has(tag))
            ? 'interactive'
            : CONTAINER_TAGS.has(tag) || (isRnProject && RN_CONTAINER_TAGS.has(tag))
              ? 'container'
              : TEXT_TAGS.has(tag) || (isRnProject && RN_TEXT_TAGS.has(tag))
                ? 'text'
                : 'element';
          const uiEntry = {
            tag,
            role,
            text: extractJsxText(n, sf),
            id: attrs.id || null,
            name: attrs.name || null,
            href: attrs.href || null,
            ariaLabel: attrs['aria-label'] || (isRnProject ? attrs.accessibilityLabel || null : null),
            dataUiFeature: attrs['data-ui-feature'] || null,
            placeholder: attrs.placeholder || null,
            className: attrs.className ? attrs.className.slice(0, 80) : null,
            line: startLine,
            endLine,
            handlers,
          };
          if (isRnProject && attrs.testID) uiEntry.testId = attrs.testID;
          if (isRnProject && RN_UI_TAGS.has(tag)) uiEntry.platform = mobileDetection.primary || 'react-native';
          fileUiList.push(uiEntry);
        }
      }

      ts.forEachChild(n, (c) => visitPass2(c, current, nextInTx));
    }

    visitPass2(sf);
    if (fileMap.get(path.resolve(sf.fileName))?.oversized && fileUiList.length > OVERSIZED_UI_CAP) fileUiList.length = OVERSIZED_UI_CAP;
    if (fileUiList.length) uiElements[relFile] = fileUiList;
  }

  // Link <form action={fn}> / formAction / useActionState invocations to Server Action nodes
  for (const inv of pendingActionInvocations) {
    const candidates = serverActionsByName.get(inv.actionName) || [];
    const target = candidates.find((c) => c.path === inv.file) || candidates[0];
    if (target) {
      edge(inv.fileId, target.id, 'invokes-action', { file: inv.file, line: inv.line, attr: inv.attr });
    }
  }

  const unusedItems = findUnusedCode({ sources, checker, resolvedRoot, fileMap, aliasConfig, truncated });
  const unusedAt = new Set(unusedItems.map((u) => `${u.file}:${u.line}`));
  for (const n of nodes) if (n.kind === 'function' && unusedAt.has(`${n.path}:${n.line}`)) n.unused = true;

  const baseGraph = {
    schemaVersion: 1,
    mobile: mobileDetection,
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
    edges: dedupeEdges(edges),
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

  if (mobileDetection.detected) {
    const mobilePart = await scanMobileSources(resolvedRoot, { detection: mobileDetection, hash });
    return mergeMobileIntoGraph(baseGraph, mobilePart, mobileDetection);
  }
  return baseGraph;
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
  const isMobileFile =
    MOBILE_SOURCE_RE.test(cleanRel) ||
    cleanRel.endsWith('/AndroidManifest.xml') ||
    cleanRel === 'AndroidManifest.xml' ||
    (MOBILE_XML_RE.test(cleanRel) && /(?:^|\/)res\/layout[^/]*\/[^/]+\.xml$/i.test(cleanRel));
  if (isMobileFile) {
    const detection = detectMobileProject(resolvedRoot);
    const mobilePart = await scanMobileSources(resolvedRoot, { detection, hash });
    return {
      ...mergeMobileIntoGraph(prevGraph, mobilePart, detection),
      generatedAt: new Date().toISOString(),
    };
  }
  if (!lst) {
    const baseNodes = (prevGraph.nodes || []).filter((n) => n.path !== cleanRel);
    const baseKeepIds = new Set(baseNodes.map((n) => n.id));
    let nextEdges = (prevGraph.edges || []).filter(
      (e) => baseKeepIds.has(e.source) && baseKeepIds.has(e.target) && e.evidence?.file !== cleanRel,
    );
    const usedResourceIds = new Set(
      nextEdges.filter((e) => e.kind === 'imports-sdk' || e.kind === 'uses-resource').map((e) => e.target),
    );
    const nextNodes = baseNodes.filter((n) => n.kind !== 'resource' || usedResourceIds.has(n.id));
    const keepIds = new Set(nextNodes.map((n) => n.id));
    nextEdges = nextEdges.filter((e) => keepIds.has(e.source) && keepIds.has(e.target));

    const nextUi = { ...(prevGraph.uiElements || {}) };
    delete nextUi[cleanRel];
    const nextMeta = { ...(prevGraph.fileMeta || {}) };
    delete nextMeta[cleanRel];
    const nextEnv = (prevGraph.envRefs || []).filter((r) => r.file !== cleanRel);
    const nextFindings = (prevGraph.findings || []).filter((f) => f.file !== cleanRel);
    const prevUnused = prevGraph.unused || { items: [], total: 0, limitations: [] };
    const nextUnusedItems = (prevUnused.items || []).filter((u) => u.file !== cleanRel);
    return {
      ...prevGraph,
      generatedAt: new Date().toISOString(),
      nodes: nextNodes,
      edges: nextEdges,
      findings: nextFindings,
      uiElements: nextUi,
      fileMeta: nextMeta,
      envRefs: nextEnv,
      unused: { ...prevUnused, items: nextUnusedItems, total: nextUnusedItems.length, stale: true },
    };
  }
  const sizeCap = isRouteEntryFile(cleanRel) ? Math.max(maxBytes, MAX_ENTRY_FILE_BYTES) : maxBytes;
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size > sizeCap || !TYPES.test(cleanRel)) {
    return prevGraph;
  }
  const real = await fs.realpath(full);
  const relCheck = path.relative(resolvedRoot, real);
  if (relCheck.startsWith('..' + path.sep) || path.isAbsolute(relCheck)) return prevGraph;

  const text = await fs.readFile(real, 'utf8');
  const sf = ts.createSourceFile(real, text, ts.ScriptTarget.ESNext, true);
  const locLine = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const locObj = (n) => ({ file: cleanRel, line: locLine(n) });
  const makeEdge = (source, target, kind, evidence) => ({
    id: hash(source + '|' + target + '|' + kind + '|' + JSON.stringify(evidence)),
    source,
    target,
    kind,
    basis: 'static',
    evidence,
  });

  const projectNode = (prevGraph.nodes || []).find((n) => n.kind === 'project');
  const projectId = projectNode?.id || 'project:' + hash(resolvedRoot);
  const route = routePattern(cleanRel);
  const apiRoute = apiRoutePattern(cleanRel);
  const fileNodeId = 'file:' + hash(cleanRel);

  const newFileNodes = [
    { id: fileNodeId, kind: 'file', label: path.basename(cleanRel), path: cleanRel, basis: 'static' },
  ];
  const newFileEdges = [makeEdge(projectId, fileNodeId, 'contains', { file: cleanRel })];
  const newFileFindings = [];

  if (route !== null) {
    const rid = 'route:' + hash(cleanRel);
    newFileNodes.push({
      id: rid,
      kind: 'route',
      label: route,
      path: cleanRel,
      basis: 'static',
      status: route.includes('[') ? 'needs-parameter' : 'not-visited',
    });
    newFileEdges.push(makeEdge(rid, fileNodeId, 'implemented-by', { file: cleanRel }));
  }

  let newApiNode = null;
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
    const aid = 'api:' + hash(cleanRel);
    newApiNode = {
      id: aid,
      kind: 'api',
      label: apiRoute,
      path: cleanRel,
      methods,
      basis: 'static',
      status: 'not-observed',
    };
    newFileNodes.push(newApiNode);
    newFileEdges.push(makeEdge(aid, fileNodeId, 'implemented-by', { file: cleanRel }));
  }

  if (/(^|\/)(__mocks__|mocks?|fixtures?|seeds?)(\/|\.)/i.test(cleanRel)) {
    newFileFindings.push({
      kind: 'sample-candidate',
      file: cleanRel,
      reason: 'Mock/fixture/seed path naming; not proof of runtime use.',
      certainty: 'heuristic',
    });
  }

  const exportsList = [];
  const imports = [];
  const fileResourceIds = [];
  const newResourceNodes = [];
  const existingResourceIds = new Set((prevGraph.nodes || []).filter((n) => n.kind === 'resource').map((n) => n.id));
  const importedNames = new Map(); // localIdent -> { spec, exportedName }
  let hasDbImport = false;

  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && st.moduleSpecifier?.text) {
      const mod = st.moduleSpecifier.text;
      imports.push(mod);
      if (st.importClause) {
        if (st.importClause.name) importedNames.set(st.importClause.name.text, { spec: mod, exportedName: 'default' });
        const named = st.importClause.namedBindings;
        if (named && ts.isNamedImports(named)) {
          for (const el of named.elements) {
            importedNames.set(el.name.text, { spec: mod, exportedName: (el.propertyName || el.name).text });
          }
        }
      }
      if (!mod.startsWith('.')) {
        const provider = detectSdkProvider(mod);
        if (provider) {
          hasDbImport = true;
          const rid = 'resource:' + hash(provider);
          if (!existingResourceIds.has(rid) && !newResourceNodes.some((n) => n.id === rid)) {
            newResourceNodes.push({
              id: rid,
              kind: 'resource',
              label: provider,
              basis: 'static',
              status: 'dependency-only',
              environment: 'unknown',
              provenance: 'unknown',
            });
          }
          fileResourceIds.push(rid);
          newFileEdges.push(makeEdge(fileNodeId, rid, 'imports-sdk', locObj(st)));
        } else if (/drizzle|prisma|typeorm|kysely|knex/i.test(mod)) {
          hasDbImport = true;
        }
        if (/(^|\/)(msw|faker)(\/|$)|@faker-js/.test(mod)) {
          newFileFindings.push({
            kind: 'mock-library-import',
            file: cleanRel,
            line: locLine(st),
            reason: mod,
            certainty: 'static-import',
          });
        }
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

  const uniqueResourceIds = [...new Set(fileResourceIds)];
  const fnKinds = (n) =>
    ts.isFunctionDeclaration(n) ||
    ts.isFunctionExpression(n) ||
    ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n);

  const fnNodeToId = new Map();
  const localFnIds = new Map();
  const stateEntries = [];

  function pass1(n, ownerFnId = null) {
    let currentFnId = ownerFnId;
    if (fnKinds(n) && n.body) {
      const location = locObj(n);
      const name =
        n.name?.getText(sf) ||
        (ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)
          ? n.parent.name.text
          : ts.isJsxExpression(n.parent)
            ? 'inline handler'
            : 'anonymous');
      const fid = 'function:' + hash(cleanRel + ':' + n.getStart(sf));
      fnNodeToId.set(n, fid);
      if (name !== 'inline handler' && name !== 'anonymous') localFnIds.set(name, fid);
      newFileNodes.push({
        id: fid,
        kind: 'function',
        label: name,
        path: cleanRel,
        line: location.line,
        endLine: sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1,
        basis: 'static',
        status: 'not-observed',
      });
      newFileEdges.push(makeEdge(fileNodeId, fid, 'declares', location));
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
          const location = locObj(n);
          const sid = 'state:' + hash(cleanRel + ':' + n.getStart(sf));
          const stateLabel = setterEl ? `${stateEl} / ${setterEl}` : stateEl;
          newFileNodes.push({
            id: sid,
            kind: 'state',
            label: stateLabel,
            stateVar: stateEl,
            setter: setterEl,
            path: cleanRel,
            line: location.line,
            basis: 'static',
            status: 'not-observed',
          });
          newFileEdges.push(makeEdge(fileNodeId, sid, 'declares-state', location));
          if (currentFnId) newFileEdges.push(makeEdge(currentFnId, sid, 'owns-state', location));
          stateEntries.push({ sid, stateName: stateEl, setterName: setterEl });
        }
      }
    }

    ts.forEachChild(n, (c) => pass1(c, currentFnId));
  }
  pass1(sf);

  const apiRoutes = (prevGraph.nodes || [])
    .filter((n) => n.kind === 'api' && n.path !== cleanRel)
    .concat(newApiNode ? [newApiNode] : []);
  const otherFnByFileAndLabel = new Map();
  for (const n of prevGraph.nodes || []) {
    if (n.kind === 'function' && n.path && n.path !== cleanRel) {
      otherFnByFileAndLabel.set(`${n.path}|${n.label}`, n.id);
    }
  }
  const knownFiles = new Set(Object.keys(prevGraph.fileMeta || {}).map((rel) => path.resolve(resolvedRoot, rel)));
  const fileMapStub = new Map([...knownFiles].map((f) => [f, true]));
  const aliasConfig = await readPathAliasConfig(resolvedRoot);

  function resolveCallTarget(expr) {
    if (!expr) return null;
    if (fnNodeToId.has(expr)) return fnNodeToId.get(expr);
    if (ts.isIdentifier(expr)) {
      if (localFnIds.has(expr.text)) return localFnIds.get(expr.text);
      const imp = importedNames.get(expr.text);
      if (imp) {
        const hit = imp.spec.startsWith('.')
          ? resolveCandidateFile(path.resolve(path.dirname(real), imp.spec), fileMapStub)
          : resolveAliasImport(imp.spec, aliasConfig, fileMapStub);
        if (hit) {
          const hitRel = normalize(path.relative(resolvedRoot, hit));
          return otherFnByFileAndLabel.get(`${hitRel}|${imp.exportedName}`) || null;
        }
      }
    }
    return null;
  }

  const fileUiList = [];
  const nextFileEnvRefs = [];
  const seenEnv = new Set();

  function pass2(n, owner = null, inTx = false) {
    const current = fnNodeToId.get(n) || owner;
    let nextInTx = inTx;

    if (ts.isCallExpression(n)) {
      const callerId = current || fileNodeId;
      const target = resolveCallTarget(n.expression);
      if (target) newFileEdges.push(makeEdge(callerId, target, 'calls', locObj(n)));

      const isFetch =
        (ts.isIdentifier(n.expression) && n.expression.text === 'fetch') ||
        (ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === 'fetch' &&
          /^(window|globalThis|self)$/.test(n.expression.expression.getText(sf)));
      if (isFetch && n.arguments[0]) {
        const urlPattern = extractStaticUrlPattern(n.arguments[0]);
        const matchedApi = matchApiRoute(urlPattern, apiRoutes);
        if (matchedApi) {
          newFileEdges.push(makeEdge(callerId, matchedApi.id, 'fetches-api', { ...locObj(n), url: urlPattern }));
        }
      }

      if (ts.isIdentifier(n.expression) && stateEntries.length) {
        const stMatch = stateEntries.find((s) => s.setterName && s.setterName === n.expression.text);
        if (stMatch) {
          newFileEdges.push(makeEdge(callerId, stMatch.sid, 'updates-state', locObj(n)));
        }
      }

      const dbOp = classifyDbOp(n, sf, hasDbImport);
      if (dbOp) {
        const location = locObj(n);
        const did = 'db-op:' + hash(cleanRel + ':' + n.getStart(sf));
        newFileNodes.push({
          id: did,
          kind: 'db-op',
          label: dbOp.label,
          opKind: dbOp.opKind,
          tableHint: dbOp.tableHint,
          path: cleanRel,
          line: location.line,
          inTransaction: inTx || dbOp.opKind === 'transaction',
          hasLock: dbOp.hasLock,
          basis: 'static',
          status: 'not-observed',
        });
        newFileEdges.push(makeEdge(callerId, did, 'queries-db', location));
        for (const rid of uniqueResourceIds) newFileEdges.push(makeEdge(did, rid, 'uses-resource', location));
        if (dbOp.opKind === 'transaction') nextInTx = true;
      }
    } else if (ts.isTaggedTemplateExpression(n)) {
      const dbOp = classifyDbOp(n, sf, hasDbImport);
      if (dbOp) {
        const location = locObj(n);
        const did = 'db-op:' + hash(cleanRel + ':' + n.getStart(sf));
        newFileNodes.push({
          id: did,
          kind: 'db-op',
          label: dbOp.label,
          opKind: dbOp.opKind,
          tableHint: dbOp.tableHint,
          path: cleanRel,
          line: location.line,
          inTransaction: inTx,
          hasLock: dbOp.hasLock,
          basis: 'static',
          status: 'not-observed',
        });
        newFileEdges.push(makeEdge(current || fileNodeId, did, 'queries-db', location));
        for (const rid of uniqueResourceIds) newFileEdges.push(makeEdge(did, rid, 'uses-resource', location));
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

    if (ts.isJsxAttribute(n) && /^on[A-Z]/.test(n.name.text) && n.initializer && ts.isJsxExpression(n.initializer) && n.initializer.expression) {
      const target = resolveCallTarget(n.initializer.expression);
      if (target) newFileEdges.push(makeEdge(fileNodeId, target, 'handler:' + n.name.text, locObj(n)));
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
            const targetNodeId = resolveCallTarget(attr.initializer.expression);
            const targetName = attr.initializer.expression.getText(sf).slice(0, 60);
            handlers.push({ event: attrName, targetName, targetNodeId: targetNodeId || null, line: locLine(attr) });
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
    ts.forEachChild(n, (c) => pass2(c, current, nextInTx));
  }
  pass2(sf);

  const replaceableKinds = new Set(['file', 'route', 'api', 'function', 'state', 'db-op']);
  const oldFileNodes = (prevGraph.nodes || []).filter((n) => n.path === cleanRel && replaceableKinds.has(n.kind));
  const oldFileNodeIds = new Set(oldFileNodes.map((n) => n.id));

  // Map old node IDs to new node IDs by (kind, label) so incoming edges from other files survive line shifts.
  const newIdByKindLabel = new Map();
  for (const n of newFileNodes) {
    if (n.label && n.label !== 'inline handler' && n.label !== 'anonymous') {
      newIdByKindLabel.set(`${n.kind}|${n.label}`, n.id);
    }
  }
  const idRemap = new Map();
  for (const oldN of oldFileNodes) {
    const mapped = newIdByKindLabel.get(`${oldN.kind}|${oldN.label}`);
    if (mapped && mapped !== oldN.id) idRemap.set(oldN.id, mapped);
  }

  const keptNodes = (prevGraph.nodes || []).filter((n) => !(n.path === cleanRel && replaceableKinds.has(n.kind)));
  const mergedNodes = keptNodes.concat(newFileNodes, newResourceNodes);
  const validNodeIds = new Set(mergedNodes.map((n) => n.id));

  const preservedEdges = [];
  for (const e of prevGraph.edges || []) {
    if (oldFileNodeIds.has(e.source) || e.evidence?.file === cleanRel) continue;
    const nextTarget = idRemap.get(e.target) || e.target;
    if (!validNodeIds.has(e.source) || !validNodeIds.has(nextTarget)) continue;
    preservedEdges.push(
      nextTarget === e.target
        ? e
        : { ...e, target: nextTarget, id: hash(e.source + '|' + nextTarget + '|' + e.kind + '|' + JSON.stringify(e.evidence)) },
    );
  }

  const combinedEdges = [...new Map(preservedEdges.concat(newFileEdges).map((e) => [e.id, e])).values()];
  const usedResourceIds = new Set(
    combinedEdges.filter((e) => e.kind === 'imports-sdk' || e.kind === 'uses-resource').map((e) => e.target),
  );
  const nextNodes = mergedNodes.filter((n) => n.kind !== 'resource' || usedResourceIds.has(n.id));
  const finalNodeIds = new Set(nextNodes.map((n) => n.id));
  const nextEdges = combinedEdges.filter((e) => finalNodeIds.has(e.source) && finalNodeIds.has(e.target));

  const nextUiElements = { ...(prevGraph.uiElements || {}) };
  if (fileUiList.length) nextUiElements[cleanRel] = fileUiList;
  else delete nextUiElements[cleanRel];

  const singleFlowMeta = extractFlowForFile(sf, cleanRel, {
    lineOf: (s, n) => s.getLineAndCharacterOfPosition(n.getStart(s)).line + 1,
  });
  const knownMetaPaths = new Set(Object.keys(prevGraph.fileMeta || {}));
  knownMetaPaths.add(cleanRel);
  const singleResolvedImports = [];
  for (const mod of imports) {
    if (!mod.startsWith('.')) continue;
    const baseRel = normalize(path.posix.normalize(path.posix.join(path.posix.dirname(cleanRel), mod)));
    for (const ext of EXTENSION_CANDIDATES) {
      const cand = baseRel + ext;
      if (knownMetaPaths.has(cand)) {
        if (!singleResolvedImports.includes(cand)) singleResolvedImports.push(cand);
        break;
      }
    }
  }

  const nextFileMeta = {
    ...(prevGraph.fileMeta || {}),
    [cleanRel]: {
      lineCount: sf.getLineAndCharacterOfPosition(sf.getEnd()).line + 1,
      route,
      apiRoute,
      imports,
      resolvedImports: singleResolvedImports,
      exports: exportsList,
      navRefs: singleFlowMeta.navRefs,
      guardRefs: singleFlowMeta.guardRefs,
      isLayout: singleFlowMeta.isLayout,
      layoutScope: singleFlowMeta.layoutScope,
      isMiddleware: singleFlowMeta.isMiddleware,
      middlewareMatchers: singleFlowMeta.middlewareMatchers,
    },
  };

  const nextEnvRefs = (prevGraph.envRefs || []).filter((r) => r.file !== cleanRel).concat(nextFileEnvRefs);
  const nextFindings = (prevGraph.findings || []).filter((f) => f.file !== cleanRel).concat(newFileFindings);
  const prevUnused = prevGraph.unused || { items: [], total: 0, limitations: [] };

  return {
    ...prevGraph,
    generatedAt: new Date().toISOString(),
    nodes: nextNodes,
    edges: nextEdges,
    findings: nextFindings,
    uiElements: nextUiElements,
    fileMeta: nextFileMeta,
    envRefs: nextEnvRefs,
    unused: { ...prevUnused, stale: true },
  };
}
