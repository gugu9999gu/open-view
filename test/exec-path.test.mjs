import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { scanProject } from '../lib/scanner.mjs';

// The Studio is one self-contained HTML file; load its pure exec-path block the same way the page runs it.
async function loadExecPath(state) {
  const html = await fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const block = html.slice(html.indexOf('// ov:exec-path:start'), html.indexOf('// ov:exec-path:end'));
  assert.ok(block.length > 100, 'exec-path block markers missing');
  const routeOf = (p) => state.graph.nodes.find((n) => n.kind === 'route' && n.label === p) || null;
  return new Function('state', 'matchRouteNode', `${block}\nreturn { buildExecPath, elementsForNode };`)(state, routeOf);
}

const files = {
  'app/page.jsx': `import { db, campaigns } from '../lib/db';
import Panel from './Panel';
export default async function Home() {
  const rows = await db.select().from(campaigns);
  return (
    <main>
      <h1 id="title">Campaigns</h1>
      <ul id="list">{rows.map((c) => <li key={c.id}>{c.title}</li>)}</ul>
      <Panel />
    </main>
  );
}`,
  'app/Panel.jsx': `'use client';
import { useState } from 'react';
export default function Panel() {
  const [note, setNote] = useState('');
  const [result, setResult] = useState('');
  async function handleApply() {
    const res = await fetch('/api/apply', { method: 'POST' });
    setResult(String(res.status));
  }
  async function saveItem() {
    await fetch('/api/items', { method: 'POST' });
  }
  return (
    <section>
      <textarea id="note" value={note} onChange={(e) => setNote(e.target.value)} />
      <button id="apply" onClick={handleApply}>Apply</button>
      <button id="save" onClick={saveItem}>Save</button>
      <p id="result">{result}</p>
    </section>
  );
}`,
  'app/api/apply/route.js': `import { eq } from 'drizzle-orm';
import { db, campaigns, applications, notifications } from '../../../lib/db';
export async function POST(req) {
  const id = 1;
  await db.transaction(async (tx) => {
    const [c] = await tx.select().from(campaigns).where(eq(campaigns.id, id)).for('update');
    await tx.insert(applications).values({ campaignId: id });
    await tx.update(campaigns).set({ applied: c.applied + 1 }).where(eq(campaigns.id, id));
  });
  await db.insert(notifications).values({ message: 'applied' });
  return Response.json({ ok: true });
}`,
  'app/api/items/route.js': `import { db, items } from '../../../lib/db';
export async function GET() {
  return Response.json(await db.select().from(items));
}
export async function POST() {
  await db.transaction(async (tx) => {
    await tx.insert(items).values({ name: 'x' });
  });
  return Response.json({ ok: true });
}`,
  'lib/db.js': `import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
export const db = drizzle(postgres(process.env.DATABASE_URL));
export const campaigns = {}; export const applications = {}; export const notifications = {}; export const items = {};`,
};

test('execution path length follows what each element actually runs', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-exec-'));
  try {
    for (const [rel, src] of Object.entries(files)) {
      await fs.mkdir(path.join(d, path.dirname(rel)), { recursive: true });
      await fs.writeFile(path.join(d, rel), src);
    }
    const graph = await scanProject(d);
    const state = { graph, allNodeById: new Map(graph.nodes.map((n) => [n.id, n])), traces: { requests: [] }, currentRoute: '/' };
    const { buildExecPath, elementsForNode } = await loadExecPath(state);
    const ui = (file, id) => graph.uiElements[file].find((u) => u.id === id);
    const metaOf = (file, item) => ({ fileKey: file, line: item.line, tag: `<${item.tag}>`, summary: item.text, handlers: item.handlers });
    const kinds = (steps) => steps.map((s) => s.kind);

    // Button that calls an API whose handler runs a transaction and a post-commit insert: 7 steps.
    const apply = buildExecPath(metaOf('app/Panel.jsx', ui('app/Panel.jsx', 'apply')));
    assert.deepEqual(kinds(apply), ['ui', 'handler', 'api', 'server', 'db-tx', 'db-post', 'state']);
    assert.equal(apply.find((s) => s.kind === 'api').label, 'POST /api/apply');
    assert.match(apply.find((s) => s.kind === 'db-tx').label, /SELECT.*INSERT.*UPDATE/);
    assert.match(apply.find((s) => s.kind === 'db-post').label, /INSERT/);
    assert.equal(apply.at(-1).label, '상태 result');

    // Text input: only the handler and the state it sets.
    assert.deepEqual(kinds(buildExecPath(metaOf('app/Panel.jsx', ui('app/Panel.jsx', 'note')))), ['ui', 'handler', 'state']);

    // Static heading: rendered by Home, which reads the DB while rendering.
    const heading = buildExecPath(metaOf('app/page.jsx', ui('app/page.jsx', 'title')));
    assert.deepEqual(kinds(heading), ['ui', 'render', 'db']);
    assert.equal(heading[1].label, '렌더 Home');

    // GET and POST share a route file: an observed POST must not pick up GET's query and vice versa.
    state.traces.requests.push({ method: 'POST', path: '/api/items', matchedApiRoute: '/api/items' });
    const save = buildExecPath(metaOf('app/Panel.jsx', ui('app/Panel.jsx', 'save')));
    assert.deepEqual(kinds(save), ['ui', 'handler', 'api', 'server', 'db-tx']);
    assert.equal(save.find((s) => s.kind === 'server').label, '서버 POST()');

    // Blueprint node -> page elements.
    const node = (kind, label) => graph.nodes.find((n) => n.kind === kind && n.label === label);
    assert.deepEqual(elementsForNode(node('function', 'handleApply').id).map((t) => t.id), ['apply']);
    assert.ok(elementsForNode(node('state', 'note / setNote').id).some((t) => t.id === 'note'));
    const notify = graph.nodes.find((n) => n.kind === 'db-op' && !n.inTransaction && n.path === 'app/api/apply/route.js');
    assert.deepEqual(elementsForNode(notify.id).map((t) => t.id), ['apply']);
    const applyTarget = elementsForNode(node('function', 'handleApply').id)[0];
    assert.deepEqual(applyTarget.handlerNames, ['handleApply']);
    assert.equal(applyTarget.ovSrc, `app/Panel.jsx:${ui('app/Panel.jsx', 'apply').line}`);
  } finally {
    await fs.rm(d, { recursive: true, force: true });
  }
});
