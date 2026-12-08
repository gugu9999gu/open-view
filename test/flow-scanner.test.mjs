import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { extractFlowForFile, extractMobileNavRefs } from '../lib/flow-scanner.mjs';

function parse(code, rel = 'app/page.tsx') {
  const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.ESNext, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  return extractFlowForFile(sf, rel);
}

test('flow-scanner extracts links, push/replace, redirects, templates, dynamic refs, and external links', () => {
  const res = parse(`
    const CHECKOUT = "/checkout";
    export default function Page({ id, dynamicHref }) {
      const router = useRouter();
      function go() {
        router.push(CHECKOUT);
        router.replace(\`/orders/\${id}\`);
        navigate(dynamicHref);
        location.href = "/profile";
      }
      return (
        <div>
          <Link href="/products">Products</Link>
          <a href="https://example.com/docs">Docs</a>
          <a href="#top">Top</a>
          <a href="mailto:test@example.com">Mail</a>
          <Navigate to="/login" />
        </div>
      );
    }
  `, 'app/page.tsx');

  const targets = res.navRefs.map((r) => `${r.via}:${r.target || 'DYN'}:${r.confidence}:${r.isExternal ? 'ext' : 'int'}`);
  assert.ok(targets.includes('link:/products:exact:int'));
  assert.ok(targets.includes('link:https://example.com/docs:exact:ext'));
  assert.ok(targets.includes('push:/checkout:exact:int'));
  assert.ok(targets.includes('replace:/orders/:p:pattern:int'));
  assert.ok(targets.includes('push:DYN:dynamic:int'));
  assert.ok(targets.includes('push:/profile:exact:int'));
  assert.ok(targets.includes('redirect:/login:exact:int'));
  // #top and mailto must be ignored
  assert.equal(res.navRefs.some((r) => String(r.raw).includes('#top') || String(r.raw).includes('mailto:')), false);
});

test('flow-scanner extracts middleware matchers, AST session/role guards, heuristic components, and keeps name-hints separate', () => {
  const mw = parse(`
    import { NextResponse } from 'next/server';
    export function middleware(req) {
      const s = getSession(req);
      if (!s) return NextResponse.redirect(new URL('/login', req.url));
    }
    export const config = { matcher: ['/admin/:path*', '/orders/:path*'] };
  `, 'middleware.ts');
  assert.equal(mw.isMiddleware, true);
  assert.deepEqual(mw.middlewareMatchers, ['/admin/:path*', '/orders/:path*']);
  assert.equal(mw.guardRefs[0].level, 'auth');
  assert.equal(mw.guardRefs[0].confidence, 'ast');
  assert.equal(mw.guardRefs[0].loginTarget, '/login');

  const adminLayout = parse(`
    export default async function AdminLayout({ children }) {
      const session = await auth();
      if (session?.role !== 'admin') redirect('/login');
      return <div>{children}</div>;
    }
  `, 'app/admin/layout.tsx');
  assert.equal(adminLayout.isLayout, true);
  assert.equal(adminLayout.layoutScope, '/admin');
  assert.equal(adminLayout.guardRefs.some((g) => g.level === 'role' && g.roles.includes('admin') && g.confidence === 'ast'), true);

  const hintOnly = parse(`
    export default function AdminHintOnly() { return <div>Plain</div>; }
  `, 'app/admin/info/page.tsx');
  assert.equal(hintOnly.guardRefs.length, 1);
  assert.equal(hintOnly.guardRefs[0].confidence, 'name-hint');

  const prot = parse(`
    export default function EditorView() {
      return <RequireAuth roles={['editor']} redirect="/signin"><div>Edit</div></RequireAuth>;
    }
  `, 'app/editor/page.tsx');
  assert.equal(prot.guardRefs.some((g) => g.level === 'role' && g.roles.includes('editor') && g.confidence === 'heuristic' && g.loginTarget === '/signin'), true);
});

test('flow-scanner extracts mobile navigation refs for Flutter, Android, and iOS', () => {
  const dartRefs = extractMobileNavRefs(`context.go('/orders/12'); Navigator.pushNamed(ctx, '/profile');`, 'lib/home.dart', 'flutter');
  assert.deepEqual(dartRefs.map((r) => r.target), ['/orders/12', '/profile']);

  const ktRefs = extractMobileNavRefs(`navController.navigate("orders/\${id}"); startActivity(Intent(this, OrdersActivity::class.java));`, 'MainActivity.kt', 'android');
  assert.deepEqual(ktRefs.map((r) => r.target), ['/orders/:p', 'OrdersActivity']);

  const swiftRefs = extractMobileNavRefs(`NavigationLink(destination: OrdersView()) { Text("Orders") }`, 'ContentView.swift', 'ios');
  assert.deepEqual(swiftRefs.map((r) => r.target), ['OrdersView']);
});

test('flow-scanner ignores typeof role checks, primitive names, permission verbs, and non-guard utility comparisons', () => {
  const token = parse(`
    export function readRole(claims) {
      if (typeof claims.role === "string") return claims.role;
      if (claims.role === "authenticated") throw new Error("no");
      return null;
    }
  `, 'src/lib/shared/supabase-client-access-token.ts');
  assert.equal(token.guardRefs.some((g) => (g.roles || []).includes('string')), false);
  assert.equal(token.guardRefs.some((g) => (g.roles || []).includes('authenticated')), false);

  const perms = parse(`
    export async function Page() {
      if (!hasPermission(user, 'approve')) redirect('/login');
      await requirePermission('list');
      return <div />;
    }
  `, 'app/ops/page.tsx');
  assert.equal(perms.guardRefs.some((g) => (g.roles || []).length > 0), false);
  assert.ok(perms.guardRefs.some((g) => g.level === 'auth' && g.kind === 'hasPermission()'));

  const util = parse(`
    export function isOwner(member) { return member.role === "owner"; }
    export const label = (m) => (m.role === "viewer" ? "read-only" : "editor");
  `, 'src/lib/workspace.ts');
  assert.equal(util.guardRefs.some((g) => g.level === 'role'), false);

  const render = parse(`
    export default function Panel({ user }) {
      if (user.role !== "admin") return null;
      return <div>Admin</div>;
    }
  `, 'components/AdminPanel.tsx');
  assert.ok(render.guardRefs.some((g) => g.level === 'role' && g.roles.includes('admin')));
});

test('flow-scanner extracts sidebar/menu config hrefs only from nav-like files', () => {
  const sidebar = parse(`
    const items = [
      { label: 'Campaigns', href: '/ads/campaigns' },
      { label: 'Orders', href: '/sales/orders?tab=all' },
      { label: 'Logo', href: '/logo.svg' },
      { label: 'API', href: '/api/health' },
      { label: 'Ext', href: '//cdn.example.com' },
    ];
    export function Sidebar() { return <nav>{items.map((i) => <Link href={i.href}>{i.label}</Link>)}</nav>; }
  `, 'src/components/layout/sidebar.tsx');
  const cfg = sidebar.navRefs.filter((r) => r.fromConfig).map((r) => r.target);
  assert.deepEqual(cfg, ['/ads/campaigns', '/sales/orders']);
  assert.ok(sidebar.navRefs.every((r) => !r.fromConfig || (r.via === 'link' && r.confidence === 'exact')));

  const schema = parse(`export const spec = [{ path: '/tmp/out', to: '/x' }];`, 'src/lib/export-schema.ts');
  assert.equal(schema.navRefs.length, 0);
});
