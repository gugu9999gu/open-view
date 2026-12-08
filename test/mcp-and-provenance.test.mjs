import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createServer } from '../server.mjs';
import { scanProject } from '../lib/scanner.mjs';
import { analyzeProvenance, PROVENANCE_DISCLAIMER } from '../lib/provenance.mjs';
import { buildVerifiedIdeUri } from '../lib/ide-opener.mjs';
import { MCP_TOOLS, callOpenViewTool, handleJsonRpcMessage, startMcpStdioServer } from '../lib/mcp-stdio.mjs';
import { runInspectCli } from '../lib/inspect-cli.mjs';
import { buildAiContextMarkdown } from '../public/js/ai-context.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

async function makeTempProject() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-phase2-'));
  await fs.mkdir(path.join(dir, 'app', 'api', 'orders'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  const fakeDbPass = 'TopSecretPass99';
  await fs.writeFile(
    path.join(dir, '.env.local'),
    `DATABASE_URL=postgres://user:${fakeDbPass}@127.0.0.1:5432/app\n`,
  );
  await fs.writeFile(
    path.join(dir, 'src', 'mockOrders.ts'),
    'export const mockOrders = [{ id: 1, title: "Demo" }];\n',
  );
  // Constant config array (must NOT trigger fallback-catch-candidate)
  await fs.writeFile(
    path.join(dir, 'src', 'nav.ts'),
    'export const NAV_ITEMS = [{ label: "Home", href: "/" }, { label: "Orders", href: "/orders" }];\n',
  );
  // Catch fallback with mock symbol (MUST trigger STATIC fallback-catch-candidate)
  await fs.writeFile(
    path.join(dir, 'app', 'page.tsx'),
    `import { mockOrders } from '../src/mockOrders';
import { NAV_ITEMS } from '../src/nav';

export default function OrdersPage() {
  async function loadOrders() {
    try {
      const r = await fetch('/api/orders');
      return await r.json();
    } catch (err) {
      return mockOrders;
    }
  }
  async function strictLoad() {
    try {
      const r = await fetch('/api/orders');
      return await r.json();
    } catch (err) {
      throw err;
    }
  }
  return <main><button onClick={loadOrders}>{NAV_ITEMS[0].label}</button></main>;
}
`,
  );
  await fs.writeFile(
    path.join(dir, 'app', 'api', 'orders', 'route.ts'),
    'export async function GET() { return Response.json({ ok: true }); }\n',
  );
  return dir;
}

async function openSession(baseUrl, token) {
  const res = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

test('Phase 2: IDE opener validates root, extension, hidden files, and symlinks (Option A URI)', async () => {
  const project = await makeTempProject();
  const outsideFile = path.join(os.tmpdir(), `ov-outside-${Date.now()}.ts`);
  await fs.writeFile(outsideFile, 'export const outside = 1;\n');
  let symlinkCreated = false;
  const linkPath = path.join(project, 'src', 'escape.ts');
  try {
    await fs.symlink(outsideFile, linkPath);
    symlinkCreated = true;
  } catch {
    // Windows without symlink privilege — skip only symlink assertion if OS denies creation
  }

  try {
    const okVs = await buildVerifiedIdeUri(project, { file: 'app/page.tsx', line: 12, editor: 'vscode' });
    assert.equal(okVs.ok, true);
    assert.equal(okVs.mode, 'uri');
    assert.ok(okVs.uri.startsWith('vscode://file/'));
    assert.ok(okVs.uri.endsWith(':12:1'));

    const okCursor = await buildVerifiedIdeUri(project, { file: 'app/page.tsx', line: 5, editor: 'cursor' });
    assert.ok(okCursor.uri.startsWith('cursor://file/'));

    await assert.rejects(() => buildVerifiedIdeUri(project, { file: '../outside.ts' }), (e) => e.statusCode === 403);
    await assert.rejects(() => buildVerifiedIdeUri(project, { file: '.env.local' }), (e) => e.statusCode === 403);
    await assert.rejects(() => buildVerifiedIdeUri(project, { file: 'src/missing.ts' }), (e) => e.statusCode === 404);
    await assert.rejects(() => buildVerifiedIdeUri(project, { file: 'src/run.sh' }), (e) => e.statusCode === 403);
    if (symlinkCreated) {
      await assert.rejects(() => buildVerifiedIdeUri(project, { file: 'src/escape.ts' }), (e) => e.statusCode === 403);
    }

    // Verify HTTP endpoint /api/ide-open
    const inst = createServer({ project, port: 0, watch: false });
    await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
    const port = inst.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const cookie = await openSession(baseUrl, inst.token);
      const rOk = await fetch(`${baseUrl}/api/ide-open`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'app/page.tsx', line: 7, editor: 'vscode' }),
      });
      assert.equal(rOk.status, 200);
      const jOk = await rOk.json();
      assert.ok(jOk.uri.startsWith('vscode://file/'));

      const rDeny = await fetch(`${baseUrl}/api/ide-open`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: '.env.local', line: 1 }),
      });
      assert.equal(rDeny.status, 403);
    } finally {
      await inst.close();
    }
  } finally {
    await fs.rm(project, { recursive: true, force: true });
    await fs.rm(outsideFile, { force: true });
  }
});

