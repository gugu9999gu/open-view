import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from '../server.mjs';
import { MCP_TOOLS, handleJsonRpcMessage, callOpenViewTool } from '../lib/mcp-stdio.mjs';
import { runInspectCli } from '../lib/inspect-cli.mjs';
import { parseAndroidWebViewSockets, parseFlutterDebugUri, queryFlutterVmService } from '../lib/mobile-vm.mjs';
import { createFakeRunner } from './helpers/fake-runner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_ANDROID = path.join(ROOT, 'examples', 'mobile-demo', 'android');
const DEMO_FLUTTER = path.join(ROOT, 'examples', 'mobile-demo', 'flutter');

test('Phase M3: MCP exposes 19 read-only tools including 4 mobile tools, static fallback works, and secrets are redacted', async () => {
  assert.equal(MCP_TOOLS.length, 19);
  for (const tool of MCP_TOOLS) {
    assert.equal(tool.annotations?.readOnlyHint, true);
  }

  // Static fallback when Studio is not running: get_mobile_status returns STATIC detection
  const staticStatus = await callOpenViewTool('get_mobile_status', {}, { projectRoot: DEMO_FLUTTER, studioOverride: null });
  assert.equal(staticStatus.studioRunning, false);
  assert.equal(staticStatus.basis, 'STATIC');
  assert.equal(staticStatus.detection.primary, 'flutter');

  // Live Studio with fake Android device
  const xml = '<hierarchy><node class="android.widget.Button" resource-id="com.example.ovdemo:id/pay_now_btn" text="Pay Now" bounds="[0,0][200,80]" clickable="true"/></hierarchy>';
  const runner = createFakeRunner({
    'adb devices -l': { stdout: 'List of devices attached\nemulator-5554 device model:Pixel_8\n' },
    'adb -s emulator-5554 shell wm size': { stdout: 'Physical size: 1080x2400\n' },
    'adb -s emulator-5554 exec-out uiautomator dump /dev/tty': { stdout: xml },
  });
  const inst = createServer({
    project: DEMO_ANDROID,
    port: 0,
    watch: false,
    mobile: { runner, tools: { adb: '/fake/adb', xcrun: null, flutter: null } },
  });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const { port } = inst.server.address();
  const ctx = { projectRoot: DEMO_ANDROID, studioOverride: { port, token: inst.token } };

  try {
    inst.traceHub.recordMobileLog({
      channel: 'LOGCAT',
      level: 'error',
      tag: 'Auth',
      message: 'Failed login token=super-secret-mobile-token email=dev@example.com',
    });

    const stResp = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_mobile_status', arguments: {} } }, ctx);
    const stJson = JSON.parse(stResp.result.content[0].text);
    assert.equal(stJson.studioRunning, true);
    assert.equal(stJson.devices[0].id, 'emulator-5554');

    const treeResp = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_mobile_ui_tree', arguments: { onlyMatched: true, limit: 10 } } }, ctx);
    const treeJson = JSON.parse(treeResp.result.content[0].text);
    assert.equal(treeJson.available, true);
    assert.equal(treeJson.nodes.length, 1);
    assert.equal(treeJson.nodes[0].match.confidence, 'id');

    const logResp = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_mobile_logs', arguments: { level: 'error', limit: 10 } } }, ctx);
    const logTxt = logResp.result.content[0].text;
    assert.ok(!logTxt.includes('super-secret-mobile-token'));
    assert.ok(!logTxt.includes('dev@example.com'));

    // Inspect CLI mobile topics
    const cliMobile = await runInspectCli({ projectRoot: DEMO_ANDROID, topic: 'mobile', asJson: true, studioOverride: ctx.studioOverride });
    assert.equal(JSON.parse(cliMobile).detection.primary, 'android-native');

    const cliDevices = await runInspectCli({ projectRoot: DEMO_ANDROID, topic: 'devices', asJson: false, studioOverride: ctx.studioOverride });
    assert.ok(cliDevices.includes('emulator-5554'));

    const cliScreen = await runInspectCli({ projectRoot: DEMO_ANDROID, topic: 'screen', asJson: false, studioOverride: ctx.studioOverride });
    assert.ok(cliScreen.includes('activity_main.xml'));

    const cliLogs = await runInspectCli({ projectRoot: DEMO_ANDROID, topic: 'mobile-logs', asJson: false, studioOverride: ctx.studioOverride });
    assert.ok(cliLogs.includes('LOGCAT'));
  } finally {
    await inst.close();
  }
});

test('Phase M3: mobile-vm parses WebView unix sockets, Flutter debug URIs, blocks non-loopback SSRF, and queries mock VM Service', async () => {
  const procUnix = [
    '00000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4321',
    '00000000: 00000002 00000000 00010000 0001 01 12346 @chrome_devtools_remote',
    '00000000: 00000002 00000000 00010000 0001 01 12347 @unrelated_socket',
  ].join('\n');
  const sockets = parseAndroidWebViewSockets(procUnix);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].abstractArg, 'localabstract:webview_devtools_remote_4321');
  assert.equal(sockets[0].pid, 4321);

  assert.equal(
    parseFlutterDebugUri('[{"event":"app.debugPort","params":{"wsUri":"ws://127.0.0.1:51234/abc=/ws"}}]'),
    'ws://127.0.0.1:51234/abc=/ws',
  );
  // Reject non-loopback remote wsUri
  assert.equal(
    parseFlutterDebugUri('[{"event":"app.debugPort","params":{"wsUri":"ws://evil.example:51234/ws"}}]'),
    null,
  );
  await assert.rejects(() => queryFlutterVmService('ws://evil.example:51234/ws'), /loopback/i);

  // Mock loopback WebSocket client
  class FakeWs {
    constructor() {
      this._listeners = {};
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      (this._listeners[type] ||= []).push(fn);
    }
    _emit(type, ev) {
      for (const fn of this._listeners[type] || []) fn(ev);
    }
    send(raw) {
      const req = JSON.parse(raw);
      if (req.method === 'getVM') {
        queueMicrotask(() => this._emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { version: '3.5.0', isolates: [{ id: 'isolates/1' }] } }) }));
      } else {
        queueMicrotask(() => this._emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { description: 'OrdersScreen' } }) }));
      }
    }
    close() {}
  }

  const vmRes = await queryFlutterVmService('ws://127.0.0.1:51234/abc=/ws', { WebSocketImpl: FakeWs });
  assert.equal(vmRes.basis, 'OBSERVED');
  assert.equal(vmRes.vmVersion, '3.5.0');
  assert.equal(vmRes.widgetTree.description, 'OrdersScreen');
});
