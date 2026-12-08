import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';
import openViewSourceLoader, { instrumentSource, INSTRUMENT_MAX_BYTES } from '../lib/source-loader.mjs';
import { openViewVitePlugin } from '../lib/vite-plugin.mjs';

const root = path.resolve('/proj');
const at = (rel) => path.join(root, rel);
const lines = (s) => s.split('\n').length;

const JS_SRC = `function tick(n) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < 2; j++) {
      total += j;
    }
    if (i % 2 === 0) {
      total += 1;
    } else {
      total -= 1;
    }
  }
  switch (n) {
    case 3:
      total += 100;
      break;
    default:
      total += 0;
  }
  return total;
}
const helper = () => {
  return tick(3);
};
result.value = helper();
`;

function runWithRt(code, rt) {
  const prev = globalThis.__OPEN_VIEW_RT__;
  if (rt === undefined) delete globalThis.__OPEN_VIEW_RT__;
  else globalThis.__OPEN_VIEW_RT__ = rt;
  try {
    const result = {};
    new Function('result', code)(result);
    return result.value;
  } finally {
    if (prev === undefined) delete globalThis.__OPEN_VIEW_RT__;
    else globalThis.__OPEN_VIEW_RT__ = prev;
  }
}

test('instrumentSource preserves line count and registers [line,endLine,name,kind] meta', () => {
  const out = instrumentSource(JS_SRC, at('src/game.js'), { rootDir: root });
  assert.notEqual(out, JS_SRC);
  assert.equal(lines(out), lines(JS_SRC));
  assert.ok(out.startsWith('var __ovH=(globalThis.__OPEN_VIEW_RT__||{reg:()=>({c:[]})}).reg("src/game.js",'));
  // every original line keeps its content (only same-line insertions)
  const a = JS_SRC.split('\n');
  const b = out.split('\n');
  for (let i = 0; i < a.length; i++) assert.ok(b[i].replace(/__ovH\.c\[\d+\]\+\+;/g, '').includes(a[i].trim()), `line ${i + 1}`);

  let recorded = null;
  const value = runWithRt(out, {
    reg(file, defs) {
      recorded = { file, defs, c: new Uint32Array(defs.length) };
      return { c: recorded.c };
    },
  });
  assert.equal(value, runWithRt(JS_SRC, undefined));
  assert.equal(recorded.file, 'src/game.js');
  const byName = (name) => recorded.defs.findIndex((d) => d[2] === name);
  const hits = (name) => recorded.c[byName(name)];
  assert.deepEqual(recorded.defs[byName('tick')], [1, 21, 'tick', 'function']);
  assert.equal(hits('tick'), 1);
  assert.equal(hits('helper'), 1);
  assert.equal(hits('tick#loop'), 3); // outer loop body only
  assert.equal(recorded.defs.filter((d) => d[3] === 'loop').length, 1, 'nested loop must be skipped');
  assert.equal(hits('tick#if'), 2);
  assert.equal(hits('tick#else'), 1);
  assert.equal(hits('tick#case'), 1);
  assert.equal(hits('tick#default'), 0);
});

test('instrumented code runs without the probe (no ReferenceError/TypeError)', () => {
  const out = instrumentSource(JS_SRC, at('src/game.js'), { rootDir: root });
  assert.equal(runWithRt(out, undefined), runWithRt(JS_SRC, undefined));
});