test('Phase 2: Provenance distinguishes STATIC candidates vs OBSERVED masked errors & MSW without false positives', async () => {
  const project = await makeTempProject();
  const inst = createServer({ project, port: 0, watch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const port = inst.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const graph = await scanProject(project);
    const catchCandidates = (graph.findings || []).filter((f) => f.kind === 'fallback-catch-candidate');
    assert.equal(catchCandidates.length, 1, 'Only loadOrders catch returning mockOrders should match');
    assert.equal(catchCandidates[0].file, 'app/page.tsx');
    assert.equal(catchCandidates[0].symbol, 'mockOrders');

    // Verify constant array nav.ts did NOT trigger any finding
    assert.equal((graph.findings || []).some((f) => f.file === 'src/nav.ts'), false);

    // Case A: ROLLBACK arrives BEFORE HTTP 200 without error body -> OBSERVED server-masked-error
    inst.traceHub.startProxyRequest({ traceId: 't-masked-1', method: 'POST', path: '/api/orders' });
    inst.traceHub.ingestServerSpan({ traceId: 't-masked-1', txId: 'tx-1', op: 'BEGIN', sql: 'BEGIN' });
    inst.traceHub.ingestServerSpan({ traceId: 't-masked-1', txId: 'tx-1', op: 'ROLLBACK', sql: 'ROLLBACK' });
    inst.traceHub.finishProxyRequest('t-masked-1', { status: 200, resBody: JSON.stringify({ orders: [] }) });

    // Case B: HTTP 200 arrives BEFORE batched ROLLBACK span -> STILL triggers OBSERVED server-masked-error
    inst.traceHub.startProxyRequest({ traceId: 't-masked-2', method: 'GET', path: '/api/orders' });
    inst.traceHub.finishProxyRequest('t-masked-2', { status: 200, resBody: JSON.stringify({ orders: [] }) });
    inst.traceHub.ingestServerSpan({
      spans: [
        { traceId: 't-masked-2', txId: 'tx-2', op: 'BEGIN', sql: 'BEGIN' },
        { traceId: 't-masked-2', txId: 'tx-2', op: 'ROLLBACK', sql: 'ROLLBACK' },
      ],
    });

    // Case C: ROLLBACK + HTTP 200 WITH explicit { ok: false, error: 'db failed' } -> NOT masked error
    inst.traceHub.startProxyRequest({ traceId: 't-explicit', method: 'POST', path: '/api/orders' });
    inst.traceHub.ingestServerSpan({ traceId: 't-explicit', txId: 'tx-3', op: 'ROLLBACK', sql: 'ROLLBACK' });
    inst.traceHub.finishProxyRequest('t-explicit', { status: 200, resBody: JSON.stringify({ ok: false, error: 'db failed' }) });

    // Case D: MSW interception event -> OBSERVED msw-mock-intercepted
    inst.traceHub.recordEvent({ kind: 'msw-mock-intercepted', method: 'GET', url: '/api/orders', status: 200, traceId: 't-msw' });

    const res = await fetch(`${baseUrl}/api/provenance`, {
      headers: { Authorization: `Bearer ${inst.token}` },
    });
    assert.equal(res.status, 200);
    const prov = await res.json();
    assert.equal(prov.disclaimer, PROVENANCE_DISCLAIMER);

    const maskedAlerts = prov.items.filter((i) => i.basis === 'OBSERVED' && i.kind === 'server-masked-error');
    assert.equal(maskedAlerts.length, 2, 'Both span-before and span-after ROLLBACK+200 should trigger');
    assert.equal(maskedAlerts.some((a) => a.traceId === 't-explicit'), false, 'Explicit ok:false body must not trigger');

    const mswAlerts = prov.items.filter((i) => i.basis === 'OBSERVED' && i.kind === 'msw-mock-intercepted');
    assert.equal(mswAlerts.length, 1);

    const staticFindings = prov.items.filter((i) => i.basis === 'STATIC');
    assert.ok(staticFindings.some((s) => s.kind === 'fallback-catch-candidate'));
  } finally {
    await inst.close();
    await fs.rm(project, { recursive: true, force: true });
  }
});

test('Phase 2: MCP stdio server, 9 tools, --inspect CLI, and AI context markdown redact all secrets', async () => {
  const project = await makeTempProject();
  const inst = createServer({ project, port: 0, watch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const port = inst.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const canaryJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzNDUifQ.sig987654321';
  const canaryPass = 'TopSecretPass99';
  const canaryBearer = 'Bearer secret-bearer-token-9999';
  const canaryEmail = 'alice@secret-corp.com';

  try {
    const cookie = await openSession(baseUrl, inst.token);

    // Pin focus with canary secret in summary to test redaction
    const focusRes = await fetch(`${baseUrl}/api/focus`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pinned: {
          tag: '<button>',
          handler: 'onClick -> loadOrders',
          file: 'app/page.tsx',
          line: 10,
          route: '/',
          summary: `Submit password=${canaryPass} ${canaryBearer} ${canaryEmail}`,
        },
        execPath: [{ kind: 'ui', label: 'button', fileKey: 'app/page.tsx', line: 10 }],
        route: '/',
      }),
    });
    assert.equal(focusRes.status, 200);

    // Record a runtime issue containing JWT + secret
    inst.traceHub.upsertRuntimeIssue({
      source: 'console',
      severity: 'error',
      title: `Auth failed with ${canaryBearer}`,
      detail: `token=${canaryJwt} email=${canaryEmail} password=${canaryPass}`,
      url: '/api/orders',
    });

    const ctx = { projectRoot: project, studioOverride: { port, token: inst.token } };

    // 1. initialize & tools/list
    const initResp = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, ctx);
    assert.equal(initResp.result.serverInfo.name, 'open-view');

    const listResp = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx);
    assert.equal(listResp.result.tools.length, 19);
    for (const t of listResp.result.tools) {
      assert.equal(t.annotations?.readOnlyHint, true, `Tool ${t.name} must be readOnlyHint: true`);
    }

    // 2. Call all 9 tools and assert valid JSON + zero secret leaks
    for (const tool of MCP_TOOLS) {
      const resp = await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: `call-${tool.name}`, method: 'tools/call', params: { name: tool.name, arguments: {} } },
        ctx,
      );
      assert.equal(resp.result.isError, false, `Tool ${tool.name} failed: ${resp.result.content?.[0]?.text}`);
      const txt = resp.result.content[0].text;
      assert.ok(Buffer.byteLength(txt, 'utf8') <= 32 * 1024);
      assert.equal(txt.includes(canaryPass), false, `Canary password leaked in ${tool.name}`);
      assert.equal(txt.includes(canaryJwt), false, `Canary JWT leaked in ${tool.name}`);
      assert.equal(txt.includes(canaryBearer), false, `Canary Bearer leaked in ${tool.name}`);
      assert.equal(txt.includes(canaryEmail), false, `Canary email leaked in ${tool.name}`);
      JSON.parse(txt); // Must remain valid JSON after redaction!
    }

    // 3. Verify get_pinned_element returns source excerpt
    const pinResp = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'get_pinned_element', arguments: { contextLines: 4 } } },
      ctx,
    );
    const pinJson = JSON.parse(pinResp.result.content[0].text);
    assert.equal(pinJson.pinned.file, 'app/page.tsx');
    assert.ok(pinJson.sourceExcerpt.includes('mockOrders'));

    // 4. Verify stdio NDJSON & Content-Length transport framing
    const input = new PassThrough();
    const output = new PassThrough();
    let chunks = '';
    output.on('data', (c) => { chunks += c.toString('utf8'); });
    startMcpStdioServer({ projectRoot: project, studioOverride: { port, token: inst.token }, input, output });
    const reqJson = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
    input.write(`Content-Length: ${Buffer.byteLength(reqJson, 'utf8')}\r\n\r\n${reqJson}`);
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(chunks.includes('Content-Length:'));
    assert.ok(chunks.includes('get_provenance_findings'));

    // 5. Verify --inspect CLI helper + redaction
    const inspectOut = await runInspectCli({ projectRoot: project, topic: 'issues', asJson: true, studioOverride: { port, token: inst.token } });
    assert.equal(inspectOut.includes(canaryPass), false);
    assert.equal(inspectOut.includes(canaryJwt), false);
    const parsedInspect = JSON.parse(inspectOut);
    assert.equal(parsedInspect.studioRunning, true);
    assert.equal(parsedInspect.items.length, 1);

    // 5b. get_git_workspace + --inspect git (temp project is not a git repo)
    const gitResp = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 'git', method: 'tools/call', params: { name: 'get_git_workspace', arguments: {} } }, ctx);
    const gitData = JSON.parse(gitResp.result.content[0].text);
    assert.equal(gitData.studioRunning, true);
    assert.equal(typeof gitData.isGitRepo, 'boolean');
    assert.ok(Array.isArray(gitData.worktrees) && Array.isArray(gitData.branches));
    const gitText = await runInspectCli({ projectRoot: project, topic: 'git', studioOverride: { port, token: inst.token } });
    assert.match(gitText, /Open View Inspect \(git\)/);

    // 6. Verify AI Context Markdown redaction & 8KB cap
    const md = buildAiContextMarkdown({
      projectName: 'demo',
      route: '/orders',
      focus: { fileKey: 'app/page.tsx', line: 10, tag: '<button>', handler: `password=${canaryPass}` },
      execPath: [{ kind: 'ui', label: 'click', fileKey: 'app/page.tsx', line: 10 }],
      issues: [{ severity: 'error', title: `Bearer failed ${canaryBearer}`, detail: `${canaryJwt} ${canaryEmail} 010-1234-5678` }],
      transactions: [],
      raceAlerts: [],
      provenanceAlerts: [],
    });
    assert.ok(Buffer.byteLength(md, 'utf8') <= 8192);
    assert.equal(md.includes(canaryPass), false);
    assert.equal(md.includes(canaryJwt), false);
    assert.equal(md.includes(canaryBearer), false);
    assert.equal(md.includes(canaryEmail), false);
    assert.equal(md.includes('010-1234-5678'), false);

    // 7. Verify `scripts/launch.mjs --inspect provenance --project <dir> --json` offline static fallback
    const cliResult = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.join(repoRoot, 'scripts', 'launch.mjs'), '--inspect', 'provenance', '--project', project, '--json'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err }));
    });
    assert.equal(cliResult.code, 0, `launch.mjs --inspect failed: ${cliResult.err}`);
    const cliJson = JSON.parse(cliResult.out);
    assert.equal(cliJson.disclaimer, PROVENANCE_DISCLAIMER);
    assert.ok(cliJson.items.some((i) => i.kind === 'fallback-catch-candidate'));
  } finally {
    await inst.close();
    await fs.rm(project, { recursive: true, force: true });
  }
});

