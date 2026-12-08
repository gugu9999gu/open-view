import path from 'node:path';
import ts from 'typescript';

export function injectJsxSourceAttributes(sourceCode, resourcePath, rootDir = process.cwd()) {
  if (!/\.(tsx|jsx)$/i.test(String(resourcePath || ''))) return sourceCode;
  const rel = path.relative(rootDir, resourcePath).split(path.sep).join('/');
  const safeRel = rel && !rel.startsWith('..') ? rel : path.basename(resourcePath);
  const sf = ts.createSourceFile(resourcePath, sourceCode, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
  const edits = [];

  function hasOvSrcAttr(attrs) {
    return attrs.properties.some((p) => ts.isJsxAttribute(p) && p.name.text === 'data-ov-src');
  }

  function visit(n) {
    if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && !hasOvSrcAttr(n.attributes)) {
      const tagName = n.tagName.getText(sf);
      if (tagName !== 'Fragment' && !tagName.endsWith('.Fragment')) {
        const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        const insertPos = n.tagName.getEnd();
        const attrVal = `${safeRel}:${line}`.replace(/"/g, '&quot;');
        edits.push({ pos: insertPos, text: ` data-ov-src="${attrVal}"` });
      }
    }
    ts.forEachChild(n, visit);
  }

  visit(sf);
  if (!edits.length) return sourceCode;
  edits.sort((a, b) => b.pos - a.pos);
  let out = sourceCode;
  for (const ed of edits) {
    out = out.slice(0, ed.pos) + ed.text + out.slice(ed.pos);
  }
  return out;
}

// Webpack / Next.js loader default export
export default function openViewSourceLoader(source) {
  if (process.env.NODE_ENV === 'production') return source;
  const opts = typeof this.getOptions === 'function' ? this.getOptions() : {};
  const rootDir = opts?.rootDir || this.rootContext || process.cwd();
  const tagged = injectJsxSourceAttributes(source, this.resourcePath, rootDir);
  const include = instrumentIncludeFrom(opts?.instrument);
  return include ? instrumentSource(tagged, this.resourcePath, { rootDir, include }) : tagged;
}

// ---- Opt-in line-preserving runtime counters (Live Execution) ----
const INSTRUMENT_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx)$/i;
export const INSTRUMENT_MAX_BYTES = 512 * 1024;

