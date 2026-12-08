import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { scanProject, routePattern, apiRoutePattern, isRouteEntryFile } from '../lib/scanner.mjs';
import { buildPageFlow, routeMatchesPattern } from '../lib/flow-graph.mjs';
import { extractMobileNavRefs } from '../lib/flow-scanner.mjs';
import { scanDesignSources } from '../lib/design-scanner.mjs';
import { inspectEnvMetadata } from '../lib/source-reader.mjs';
import { detectMobileProject } from '../lib/mobile-detector.mjs';
import { scanDartSource } from '../lib/mobile-scanner.mjs';

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
}

test('Bundle A (F-01, F-04, F-08, F-09, F-11, F-12, F-14, F-16, F-18, F-23, F-24): monorepo workspaces, sub-tsconfig, test exclusion, Prisma & route entries', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-083-mono-'));
  try {
    await writeTree(dir, {
      'package.json': JSON.stringify({
        name: 'demo-mono',
        scripts: { start: 'node server/server.js' },
      }),
      'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n  - "packages/*"\n',
      'apps/web/package.json': JSON.stringify({ name: '@demo/web' }),
      'apps/web/tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['./*'] } },
      }),
      'apps/web/app/layout.tsx': `import { Sidebar } from '@/components/Sidebar';
export default function RootLayout({ children }: any) { return <div><Sidebar />{children}</div>; }`,
      'apps/web/components/Sidebar.tsx': `export function Sidebar() { return <nav><Link href="/orders/1">Orders</Link></nav>; }`,
      'apps/web/app/(app)/orders/[id]/page.tsx': `import { formatMoney } from '@demo/common';
export default function OrderPage() { return <main>{formatMoney(100)}</main>; }`,
      'apps/web/app/api/v1/health/route.ts': `export async function GET() { return Response.json({ ok: true }); }`,
      'apps/web/src/mocks/customers.ts': `export const mockCustomers = [];`,
      'packages/common/package.json': JSON.stringify({ name: '@demo/common', main: './dist/index.js' }),
      'packages/common/src/index.ts': `export function formatMoney(n: number) { return '$' + n; }`,
      'packages/database/package.json': JSON.stringify({ name: '@demo/database', dependencies: { '@prisma/client': '^6.0.0' } }),
      'packages/database/prisma/schema.prisma': 'datasource db { provider = "postgresql" }\n',
      'packages/api/src/titles/route.ts': `export function buildTitleRoute() { return 'title'; }`,
      'packages/api/src/utils/proxy.ts': `export function createProxyHelper() { return null; }`,
      'server/server.js': `export function bootServer() { return true; }`,
      'db/knex_migrations/001_init.js': `export function up() { return true; }`,
      // Polluting test/mock/vendor files that MUST be skipped unconditionally even without root src/
      'packages/api/routes/users.spec.js': `const router = {}; router.get('/fake-spec-api', () => {}); const x = process.env.TEST_ONLY_ENV;`,
      'test/e2e/fixtures.js': `export const fixtureSeed = 1;`,
      'tests/helpers/mocks.ts': `export const testMock = 1;`,
      'apps/web/lib/helper.mock.ts': `export const mockEnv = process.env.MOCK_ONLY_ENV;`,
      'static/swagger-ui/swagger-ui-bundle.js': `var bundle = 1;`,
    });

    // F-18: non-Next route.ts / proxy.ts outside app/ or app root are not Next route entries
    assert.equal(isRouteEntryFile('packages/api/src/titles/route.ts'), false);
    assert.equal(isRouteEntryFile('packages/api/src/utils/proxy.ts'), false);
    assert.equal(isRouteEntryFile('apps/web/app/api/v1/health/route.ts'), true);
    assert.equal(isRouteEntryFile('apps/web/middleware.ts'), true);

    // F-14: monorepo apps/* route & API route patterns
    assert.equal(routePattern('apps/web/app/(app)/orders/[id]/page.tsx'), '/orders/[id]');
    assert.equal(apiRoutePattern('apps/web/app/api/v1/health/route.ts'), '/api/v1/health');

    const g = await scanProject(dir);
    assert.equal(g.coverage.tsconfigPaths, true);

    const filePaths = g.nodes.filter((n) => n.kind === 'file').map((n) => n.path);
    const apiLabels = g.nodes.filter((n) => n.kind === 'api').map((n) => n.label);
    const routeLabels = g.nodes.filter((n) => n.kind === 'route').map((n) => n.label);

    // F-16 / F-04 / F-09 / F-11: test, fixture, mock file, and vendor bundle excluded; app src/mocks kept
    assert.equal(filePaths.includes('packages/api/routes/users.spec.js'), false);
    assert.equal(filePaths.includes('test/e2e/fixtures.js'), false);
    assert.equal(filePaths.includes('tests/helpers/mocks.ts'), false);
    assert.equal(filePaths.includes('apps/web/lib/helper.mock.ts'), false);
    assert.equal(filePaths.includes('static/swagger-ui/swagger-ui-bundle.js'), false);
    assert.equal(apiLabels.includes('/fake-spec-api'), false);
    assert.equal(filePaths.includes('apps/web/src/mocks/customers.ts'), true);
    assert.equal(g.findings.some((f) => f.file.includes('fixtures.js') || f.file.includes('tests/helpers')), false);

    // F-14: monorepo routes & APIs discovered from root
    assert.ok(routeLabels.includes('/orders/[id]'));
    assert.ok(apiLabels.includes('/api/v1/health'));

    // F-01 & F-08: workspace package import, package.json script target, and knex migration not unused
    const unusedFiles = new Set(g.unused.items.filter((u) => u.kind === 'file').map((u) => u.file));
    const unusedNames = new Set(g.unused.items.map((u) => u.name));
    assert.equal(unusedFiles.has('packages/common/src/index.ts'), false);
    assert.equal(unusedNames.has('formatMoney'), false);
    assert.equal(unusedFiles.has('server/server.js'), false);
    assert.equal(unusedFiles.has('db/knex_migrations/001_init.js'), false);

    // F-12: sub-tsconfig @/* connects layout hub -> Sidebar -> /orders/[id]
    const flow = buildPageFlow(g);
    assert.equal(flow.hubs.length, 1);
    const orderPage = flow.pages.find((p) => p.pattern === '/orders/[id]');
    assert.ok(orderPage && orderPage.depth >= 0, 'Order page should be reachable via sub-tsconfig Layout Hub');

    // F-23: Prisma schema / workspace package detected as resource
    assert.ok(g.nodes.some((n) => n.kind === 'resource' && n.label === 'Prisma'));

    // F-24: inspectEnvMetadata strips test/mock envRefs even in monorepos
    const envMeta = await inspectEnvMetadata(dir, {
      envRefs: [
        { key: 'REAL_APP_KEY', file: 'apps/web/app/api/v1/health/route.ts', line: 1 },
        { key: 'LEAKED_SPEC_KEY', file: 'packages/api/routes/users.spec.js', line: 1 },
        { key: 'LEAKED_MOCK_KEY', file: 'apps/web/lib/helper.mock.ts', line: 1 },
      ],
    });
    const envKeys = envMeta.variables.map((v) => v.key);
    assert.ok(envKeys.includes('REAL_APP_KEY'));
    assert.equal(envKeys.includes('LEAKED_SPEC_KEY'), false);
    assert.equal(envKeys.includes('LEAKED_MOCK_KEY'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Bundle B (F-06, F-07, F-10, F-17, F-02): Vue SFC/Router, SvelteKit/$lib, React Router createBrowserRouter, and Vite SPA', async () => {
  // 1. Vue 3 + Vue Router
  const vueDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-083-vue-'));
  try {
    await writeTree(vueDir, {
      'package.json': JSON.stringify({ name: 'vue-demo', dependencies: { vue: '^3.5.0', 'vue-router': '^4.0.0' } }),
      'src/util/format.ts': `export function formatUptime(v: number) { return v + '%'; }\nexport function deadVueHelper() { return 0; }`,
      'src/pages/Dashboard.vue': `<template>
  <section class="card-panel">
    <h1>Dashboard</h1>
    <p>{{ formatUptime(99) }}</p>
    <RouterLink to="/settings/general">General Settings</RouterLink>
    <button id="refresh-btn">Refresh</button>
  </section>
</template>
<script setup lang="ts">
import { formatUptime } from '../util/format';
</script>
<style scoped>
.card-panel { --panel-accent: #10b981; }
</style>`,
      'src/pages/GeneralSettings.vue': `<template><main><h1>General</h1><p>Settings</p><button>Save</button><span>ok</span></main></template>`,
      'src/router.js': `import { createRouter, createWebHistory } from 'vue-router';
import Dashboard from './pages/Dashboard.vue';
import GeneralSettings from './pages/GeneralSettings.vue';
const routes = [
  { path: '/', component: Dashboard },
  { path: '/settings', children: [{ path: 'general', component: GeneralSettings }] },
  { path: '/:pathMatch(.*)*', component: Dashboard },
];
export const router = createRouter({ history: createWebHistory(), routes });`,
    });

    const g = await scanProject(vueDir);
    const routes = g.nodes.filter((n) => n.kind === 'route').map((n) => `${n.label}@${n.path}`);
    assert.ok(routes.includes('/@src/pages/Dashboard.vue'), JSON.stringify(routes));
    assert.ok(routes.includes('/settings/general@src/pages/GeneralSettings.vue'), JSON.stringify(routes));

    // Vue SFC <script> + <template> usage prevents false unused on formatUptime while still catching deadVueHelper
    const unusedNames = new Set(g.unused.items.map((u) => u.name));
    assert.equal(unusedNames.has('formatUptime'), false);
    assert.equal(unusedNames.has('deadVueHelper'), true);

    // Vue <RouterLink> creates a Page Flow edge
    const flow = buildPageFlow(g);
    const dash = flow.pages.find((p) => p.pattern === '/');
    const gen = flow.pages.find((p) => p.pattern === '/settings/general');
    assert.ok(flow.edges.some((e) => e.source === dash.id && e.target === gen.id));

    // Vue SFC Design Sources scan returns items & CSS vars
    const ds = await scanDesignSources(vueDir);
    assert.ok(ds.summary.total >= 1, `Expected Vue design sources, got ${ds.summary.total}`);
    assert.ok(ds.cssVars.some((v) => v.name === '--panel-accent'));
    assert.equal(ds.summary.stylingStack.tailwind, false);
  } finally {
    await fs.rm(vueDir, { recursive: true, force: true });
  }

  // 2. SvelteKit + $lib/*
  const skDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-083-sk-'));
  try {
    await writeTree(skDir, {
      'package.json': JSON.stringify({ name: 'sk-demo', devDependencies: { tailwindcss: '^4.0.0' } }),
      'svelte.config.js': 'export default {};\n',
      'src/lib/apis/models.ts': `export async function fetchModels() { return []; }\nexport function unusedApiFn() { return 1; }`,
      'src/routes/+layout.svelte': `<nav><a href="/">Home</a><a href="/admin/users">Users</a></nav><slot />`,
      'src/routes/(app)/+page.svelte': `<script lang="ts">
import { fetchModels } from '$lib/apis/models';
const load = () => fetchModels();
</script>
<section class="rounded-xl p-4 bg-slate-900"><h1>Chat</h1><button on:click={load}>Load</button><span>v1</span></section>`,
      'src/routes/(app)/admin/users/+page.svelte': `<main class="p-4"><h1>Users</h1><table><tr><td>A</td></tr></table></main>`,
      'src/routes/api/health/+server.ts': `export async function GET() { return new Response('ok'); }`,
    });

    const g = await scanProject(skDir);
    const routes = g.nodes.filter((n) => n.kind === 'route').map((n) => n.label).sort();
    const apis = g.nodes.filter((n) => n.kind === 'api').map((n) => n.label);
    assert.deepEqual(routes, ['/', '/admin/users']);
    assert.deepEqual(apis, ['/api/health']);

    const unusedNames = new Set(g.unused.items.map((u) => u.name));
    assert.equal(unusedNames.has('fetchModels'), false, '$lib import from .svelte must mark fetchModels used');
    assert.equal(unusedNames.has('unusedApiFn'), true);

    const flow = buildPageFlow(g);
    assert.equal(flow.hubs.length, 1);
    const usersPage = flow.pages.find((p) => p.pattern === '/admin/users');
    assert.ok(usersPage && usersPage.depth >= 0);

    const ds = await scanDesignSources(skDir);
    assert.ok(ds.summary.total >= 2);
    assert.equal(ds.summary.stylingStack.tailwind, true);
  } finally {
    await fs.rm(skDir, { recursive: true, force: true });
  }

  // 3. React Router createBrowserRouter (F-17) + Vite SPA fallback (F-02)
  const rrDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-083-rr-'));
  try {
    await writeTree(rrDir, {
      'client/src/routes/ChatRoute.tsx': `export default function ChatRoute() { return <main>Chat</main>; }`,
      'client/src/routes/index.tsx': `import { createBrowserRouter } from 'react-router-dom';
import ChatRoute from './ChatRoute';
const OAUTH_PATH = 'oauth';
export const router = createBrowserRouter([
  { path: 'register', element: <ChatRoute /> },
  { path: OAUTH_PATH, children: [{ path: 'error', element: <ChatRoute /> }, { path: 'success', element: <ChatRoute /> }] },
  { path: '/', children: [{ index: true, element: <ChatRoute /> }, { path: 'c/:conversationId?', element: <ChatRoute /> }] },
]);`,
    });
    assert.equal(isRouteEntryFile('client/src/routes/index.tsx'), true);
    const g = await scanProject(rrDir);
    const routes = g.nodes.filter((n) => n.kind === 'route').map((n) => n.label).sort();
    assert.deepEqual(routes, ['/', '/c/:conversationId?', '/oauth/error', '/oauth/success', '/register']);
  } finally {
    await fs.rm(rrDir, { recursive: true, force: true });
  }

  const spaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-083-spa-'));
  try {
    await writeTree(spaDir, {
      'pnpm-workspace.yaml': 'packages:\n  - "excalidraw-app"\n',
      'excalidraw-app/index.html': '<!doctype html><script type="module" src="index.tsx"></script>',
      'excalidraw-app/index.tsx': 'export function mount() { return 1; }',
    });
    const g = await scanProject(spaDir);
    const spaRoute = g.nodes.find((n) => n.kind === 'route' && n.label === '/');
    assert.ok(spaRoute && spaRoute.framework === 'vite-spa' && spaRoute.path === 'excalidraw-app/index.tsx');
    assert.equal(g.unused.items.some((u) => u.file === 'excalidraw-app/index.tsx'), false);
  } finally {
    await fs.rm(spaDir, { recursive: true, force: true });
  }
});

test('Bundle C (F-03, F-05, F-13, F-22): strict Tailwind, Firebase JSON remoteDb, asymmetric route match & dynamic template broken-target suppression', async () => {
  // F-13: asymmetric candidate dynamic segment matching
  assert.equal(
    routeMatchesPattern('/dashboard/project/:p/environment/:p/services/:p/:p', '/dashboard/project/:projectId/environment/:environmentId/services/postgres/:postgresId'),
    true,
  );
  assert.equal(routeMatchesPattern('/:p', '/login'), false);
  assert.equal(routeMatchesPattern('/:p', '/[slug]'), true);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-083-prec-'));
  try {
    const fakeKey = ['AIza', 'Fake', 'Test', 'Key999'].join('');
    await writeTree(dir, {
      'package.json': JSON.stringify({ name: 'scss-only-app', dependencies: { react: '^19.0.0', sass: '^1.70.0' } }),
      '.env.development': `VITE_APP_FIREBASE_CONFIG='{"apiKey":"${fakeKey}","projectId":"demo-oss-proj"}'\nVITE_APP_EMPTY_FIREBASE_CONFIG='{}'\n`,
      'src/styles/app.scss': '.panel { display: flex; border: 1px solid #ccc; }\n',
      'src/app/page.tsx': `import '../styles/app.scss';
export default function HomePage({ baseUrl, slug, svcType, svcId }: any) {
  return (
    <main className="flex hidden border shadow">
      <a href={\`\${baseUrl}/contacts\`}>Contacts</a>
      <a href={\`\${slug}\`}>Dyn</a>
      <a href="./">Dot</a>
      <a href="../">DotDot</a>
      <a href={\`/services/\${svcType}/\${svcId}\`}>Service</a>
      <a href="/real-missing-page">Broken</a>
    </main>
  );
}`,
      'src/app/services/postgres/[id]/page.tsx': `export default function PgService() { return <main>PG</main>; }`,
    });

    // F-03: pure SCSS app must NOT be tagged as Tailwind
    const ds = await scanDesignSources(dir);
    assert.equal(ds.summary.stylingStack.tailwind, false);
    assert.equal(ds.summary.stylingStack.globalCss, true);

    // F-05: JSON Firebase env triggers remoteDb without leaking values
    const envMeta = await inspectEnvMetadata(dir);
    const fbCard = envMeta.dbConnections.find((c) => c.id === 'env-db:firebase');
    assert.ok(fbCard, 'Expected Firebase remoteDb card from VITE_APP_FIREBASE_CONFIG JSON');
    assert.equal(fbCard.status, 'configured-remote');
    assert.equal(JSON.stringify(envMeta).includes(fakeKey), false);
    assert.equal(JSON.stringify(envMeta).includes('demo-oss-proj'), false);

    // F-22 + F-13: only /real-missing-page is broken; :p/contacts, :p, ./, ../, /services/:p/:p are NOT broken
    const flow = buildPageFlow(await scanProject(dir));
    const brokenPatterns = flow.brokenTargets.map((b) => b.pattern);
    assert.deepEqual(brokenPatterns, ['/real-missing-page']);
    assert.ok(flow.coverage.unresolvedDynamicNav >= 4);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Bundle D (F-19, F-20, F-21, F-25): Flutter monorepo detection, widget-vs-screen filtering, class nav edges, and LibGDX Android evidence', async () => {
  // 1. Flutter monorepo (LocalSend layout)
  const flDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-083-fl-mono-'));
  try {
    await writeTree(flDir, {
      'app/pubspec.yaml': 'name: mono_drop\ndependencies:\n  flutter:\n    sdk: flutter\n',
      'app/android/app/build.gradle': 'android { defaultConfig { applicationId "org.example.monodrop" } }\n',
      'app/lib/main.dart': 'class MonoDropApp extends StatelessWidget { Widget build(c) => MaterialApp(home: HomePage()); }',
      'app/lib/pages/home_page.dart': `class HomePage extends StatefulWidget {
  void openAbout(BuildContext context) {
    context.push(() => const AboutPage());
    Navigator.of(context).push(MaterialPageRoute(
      builder: (ctx) {
        return SendPage();
      },
    ));
  }
  Widget build(BuildContext context) => Scaffold(body: ElevatedButton(onPressed: () {}, child: Text('Go')));
}`,
      'app/lib/pages/about_page.dart': 'class AboutPage extends StatelessWidget { Widget build(c) => Scaffold(); }',
      'app/lib/pages/send_page.dart': 'class SendPage extends StatelessWidget { Widget build(c) => Scaffold(); }',
      'app/lib/widget/custom_icon_button.dart': 'class CustomIconButton extends StatelessWidget { Widget build(c) => IconButton(); }',
      'app/lib/gen/strings_en.g.dart': 'class TranslationsEn extends StatelessWidget {}',
    });

    // F-19: monorepo root detects app/ Flutter project
    const det = detectMobileProject(flDir);
    assert.equal(det.detected, true);
    assert.equal(det.primary, 'flutter');
    assert.equal(det.subDir, 'app');
    assert.equal(det.appIds.android, 'org.example.monodrop');
    assert.equal(det.stacks[0].entry, 'app/lib/main.dart');
    assert.equal(det.stacks[0].evidence[0].file, 'app/pubspec.yaml');

    // F-21: reusable widget in lib/widget/ is NOT promoted to screen
    const widgetScan = scanDartSource('class CustomIconButton extends StatelessWidget { Widget build(c) => IconButton(); }', 'app/lib/widget/custom_icon_button.dart');
    assert.deepEqual(widgetScan.screens, []);

    // F-20: Flutter class-based nav edges connect HomePage -> AboutPage & SendPage with 0 broken targets
    const navRefs = extractMobileNavRefs(
      'context.push(() => const AboutPage()); MaterialPageRoute(builder: (_) { return SendPage(); });',
      'app/lib/pages/home_page.dart',
      'flutter',
    );
    assert.deepEqual(navRefs.map((r) => r.target), ['AboutPage', 'SendPage']);

    const g = await scanProject(flDir);
    const screenNames = g.nodes.filter((n) => n.kind === 'screen').map((n) => n.label).sort();
    assert.deepEqual(screenNames, ['AboutPage', 'HomePage', 'MonoDropApp', 'SendPage']);

    const flow = buildPageFlow(g);
    const home = flow.pages.find((p) => p.pattern === 'HomePage');
    const about = flow.pages.find((p) => p.pattern === 'AboutPage');
    const send = flow.pages.find((p) => p.pattern === 'SendPage');
    assert.ok(flow.edges.some((e) => e.source === home.id && e.target === about.id));
    assert.ok(flow.edges.some((e) => e.source === home.id && e.target === send.id));
    assert.equal(flow.brokenTargets.length, 0);
  } finally {
    await fs.rm(flDir, { recursive: true, force: true });
  }

  // 2. LibGDX Android layout (F-25)
  const gdxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-083-gdx-'));
  try {
    await writeTree(gdxDir, {
      'android/AndroidManifest.xml': `<manifest package="io.example.game">
  <application>
    <activity android:name="io.example.game.AndroidLauncher">
      <intent-filter><action android:name="android.intent.action.MAIN" /><category android:name="android.intent.category.LAUNCHER" /></intent-filter>
    </activity>
  </application>
</manifest>`,
      'android/build.gradle': 'android { defaultConfig { applicationId "io.example.game" } }\n',
    });
    const det = detectMobileProject(gdxDir);
    assert.equal(det.detected, true);
    assert.equal(det.primary, 'android-native');
    assert.equal(det.appIds.android, 'io.example.game');
    assert.equal(det.stacks[0].entry, 'AndroidLauncher');
    assert.ok(det.stacks[0].evidence.some((e) => e.file === 'android/AndroidManifest.xml'));
    assert.ok(det.stacks[0].evidence.some((e) => e.file === 'android/build.gradle'));
  } finally {
    await fs.rm(gdxDir, { recursive: true, force: true });
  }
});