async function makeFlowProject() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-flow-mcp-'));
  for (const sub of ['admin', 'login', 'orphan-debug']) await fs.mkdir(path.join(dir, 'app', sub), { recursive: true });
  await fs.writeFile(path.join(dir, 'app', 'page.tsx'), 'export default function Home() { return <nav><Link href="/admin">Admin</Link><Link href="/login">Login</Link><Link href="/missing">Gone</Link></nav>; }\n');
  await fs.writeFile(path.join(dir, 'app', 'login', 'page.tsx'), 'export default function Login() { return <a href="/">Home</a>; }\n');
  await fs.writeFile(path.join(dir, 'app', 'admin', 'page.tsx'), 'export default async function Admin() { const s = await auth(); if (s?.role !== "admin") redirect("/login"); return <a href="/">Home</a>; }\n');
  await fs.writeFile(path.join(dir, 'app', 'orphan-debug', 'page.tsx'), 'export default function Debug() { return <div>debug</div>; }\n');
  return dir;
}

test('Flow/live MCP tools: static fallback when Studio is stopped', async () => {
  const project = await makeFlowProject();
  try {
    const flow = await callOpenViewTool('get_page_flow', {}, { projectRoot: project });
    assert.equal(flow.studioRunning, false);
    assert.equal(flow.basis, 'STATIC');
    assert.ok(flow.counts.pages >= 4);
    assert.ok(flow.pages.every((p) => typeof p.hasThumbnail === 'boolean' && !('html' in p) && !('sketch' in p)));
    assert.ok(flow.roles.includes('admin'));

    const findings = await callOpenViewTool('get_flow_findings', {}, { projectRoot: project });
    const kinds = findings.items.map((f) => f.kind);
    assert.ok(kinds.includes('orphan'), JSON.stringify(kinds));
    assert.ok(kinds.includes('broken-target'), JSON.stringify(kinds));
    assert.ok(findings.summary.some((s) => s.kind === 'orphan' && s.count >= 1));
    const orphan = findings.items.find((f) => f.kind === 'orphan');
    assert.ok(orphan.pages.includes('/orphan-debug'));
    assert.match(orphan.evidence[0].file, /orphan-debug/);
    const onlyBroken = await callOpenViewTool('get_flow_findings', { kind: 'broken-target' }, { projectRoot: project });
    assert.ok(onlyBroken.items.every((f) => f.kind === 'broken-target'));

    const access = await callOpenViewTool('get_page_access', { page: '/admin', lens: 'anon' }, { projectRoot: project });
    assert.equal(access.found, true);
    assert.equal(access.access.level, 'role');
    assert.deepEqual(access.access.roles, ['admin']);
    assert.match(access.access.evidence[0].at, /^app\/admin\/page\.tsx:\d+$/);
    assert.equal(access.lensStatus, 'blocked');
    const asAdmin = await callOpenViewTool('get_page_access', { page: '/admin', lens: 'role:admin' }, { projectRoot: project });
    assert.equal(asAdmin.lensStatus, 'accessible');
    const missing = await callOpenViewTool('get_page_access', { page: '/nope' }, { projectRoot: project });
    assert.equal(missing.found, false);
    assert.ok(missing.candidates.includes('/admin'));

    const live = await callOpenViewTool('get_live_activity', {}, { projectRoot: project });
    assert.equal(live.studioRunning, false);
    assert.equal(live.running, false);
    assert.equal(live.live, null);
    const watches = await callOpenViewTool('get_live_watches', {}, { projectRoot: project });
    assert.equal(watches.studioRunning, false);
    assert.deepEqual(watches.watches, []);

    // CLI topics (static)
    const flowText = await runInspectCli({ projectRoot: project, topic: 'flow' });
    assert.match(flowText, /Pages: \d+ · Hubs: \d+ · Edges: \d+/);
    assert.match(flowText, /Roles: admin/);
    const issuesText = await runInspectCli({ projectRoot: project, topic: 'flow-issues' });
    assert.match(issuesText, /orphan \/orphan-debug \(app\/orphan-debug\/page\.tsx:1\)/);
    const accessText = await runInspectCli({ projectRoot: project, topic: 'access', args: { page: '/admin', lens: 'anon' } });
    assert.match(accessText, /Access: role roles=admin .*lens\(anon\)=blocked/);
    assert.match(accessText, /at app\/admin\/page\.tsx:\d+/);
    const liveText = await runInspectCli({ projectRoot: project, topic: 'live' });
    assert.match(liveText, /not running/);
    const flowJson = JSON.parse(await runInspectCli({ projectRoot: project, topic: 'flow', asJson: true }));
    assert.equal(flowJson.studioRunning, false);

    const cli = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'launch.mjs'), '--inspect', 'access', '--route', '/admin', '--lens', 'anon', '--project', project, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err }));
    });
    assert.equal(cli.code, 0, cli.err);
    const cliJson = JSON.parse(cli.out);
    assert.equal(cliJson.page.pattern, '/admin');
    assert.equal(cliJson.lensStatus, 'blocked');
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
});