function scriptKindFor(p) {
  if (/\.tsx$/i.test(p)) return ts.ScriptKind.TSX;
  if (/\.ts$/i.test(p)) return ts.ScriptKind.TS;
  if (/\.jsx$/i.test(p)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function relFileFor(filePath, rootDir) {
  const rel = path.relative(rootDir, filePath).split(path.sep).join('/');
  return rel && !rel.startsWith('..') ? rel : path.basename(filePath);
}

/** True when a file may be instrumented: JS/TS only, outside node_modules, <= 512KB, matching optional include list. */
export function shouldInstrumentFile(filePath, source, include = null) {
  const p = String(filePath || '').split('?')[0].replace(/\\/g, '/');
  if (!p || p.includes('/node_modules/') || p.startsWith('node_modules/')) return false;
  if (/\.d\.ts$/i.test(p) || !INSTRUMENT_EXT_RE.test(p)) return false;
  if (Buffer.byteLength(String(source ?? ''), 'utf8') > INSTRUMENT_MAX_BYTES) return false;
  if (Array.isArray(include) && include.length) {
    // shortcut: string entries are substring matches, not globs; switch to a glob matcher if users ask for it.
    return include.some((m) => (m instanceof RegExp ? m.test(p) : p.includes(String(m))));
  }
  return true;
}

/** Resolves the loader/plugin `instrument` option (false | true | { include }) to an include list, or null when off. */
export function instrumentIncludeFrom(instrument) {
  if (!instrument) return null;
  if (typeof instrument === 'object' && Array.isArray(instrument.include)) return instrument.include;
  return [];
}

/**
 * Inserts `__ovH.c[i]++;` right after each function body `{` and top-level branch block, plus a one-line
 * registration header, without adding or removing any newline. Meta entries are [line, endLine, name, kind]
 * as read by public/rt-probe.js. Returns the source unchanged when skipped or unparsable.
 */
export function instrumentSource(source, filePath, { rootDir = process.cwd(), include = null } = {}) {
  const src = String(source ?? '');
  const cleanPath = String(filePath || '').split('?')[0];
  if (!shouldInstrumentFile(cleanPath, src, include)) return src;
  const sf = ts.createSourceFile(cleanPath, src, ts.ScriptTarget.ESNext, true, scriptKindFor(cleanPath));
  if (sf.parseDiagnostics?.length) return src;

  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const meta = [];
  const edits = [];
  const addSite = (pos, startNode, endNode, name, kind) => {
    edits.push({ pos, text: `__ovH.c[${meta.length}]++;` });
    meta.push([lineOf(startNode.getStart(sf)), lineOf(endNode.getEnd()), String(name).slice(0, 120), kind]);
  };
  // Insert after a block's `{` but after any directive prologue ('use server' etc.) so directives keep working.
  const blockInsertPos = (block) => {
    let pos = block.getStart(sf) + 1;
    for (const st of block.statements) {
      if (ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression)) pos = st.getEnd();
      else break;
    }
    return pos;
  };
  const fnName = (n) => {
    if (n.name && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name) || ts.isPrivateIdentifier(n.name))) return n.name.text;
    const p = n.parent;
    if (p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.name && ts.isIdentifier(p.name)) {
      return p.name.text;
    }
    return '(anonymous)';
  };

  function visit(n, owner, loopDepth) {
    const isFn = ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n)
      || (ts.isArrowFunction(n) && n.body && ts.isBlock(n.body));
    if (isFn && n.body && ts.isBlock(n.body)) {
      const name = fnName(n);
      addSite(blockInsertPos(n.body), n, n, name, ts.isMethodDeclaration(n) ? 'method' : 'function');
      ts.forEachChild(n, (c) => visit(c, name, 0));
      return;
    }
    if (ts.isIfStatement(n)) {
      if (ts.isBlock(n.thenStatement)) addSite(n.thenStatement.getStart(sf) + 1, n.thenStatement, n.thenStatement, `${owner}#if`, 'branch');
      if (n.elseStatement && ts.isBlock(n.elseStatement)) addSite(n.elseStatement.getStart(sf) + 1, n.elseStatement, n.elseStatement, `${owner}#else`, 'branch');
    } else if (ts.isCaseClause(n) || ts.isDefaultClause(n)) {
      const colon = n.getChildren(sf).find((c) => c.kind === ts.SyntaxKind.ColonToken);
      if (colon && n.statements.length) addSite(colon.getEnd(), n, n, `${owner}#${ts.isCaseClause(n) ? 'case' : 'default'}`, 'branch');
    } else if (ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)) {
      if (loopDepth === 0 && ts.isBlock(n.statement)) addSite(n.statement.getStart(sf) + 1, n.statement, n.statement, `${owner}#loop`, 'loop');
      ts.forEachChild(n, (c) => visit(c, owner, loopDepth + 1));
      return;
    }
    ts.forEachChild(n, (c) => visit(c, owner, loopDepth));
  }
  visit(sf, '(module)', 0);
  if (!meta.length) return src;

  // Header position: after shebang line, after BOM, or after the file-level directive prologue — never a new line.
  let headerPos = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  let prefix = '';
  if (src.startsWith('#!', headerPos)) {
    const nl = src.indexOf('\n');
    if (nl < 0) return src;
    headerPos = nl + 1;
  }
  const directives = [];
  for (const st of sf.statements) {
    if (ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression)) directives.push(st);
    else break;
  }
  if (directives.length) {
    headerPos = directives[directives.length - 1].getEnd();
    if (src[headerPos - 1] !== ';') prefix = ';';
  }
  const relFile = relFileFor(cleanPath, rootDir);
  edits.push({
    pos: headerPos,
    text: `${prefix}var __ovH=(globalThis.__OPEN_VIEW_RT__||{reg:()=>({c:[]})}).reg(${JSON.stringify(relFile)},${JSON.stringify(meta)});`,
    header: true,
  });
  // Apply right-to-left; at equal positions the header goes first so it precedes any counter.
  edits.sort((a, b) => b.pos - a.pos || (a.header ? 1 : 0) - (b.header ? 1 : 0));
  let out = src;
  for (const ed of edits) out = out.slice(0, ed.pos) + ed.text + out.slice(ed.pos);
  return out;
}