test('directives, shebang, TS and TSX keep line counts and parse cleanly', () => {
  const cases = [
    ['app/page.tsx', `'use client';\nimport React from 'react';\n\nexport default function Page({ items }: { items: string[] }) {\n  if (!items.length) {\n    return <p>Empty</p>;\n  }\n  return (\n    <ul>\n      {items.map((it) => {\n        return <li key={it}>{it}</li>;\n      })}\n    </ul>\n  );\n}\n`],
    ['app/actions.ts', `"use server"\nexport async function save(x: number): Promise<number> {\n  'use server';\n  while (x > 10) {\n    x -= 1;\n  }\n  return x;\n}\nclass Store {\n  add(n: number) {\n    return n + 1;\n  }\n}\n`],
    ['bin/cli.mjs', `#!/usr/bin/env node\nfunction main() {\n  return 1;\n}\nmain();\n`],
  ];
  for (const [rel, src] of cases) {
    const out = instrumentSource(src, at(rel), { rootDir: root });
    assert.notEqual(out, src, rel);
    assert.equal(lines(out), lines(src), rel);
    const kind = rel.endsWith('.tsx') ? ts.ScriptKind.TSX : rel.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
    const sf = ts.createSourceFile(rel, out, ts.ScriptTarget.ESNext, true, kind);
    assert.equal(sf.parseDiagnostics.length, 0, `${rel}: ${out}`);
  }
  const client = instrumentSource(cases[0][1], at(cases[0][0]), { rootDir: root });
  assert.ok(client.startsWith(`'use client';var __ovH=`), 'header goes after the directive on line 1');
  const server = instrumentSource(cases[1][1], at(cases[1][0]), { rootDir: root });
  assert.ok(server.startsWith(`"use server";var __ovH=`));
  assert.ok(server.includes(`'use server';__ovH.c[`), 'function directive stays first in the body');
  const cli = instrumentSource(cases[2][1], at(cases[2][0]), { rootDir: root }).split('\n');
  assert.equal(cli[0], '#!/usr/bin/env node');
  assert.ok(cli[1].startsWith('var __ovH='));
});

test('skips node_modules, .vue/.svelte/.d.ts, >512KB files, and include filters', () => {
  const src = 'function a() {\n  return 1;\n}\n';
  assert.equal(instrumentSource(src, at('node_modules/x/index.js'), { rootDir: root }), src);
  assert.equal(instrumentSource(src, at('src/App.vue'), { rootDir: root }), src);
  assert.equal(instrumentSource(src, at('src/App.svelte'), { rootDir: root }), src);
  assert.equal(instrumentSource(src, at('src/types.d.ts'), { rootDir: root }), src);
  assert.equal(instrumentSource(src, at('src/data.json'), { rootDir: root }), src);
  const big = src + '//' + 'x'.repeat(INSTRUMENT_MAX_BYTES) + '\n';
  assert.equal(instrumentSource(big, at('src/big.js'), { rootDir: root }), big);
  assert.equal(instrumentSource(src, at('src/a.js'), { rootDir: root, include: [/game\//] }), src);
  assert.notEqual(instrumentSource(src, at('src/game/a.js'), { rootDir: root, include: [/game\//] }), src);
  assert.notEqual(instrumentSource(src, at('src/game/a.js'), { rootDir: root, include: ['src/game'] }), src);
  const broken = 'function a( {\n';
  assert.equal(instrumentSource(broken, at('src/broken.js'), { rootDir: root }), broken);
});

test('vite plugin and webpack loader default to instrument:false and opt in via option', () => {
  const src = 'export function a() {\n  return 1;\n}\n';
  const off = openViewVitePlugin({ rootDir: root });
  assert.equal(off.apply, 'serve');
  assert.equal(off.transform(src, at('src/a.ts')), null);
  const on = openViewVitePlugin({ rootDir: root, instrument: true });
  const res = on.transform(src, at('src/a.ts') + '?v=1');
  assert.ok(res.code.includes('__ovH.c[0]++;'));
  assert.equal(lines(res.code), lines(src));
  assert.equal(on.transform(src, at('node_modules/a/index.js')), null);
  const scoped = openViewVitePlugin({ rootDir: root, instrument: { include: ['src/game'] } });
  assert.equal(scoped.transform(src, at('src/a.ts')), null);

  const ctx = (instrument) => ({ getOptions: () => ({ rootDir: root, instrument }), resourcePath: at('src/a.ts'), rootContext: root });
  assert.equal(openViewSourceLoader.call(ctx(undefined), src), src);
  assert.ok(openViewSourceLoader.call(ctx(true), src).includes('__ovH.c[0]++;'));
});
