import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scanProject, routePattern, apiRoutePattern } from '../lib/scanner.mjs';
import { startScanWorker } from '../lib/scan-worker.mjs';
import { languageStats } from '../lib/languages.mjs';
import { readProjectSource } from '../lib/source-reader.mjs';
import { authorizedHost } from '../server.mjs';

test('route and API route patterns preserve dynamic parameters', () => {
  assert.equal(routePattern('src/app/(admin)/orders/[id]/page.tsx'), '/orders/[id]');
  assert.equal(routePattern('pages/index.tsx'), '/');
  assert.equal(routePattern('pages/api/save.ts'), null);
  assert.equal(routePattern('app/@modal/page.tsx'), null);

  assert.equal(apiRoutePattern('src/app/api/campaigns/[id]/apply/route.ts'), '/api/campaigns/[id]/apply');
  assert.equal(apiRoutePattern('pages/api/save.ts'), '/api/save');
  assert.equal(apiRoutePattern('src/app/orders/[id]/page.tsx'), null);
});

test('scanner links cross-file function declarations without executing source', async () => {
  const g = await scanProject(path.resolve('examples/demo-project'));
  assert(g.nodes.some((n) => n.label === 'handleSave'));
  const lookup = (id) => g.nodes.find((n) => n.id === id);
  assert(
    g.edges.some(
      (e) =>
        e.kind === 'calls' &&
        lookup(e.source)?.label === 'handleSave' &&
        lookup(e.target)?.label === 'saveCustomer',
    ),
  );
  assert(g.edges.some((e) => e.kind === 'handler:onClick'));
  assert(g.findings.some((f) => f.kind === 'sample-candidate'));
  assert.equal(g.coverage.runtime, 'not-instrumented');
  assert(g.edges.every((e) => e.basis === 'static'));
});

test('hidden secrets and symlinks are excluded on both POSIX and Windows', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'open-view-'));
  try {
    await fs.writeFile(path.join(d, '.env'), 'SECRET=do-not-read');
    await fs.writeFile(path.join(d, 'x.ts'), 'export function safe() { return 1; }');
    try {
      await fs.symlink(path.join(d, 'x.ts'), path.join(d, 'link.ts'));
    } catch (err) {
      if (err.code !== 'EPERM') throw err;
      await fs.mkdir(path.join(d, 'sub'));
      await fs.symlink(path.join(d, 'sub'), path.join(d, 'linkdir'), 'junction');
    }
    const g = await scanProject(d);
    assert.equal(g.coverage.files, 1);
    assert(!JSON.stringify(g).includes('do-not-read'));
    assert(g.notices.some((n) => n.kind === 'symlink-skipped'));
  } finally {
    await fs.rm(d, { recursive: true, force: true });
  }
});

test('bounded traversal reports truncation rather than completeness', async () => {
  const g = await scanProject(path.resolve('examples/demo-project'), { maxFiles: 1 });
  assert.equal(g.coverage.files, 1);
  assert.equal(g.coverage.truncated, true);
});

test('literal data alone is not classified as mock', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'open-view-'));
  try {
    await fs.writeFile(path.join(d, 'constants.ts'), 'export const statuses = ["open", "closed"];');
    assert.equal((await scanProject(d)).findings.length, 0);
  } finally {
    await fs.rm(d, { recursive: true, force: true });
  }
});