test('Flow/live MCP tools against a running Studio: live activity, watches, redaction, 32KB cap', async () => {
  const project = await makeFlowProject();
  const inst = createServer({ project, port: 0, watch: false });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const port = inst.server.address().port;
  const ctx = { projectRoot: project, studioOverride: { port, token: inst.token } };
  try {
    inst.traceHub.recordPageSnapshot({ route: '/', html: '<div>SNAPSHOT_HTML_MARKER</div>', viewport: { w: 800, h: 600 } });
    for (let i = 1; i <= 5; i++) {
      inst.traceHub.recordLiveDigest({
        seq: i,
        fps: 59.5,
        level: 0,
        frameMs: { avg: 16.7, p95: 18 },
        sources: [{ id: 'raf:1', type: 'raf', label: 'gameLoop', hz: 60, ms: 1.2 }],
        fns: [
          { id: 'src/game.js:10', file: 'src/game.js', line: 10, endLine: 30, name: 'tick', calls: 60, mode: 'counted' },
          { id: 'src/game.js:40', file: 'src/game.js', line: 40, endLine: 50, name: 'spawn', calls: 1, mode: 'counted' },
        ],
        watches: {
          waveTimeLeft: 30 - i,
          gold: 100 + i * 10,
          enemies: [{ id: 'e1', type: 'grunt', hp: 10 - i, maxHp: 10, x: i * 5, y: 20, progress: i / 10 }],
          profile: { email: 'player@secret.test', token: 'Bearer abcdefghijk123' },
          big: 'x'.repeat(4000),
        },
        events: [{ id: `rt-ev-${i}`, name: 'damage', t: i, data: { amount: 2 }, cause: 'rt-ev-0' }],
      });
    }
    inst.traceHub.recordFlowLog({ tag: 'NAV', cls: 'NAV', msg: 'navigated to /admin', route: '/admin' });

    const live = await callOpenViewTool('get_live_activity', { top: 5 }, ctx);
    assert.equal(live.studioRunning, true);
    assert.equal(live.running, true);
    assert.equal(live.live.fps, 59.5);
    assert.equal(live.sources[0].label, 'gameLoop');
    assert.equal(live.fns[0].name, 'tick');
    assert.equal(live.fns[0].file, 'src/game.js');
    assert.ok(live.fns[0].calls >= 60);
    assert.ok(live.events.some((e) => e.name === 'damage' && e.cause === 'rt-ev-0'));
    assert.ok(live.logs.some((l) => l.route === '/admin'));

    const watches = await callOpenViewTool('get_live_watches', {}, ctx);
    const byName = Object.fromEntries(watches.watches.map((w) => [w.name, w]));
    assert.equal(byName.waveTimeLeft.value, 25);
    assert.equal(byName.waveTimeLeft.shape.kind, 'timer');
    assert.equal(byName.gold.shape.kind, 'counter');
    assert.equal(byName.enemies.shape.kind, 'entity-map');
    const one = await callOpenViewTool('get_live_watches', { name: 'gold' }, ctx);
    assert.deepEqual(one.watches.map((w) => w.name), ['gold']);

    for (const tool of ['get_page_flow', 'get_flow_findings', 'get_page_access', 'get_live_activity', 'get_live_watches']) {
      const resp = await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: tool, method: 'tools/call', params: { name: tool, arguments: tool === 'get_page_access' ? { page: '/admin' } : {} } },
        ctx,
      );
      assert.equal(resp.result.isError, false, tool);
      const txt = resp.result.content[0].text;
      assert.ok(Buffer.byteLength(txt, 'utf8') <= 32 * 1024, tool);
      assert.equal(txt.includes('player@secret.test'), false, tool);
      assert.equal(txt.includes('abcdefghijk123'), false, tool);
      assert.equal(txt.includes('SNAPSHOT_HTML_MARKER'), false, tool);
      const json = JSON.parse(txt);
      assert.equal(json.studioRunning, true, tool);
    }
    const flow = await callOpenViewTool('get_page_flow', { lens: 'anon' }, ctx);
    assert.equal(flow.basis, 'STATIC+OBSERVED');
    assert.equal(flow.pages.find((p) => p.pattern === '/admin').lensStatus, 'blocked');

    const liveText = await runInspectCli({ projectRoot: project, topic: 'live', studioOverride: ctx.studioOverride });
    assert.match(liveText, /FPS: 59\.5 · Throttle: L0/);
    assert.match(liveText, /fn tick \d+ calls \(src\/game\.js:10\)/);
    const watchText = await runInspectCli({ projectRoot: project, topic: 'watches', studioOverride: ctx.studioOverride });
    assert.match(watchText, /waveTimeLeft \[timer\] = 25/);
    assert.equal(watchText.includes('player@secret.test'), false);
  } finally {
    await inst.close();
    await fs.rm(project, { recursive: true, force: true });
  }
});
