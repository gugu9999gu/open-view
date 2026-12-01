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
  return injectJsxSourceAttributes(source, this.resourcePath, rootDir);
}