test('scanner resolves tsconfig @/* paths, useState, API routes, fetch edges, db-op locks, and env refs', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'open-view-ast-'));
  try {
    await fs.mkdir(path.join(d, 'src/lib'), { recursive: true });
    await fs.mkdir(path.join(d, 'src/app/apply'), { recursive: true });
    await fs.mkdir(path.join(d, 'src/app/api/apply'), { recursive: true });

    await fs.writeFile(
      path.join(d, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } } }),
    );
    await fs.writeFile(
      path.join(d, '.env.local'),
      `DATABASE_URL=${'postgres://'}${'user'}:${'supersecret'}@127.0.0.1:6043/appdb`,
    );
    await fs.writeFile(
      path.join(d, 'src/lib/db.ts'),
      `import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
export const client = postgres(process.env.DATABASE_URL || '');
export const db = drizzle(client);`,
    );
    await fs.writeFile(
      path.join(d, 'src/app/api/apply/route.ts'),
      `import { db } from '@/lib/db';
export async function POST() {
  return db.transaction(async (tx) => {
    await tx.select().from({ name: 'campaigns' }).for('update');
    return { ok: true };
  });
}`,
    );
    await fs.writeFile(
      path.join(d, 'src/app/apply/page.tsx'),
      `import { useState } from 'react';
export default function ApplyPage() {
  const [agreed, setAgreed] = useState(false);
  async function handleApply() {
    setAgreed(true);
    return fetch('/api/apply', { method: 'POST' });
  }
  return (
    <section>
      <h1><span>솔직한 리뷰</span></h1>
      <a href="/signup">{"회원가입"}</a>
      <button id="apply-btn" onClick={handleApply}>신청</button>
      <ul id="slots">{[1, 2].map((n) => <li key={n}>{n}</li>)}</ul>
    </section>
  );
}`,
    );

    const g = await scanProject(d);
    assert.equal(g.coverage.tsconfigPaths, true);
    assert(!JSON.stringify(g).includes('supersecret'));
    assert(g.nodes.some((n) => n.kind === 'api' && n.label === '/api/apply' && n.methods?.includes('POST')));
    assert(g.nodes.some((n) => n.kind === 'state' && n.stateVar === 'agreed' && n.setter === 'setAgreed'));
    assert(g.nodes.some((n) => n.kind === 'db-op' && n.hasLock === true && n.inTransaction === true));
    assert(g.nodes.some((n) => n.kind === 'resource' && n.label === 'PostgreSQL'));
    assert(g.nodes.some((n) => n.kind === 'resource' && n.label === 'Drizzle ORM'));
    assert(g.edges.some((e) => e.kind === 'fetches-api'));
    assert(g.edges.some((e) => e.kind === 'updates-state'));
    assert(g.envRefs.some((r) => r.key === 'DATABASE_URL' && r.file === 'src/lib/db.ts'));
    assert(g.fileMeta['src/app/apply/page.tsx']?.exports?.includes('ApplyPage'));
    const uiList = g.uiElements['src/app/apply/page.tsx'] || [];
    assert(uiList.some((u) => u.tag === 'button' && u.id === 'apply-btn'));
    assert(uiList.some((u) => u.tag === 'h1' && u.text.includes('솔직한 리뷰')));
    assert(uiList.some((u) => u.tag === 'a' && u.href === '/signup' && u.text.includes('회원가입')));
    // Lists rendered by .map() are hover targets too; without them the inspector falls back to "line 1".
    assert(uiList.some((u) => u.tag === 'ul' && u.id === 'slots' && u.line === 13));
    assert(uiList.some((u) => u.tag === 'li' && u.line === 13));
  } finally {
    await fs.rm(d, { recursive: true, force: true });
  }
});

test('loopback host allowlist rejects DNS rebinding hosts', () => {
  assert(authorizedHost('127.0.0.1:4317', 4317));
  assert(authorizedHost('localhost:4317', 4317));
  assert(!authorizedHost('attacker.invalid:4317', 4317));
});

test('oversized route files are still registered with imports; script/test bloat is skipped in app projects', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'open-view-big-'));
  try {
    const w = async (rel, src) => {
      await fs.mkdir(path.join(d, path.dirname(rel)), { recursive: true });
      await fs.writeFile(path.join(d, rel), src);
    };
    await w('src/components/packing-checklist-dialog.tsx', 'export function PackingChecklistDialog() { return <div>x</div>; }');
    const rows = Array.from({ length: 9000 }, (_, i) => `      <div className="row-${i}"><span>{"item ${i}"}</span></div>`).join('\n');
    const big = `import { PackingChecklistDialog } from '../../../components/packing-checklist-dialog';
export default function OrdersPage() {
  return (
    <main>
      <PackingChecklistDialog />
${rows}
    </main>
  );
}
`;
    assert.ok(Buffer.byteLength(big) > 512 * 1024 && Buffer.byteLength(big) < 2 * 1024 * 1024);
    await w('src/app/sales/orders/page.tsx', big);
    await w('scripts/test-orders.js', 'export function t() { return 1; }');
    await w('scripts/migration/001.ts', 'export const m = 1;');
    await w('functions/scripts/seed.ts', 'export const s = 1;');
    await w('src/lib/__tests__/x.ts', 'export const a = 1;');
    await w('src/lib/util.spec.ts', 'export const b = 1;');
    await w('src/mocks/customers.ts', 'export const customers = [];');

    const g = await scanProject(d);
    const route = g.nodes.find((n) => n.kind === 'route' && n.label === '/sales/orders');
    assert.ok(route, 'oversized page.tsx must still register its route');
    assert.ok(g.fileMeta['src/app/sales/orders/page.tsx'].resolvedImports.includes('src/components/packing-checklist-dialog.tsx'));
    assert.ok(!g.unused.items.some((u) => u.file === 'src/components/packing-checklist-dialog.tsx'), 'imported component must not be unused');
    assert.ok(g.uiElements['src/app/sales/orders/page.tsx'].length <= 60);
    const paths = g.nodes.filter((n) => n.kind === 'file').map((n) => n.path);
    for (const bloat of ['scripts/test-orders.js', 'scripts/migration/001.ts', 'functions/scripts/seed.ts', 'src/lib/__tests__/x.ts', 'src/lib/util.spec.ts']) {
      assert.ok(!paths.includes(bloat), `${bloat} must be skipped`);
    }
    assert.ok(paths.includes('src/mocks/customers.ts'));
  } finally {
    await fs.rm(d, { recursive: true, force: true });
  }
});

