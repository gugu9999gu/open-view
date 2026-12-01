import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { scanProject } from '../lib/scanner.mjs';

const files = {
  'app/page.jsx': `import Panel from '../components/Panel';
import { used } from '../lib/util';
function formatNever(x) { return String(x); }
export default function Home() {
  return <main><Panel label={used()} /></main>;
}`,
  'app/api/items/route.js': `export async function GET() { return Response.json([]); }`,
  'components/Panel.jsx': `export default function Panel({ label }) {
  function save() { return label; }
  function neverWired() { return 1; }
  const handlers = { save };
  return <button onClick={handlers.save}>{label}</button>;
}`,
  'lib/util.js': `function helper() { return 1; }
function internalUnused() { return 2; }
export function used() { return helper(); }
export function neverImported() { return 3; }
export const loadLazy = () => import('./lazy');`,
  'lib/lazy.js': `export function lazyOnly() { return 'only reachable through import()'; }`,
  'lib/orphan.js': `export function orphanFn() { return 0; }`,
  'lib/util.test.js': `function testHelper() {}`,
};

test('unused code: unreferenced functions, exports and files are reported, used ones are not', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-unused-'));
  try {
    for (const [rel, src] of Object.entries(files)) {
      await fs.mkdir(path.join(d, path.dirname(rel)), { recursive: true });
      await fs.writeFile(path.join(d, rel), src);
    }
    const g = await scanProject(d);
    const found = g.unused.items.map((u) => `${u.kind}:${u.name}`).sort();
    assert.deepEqual(found, [
      'file:orphan.js',
      'function:formatNever',
      'function:internalUnused',
      'function:loadLazy',
      'function:neverImported',
      'function:neverWired',
    ]);
    const exported = g.unused.items.find((u) => u.name === 'neverImported');
    assert.equal(exported.exported, true);
    assert.equal(exported.file, 'lib/util.js');
    assert.equal(exported.line, 4);
    // Blueprint nodes of unused functions carry the flag; used ones do not.
    const fn = (label) => g.nodes.find((n) => n.kind === 'function' && n.label === label);
    assert.equal(fn('neverWired').unused, true);
    assert.equal(fn('save').unused, undefined);
    assert.equal(g.unused.total, 6);
  } finally {
    await fs.rm(d, { recursive: true, force: true });
  }
});
