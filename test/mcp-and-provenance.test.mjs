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
import { MCP_TOOLS, handleJsonRpcMessage, startMcpStdioServer } from '../lib/mcp-stdio.mjs';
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
    assert.equal(listResp.result.tools.length, 9);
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