test('route entry files are read before maxFiles truncation', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'open-view-prio-'));
  try {
    await fs.mkdir(path.join(d, 'src/aaa'), { recursive: true });
    await fs.mkdir(path.join(d, 'src/app/zz'), { recursive: true });
    for (let i = 0; i < 5; i++) await fs.writeFile(path.join(d, 'src/aaa', `h${i}.ts`), 'export const x = 1;');
    await fs.writeFile(path.join(d, 'src/app/zz/page.tsx'), 'export default function P() { return <main />; }');
    const g = await scanProject(d, { maxFiles: 2 });
    assert.equal(g.coverage.truncated, true);
    assert.ok(g.nodes.some((n) => n.kind === 'route' && n.label === '/zz'));
  } finally {
    await fs.rm(d, { recursive: true, force: true });
  }
});

test('readProjectSource allows oversized route entry files up to 2MB while keeping 512KB cap on non-route files', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'open-view-src-cap-'));
  try {
    await fs.mkdir(path.join(d, 'src/app/orders'), { recursive: true });
    await fs.mkdir(path.join(d, 'src/lib'), { recursive: true });
    const bigText = 'export const x = "' + 'a'.repeat(560 * 1024) + '";\n';
    await fs.writeFile(path.join(d, 'src/app/orders/page.tsx'), bigText);
    await fs.writeFile(path.join(d, 'src/lib/huge.ts'), bigText);
    const pageSrc = await readProjectSource(d, 'src/app/orders/page.tsx');
    assert.ok(pageSrc.entries[0].text.length > 512 * 1024);
    await assert.rejects(() => readProjectSource(d, 'src/lib/huge.ts'), (err) => err.statusCode === 413);
  } finally {
    await fs.rm(d, { recursive: true, force: true });
  }
});

test('languageStats skips backup, scratchpad, and docs dump directories', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'open-view-lang-'));
  try {
    await fs.mkdir(path.join(d, 'src'), { recursive: true });
    await fs.mkdir(path.join(d, '_backups'), { recursive: true });
    await fs.mkdir(path.join(d, 'scratchpad'), { recursive: true });
    await fs.mkdir(path.join(d, 'commerce_api_docs'), { recursive: true });
    await fs.writeFile(path.join(d, 'src/index.ts'), 'export const app: number = 1;\n');
    await fs.writeFile(path.join(d, '_backups/dump.sql'), 'SELECT 1;\n'.repeat(5000));
    await fs.writeFile(path.join(d, 'scratchpad/old.js'), 'var a = 1;\n'.repeat(5000));
    await fs.writeFile(path.join(d, 'commerce_api_docs/sample.js'), 'var b = 2;\n'.repeat(5000));
    const stats = await languageStats(d);
    assert.deepEqual(stats.languages.map((l) => l.name), ['TypeScript']);
    assert.equal(stats.languages[0].percent, 100);
  } finally {
    await fs.rm(d, { recursive: true, force: true });
  }
});

test('startScanWorker produces identical graph output off-thread', async () => {
  const demo = path.resolve('examples/demo-project');
  const direct = await scanProject(demo);
  const handle = startScanWorker(demo);
  const workerGraph = await handle.promise;
  assert.equal(workerGraph.coverage.files, direct.coverage.files);
  assert.equal(workerGraph.nodes.length, direct.nodes.length);
  assert.equal(workerGraph.edges.length, direct.edges.length);
  assert.equal(workerGraph.unused.total, direct.unused.total);
});
