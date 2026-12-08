import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scanProject } from '../lib/scanner.mjs';
import { buildPageFlow, evaluatePersonaLens, findShortestPagePath } from '../lib/flow-graph.mjs';

test('flow-graph detects orphans, unreachable islands, dead-ends, broken links, SCC redirect loops, layout hubs, and auth conflicts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-flow-graph-'));
  try {
    await fs.mkdir(path.join(dir, 'app', 'products'), { recursive: true });
    await fs.mkdir(path.join(dir, 'app', 'orders', '[id]'), { recursive: true });
    await fs.mkdir(path.join(dir, 'app', 'admin', 'billing'), { recursive: true });
    await fs.mkdir(path.join(dir, 'app', 'login'), { recursive: true });
    await fs.mkdir(path.join(dir, 'app', 'orphan'), { recursive: true });
    await fs.mkdir(path.join(dir, 'app', 'editor'), { recursive: true });
    await fs.mkdir(path.join(dir, 'components'), { recursive: true });

    await fs.writeFile(path.join(dir, 'middleware.ts'), `
      import { NextResponse } from 'next/server';
      export function middleware(req) {
        const s = getSession(req);
        if (!s) return NextResponse.redirect(new URL('/login', req.url));
      }
      export const config = { matcher: ['/orders/:path*'] };
    `);
    await fs.writeFile(path.join(dir, 'app', 'layout.tsx'), `
      export default function RootLayout({ children }) {
        return <nav><Link href="/">Home</Link><Link href="/products">Products</Link>{children}</nav>;
      }
    `);
    await fs.writeFile(path.join(dir, 'components', 'OrderCta.tsx'), `
      export function OrderCta({ id }) { return <Link href={\`/orders/\${id}\`}>Order</Link>; }
    `);
    await fs.writeFile(path.join(dir, 'app', 'page.tsx'), `
      export default function Home() {
        return <main><Link href="/login">Login</Link><Link href="/admin">Admin</Link><Link href="/editor">Editor</Link></main>;
      }
    `);
    await fs.writeFile(path.join(dir, 'app', 'products', 'page.tsx'), `
      import { OrderCta } from '../../components/OrderCta';
      export default function Products({ dyn }) {
        const router = useRouter();
        router.push(dyn);
        return <div><OrderCta id="1" /><Link href="/missing-route">Broken</Link></div>;
      }
    `);
    await fs.writeFile(path.join(dir, 'app', 'orders', '[id]', 'page.tsx'), `
      export default function OrderDetail() { return <main><h1>Order</h1></main>; }
    `);
    await fs.writeFile(path.join(dir, 'app', 'login', 'page.tsx'), `
      export default function Login({ expired }) {
        if (expired) redirect('/admin');
        return <form><button>Login</button></form>;
      }
    `);
    await fs.writeFile(path.join(dir, 'app', 'admin', 'layout.tsx'), `
      export default async function AdminLayout({ children }) {
        const s = await auth();
        if (s?.role !== 'admin') redirect('/login');
        return <div>{children}</div>;
      }
    `);
    await fs.writeFile(path.join(dir, 'app', 'admin', 'page.tsx'), `
      export default function Admin() { return <Link href="/admin/billing">Billing</Link>; }
    `);
    await fs.writeFile(path.join(dir, 'app', 'admin', 'billing', 'page.tsx'), `
      export default function Billing() { return <div>Billing</div>; }
    `);
    await fs.writeFile(path.join(dir, 'app', 'editor', 'page.tsx'), `
      export default function Editor() {
        if (!hasRole(user, 'editor')) redirect('/login');
        return <div>Editor</div>;
      }
    `);
    await fs.writeFile(path.join(dir, 'app', 'orphan', 'page.tsx'), `
      export default function Orphan() { return <div>Unlinked</div>; }
    `);

    const graph = await scanProject(dir);
    const flow = buildPageFlow(graph, {
      navObservations: [{ from: '/login', to: '/orders/42', cause: 'push', count: 2, lastTs: 1000 }],
      accessObservations: [{ route: '/admin/billing', status: 200, persona: 'anon', ts: 2000 }],
      persona: 'anon',
    });

    // Layout hub collapsed
    assert.equal(flow.hubs.length, 1);
    assert.equal(flow.coverage.unresolvedDynamicNav, 1);

    // Roles discovered without config
    assert.ok(flow.roles.includes('admin'));
    assert.ok(flow.roles.includes('editor'));

    // Component link attribution (OrderCta -> /orders/[id])
    const productsPage = flow.pages.find((p) => p.pattern === '/products');
    const ordersPage = flow.pages.find((p) => p.pattern === '/orders/[id]');
    assert.ok(flow.edges.some((e) => e.source === productsPage.id && e.target === ordersPage.id));

    // Observed edge /login -> /orders/[id]
    const loginPage = flow.pages.find((p) => p.pattern === '/login');
    assert.ok(flow.edges.some((e) => e.source === loginPage.id && e.target === ordersPage.id && e.basis === 'observed'));

    // Findings: orphan, unreachable, broken-target, redirect-loop, auth-conflict
    const kinds = new Set(flow.findings.map((f) => f.kind));
    assert.ok(kinds.has('orphan'));
    assert.ok(kinds.has('unreachable'));
    assert.ok(kinds.has('broken-target'));
    assert.ok(kinds.has('redirect-loop'));
    assert.ok(kinds.has('auth-conflict'));

    // Caveat present when unresolvedDynamicNav > 0
    const orphanFinding = flow.findings.find((f) => f.kind === 'orphan');
    assert.ok(orphanFinding.caveat && orphanFinding.caveat.includes('1'));

    // Persona lens evaluation (no role hierarchy assumed: admin cannot access editor!)
    const anonLens = evaluatePersonaLens(flow, 'anon');
    const adminLens = evaluatePersonaLens(flow, 'role:admin');
    const editorPage = flow.pages.find((p) => p.pattern === '/editor');
    const adminBilling = flow.pages.find((p) => p.pattern === '/admin/billing');
    assert.equal(anonLens[ordersPage.id], 'blocked');
    assert.equal(anonLens[adminBilling.id], 'blocked');
    assert.equal(adminLens[adminBilling.id], 'accessible');
    assert.equal(adminLens[editorPage.id], 'blocked', 'Distinct roles must not assume hierarchy');

    // Shortest path finder
    const homePage = flow.pages.find((p) => p.pattern === '/');
    const shortest = findShortestPagePath(flow, homePage.id, adminBilling.id, 'role:admin');
    assert.ok(Array.isArray(shortest) && shortest[0] === homePage.id && shortest[shortest.length - 1] === adminBilling.id);
    const blockedPath = findShortestPagePath(flow, homePage.id, adminBilling.id, 'anon');
    assert.equal(blockedPath, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
