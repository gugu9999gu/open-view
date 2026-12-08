import test from 'node:test';
import assert from 'node:assert/strict';

import {
  locateTool,
  parseAdbDevices,
  parseSimctlDevices,
  parseUiAutomatorXml,
  matchUiNodesToSource,
  redactLogLine,
  createMobileBridge,
} from '../lib/mobile-devices.mjs';
import { createFakeRunner, createFakePng } from './helpers/fake-runner.mjs';

test('Phase M2: parseAdbDevices & parseSimctlDevices classify emulator, usb, offline, unauthorized, tcp, and booted iOS sim', () => {
  const adbOut = [
    'List of devices attached',
    'emulator-5554          device product:sdk_gphone64 model:Pixel_8 device:emu64x transport_id:1',
    'R5CT123456A            unauthorized usb:1-1 transport_id:2',
    'ABC999                 offline transport_id:3',
    '192.168.1.55:5555      device model:WirelessPhone transport_id:4',
  ].join('\n');
  const devs = parseAdbDevices(adbOut);
  assert.equal(devs.length, 4);
  assert.equal(devs[0].kind, 'emulator');
  assert.equal(devs[0].controllable, true);
  assert.equal(devs[1].state, 'unauthorized');
  assert.equal(devs[1].controllable, false);
  assert.equal(devs[2].state, 'offline');
  assert.equal(devs[2].controllable, false);
  assert.equal(devs[3].transport, 'tcp');
  assert.equal(devs[3].controllable, false);

  const simOut = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
        { udid: '11111111-2222-3333-4444-555555555555', name: 'iPhone 16', state: 'Booted' },
        { udid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', name: 'iPhone 15', state: 'Shutdown' },
      ],
    },
  });
  const sims = parseSimctlDevices(simOut);
  assert.equal(sims.length, 1);
  assert.equal(sims[0].platform, 'ios');
  assert.equal(sims[0].capabilities.screen, true);
  assert.equal(sims[0].capabilities.input, false);
  assert.equal(sims[0].capabilities.uiTree, false);
});

test('Phase M2: parseUiAutomatorXml blanks password text, redacts PII, enforces maxNodes, and matches 3 tiers to source', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <hierarchy>
    <node class="android.widget.EditText" resource-id="com.example.ovdemo:id/pw_field" text="superSecret123" password="true" bounds="[0,0][500,100]" clickable="true" />
    <node class="android.widget.Button" resource-id="com.example.ovdemo:id/pay_now_btn" text="Pay Now" content-desc="Submit Payment" bounds="[10,200][400,320]" clickable="true" />
    <node class="android.widget.TextView" resource-id="" text="Contact user@example.com" content-desc="Support Label" bounds="[10,330][400,400]" clickable="false" />
  </hierarchy>`;
  const parsed = parseUiAutomatorXml(xml, { maxNodes: 1500 });
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.nodes.length, 3);
  assert.equal(parsed.nodes[0].text, '');
  assert.equal(parsed.nodes[0].password, true);
  assert.ok(!parsed.nodes[2].text.includes('user@example.com'));

  const trunc = parseUiAutomatorXml(xml, { maxNodes: 2 });
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.nodes.length, 2);

  const graph = {
    uiElements: {
      'app/res/layout/activity_main.xml': [
        { tag: 'Button', testId: 'pay_now_btn', ariaLabel: 'Submit Payment', text: 'Pay Now', line: 4, handlers: [{ event: 'android:onClick', targetName: 'handlePayNow' }] },
      ],
      'app/Support.kt': [
        { tag: 'Text', testId: null, ariaLabel: 'Support Label', text: 'Help', line: 12, handlers: [] },
      ],
    },
  };
  const matched = matchUiNodesToSource(parsed.nodes, graph, { appId: 'com.example.ovdemo' });
  assert.equal(matched[1].match.basis, 'STATIC');
  assert.equal(matched[1].match.confidence, 'id');
  assert.equal(matched[1].match.file, 'app/res/layout/activity_main.xml');
  assert.equal(matched[2].match.confidence, 'label');
  assert.equal(matched[2].match.file, 'app/Support.kt');
});

test('Phase M2: command injection, out-of-bounds tap, invalid key, rate limiting, and log redaction are enforced strictly', async () => {
  let fakeNow = 10_000;
  const png = createFakePng(1080, 2400);
  const runner = createFakeRunner({
    'adb devices -l': { stdout: 'List of devices attached\nemulator-5554 device model:Pixel_8\n' },
    'adb -s emulator-5554 shell wm size': { stdout: 'Physical size: 1080x2400\n' },
    'adb -s emulator-5554 exec-out screencap -p': { stdout: png },
    'adb -s emulator-5554 shell input tap 100 200': { stdout: '' },
    'adb -s emulator-5554 shell input text hello%sworld': { stdout: '' },
    'adb -s emulator-5554 shell pidof com.example.ovdemo': { stdout: '4321\n' },
  });
  const logs = [];
  const bridge = createMobileBridge({
    detection: { appIds: { android: 'com.example.ovdemo' } },
    runner,
    tools: { adb: '/fake/adb', xcrun: null, flutter: null },
    now: () => fakeNow,
    onLog: (item) => logs.push(item),
  });

  // Malicious deviceId -> ZERO runner calls
  await assert.rejects(() => bridge.sendInput('a;rm -rf /', { type: 'tap', x: 1, y: 1 }), { code: 'INVALID_DEVICE' });
  assert.equal(runner.calls.length, 0);

  // Prime device list & screen size
  await bridge.listDevices();
  const baseCalls = runner.calls.length;

  // Shell injection in text -> rejected before calling runner
  await assert.rejects(() => bridge.sendInput('emulator-5554', { type: 'text', text: '$(id)' }), { code: 'TEXT_UNSUPPORTED' });
  await assert.rejects(() => bridge.sendInput('emulator-5554', { type: 'text', text: '한글' }), { code: 'TEXT_UNSUPPORTED' });
  // Out-of-bounds coordinates -> rejected
  await assert.rejects(() => bridge.sendInput('emulator-5554', { type: 'tap', x: 9999, y: 10 }), { code: 'INPUT_UNSUPPORTED' });
  // Non-whitelisted key -> rejected
  await assert.rejects(() => bridge.sendInput('emulator-5554', { type: 'key', key: 'power_reboot' }), { code: 'INPUT_UNSUPPORTED' });
  // Only wm size was called once, zero input calls
  assert.ok(runner.calls.slice(baseCalls).every((c) => !c.args.includes('input')));

  // Valid ASCII text replaces space with %s
  const textRes = await bridge.sendInput('emulator-5554', { type: 'text', text: 'hello world' });
  assert.equal(textRes.ok, true);
  assert.equal(textRes.length, 11);

  // Rate limit: 10 taps/sec max, 11th throws RATE_LIMITED (advance clock to fresh 1s window)
  fakeNow += 1500;
  for (let i = 0; i < 10; i++) {
    await bridge.sendInput('emulator-5554', { type: 'tap', x: 100, y: 200 });
  }
  await assert.rejects(() => bridge.sendInput('emulator-5554', { type: 'tap', x: 100, y: 200 }), { code: 'RATE_LIMITED' });

  // Screen capture min interval (250ms cache)
  const s1 = await bridge.getScreen('emulator-5554');
  const s2 = await bridge.getScreen('emulator-5554');
  assert.equal(s1.etag, s2.etag);
  assert.equal(runner.calls.filter((c) => c.args.includes('screencap')).length, 1);

  // Log stream redaction & 60 lines/sec cap
  await bridge.startLogStream('emulator-5554', { scope: 'app' });
  const proc = runner.spawns[0].proc;
  for (let i = 0; i < 70; i++) {
    proc.emitLine(`12-08 11:20:00.123  4321  4321 I AppTag: token=secret_abc_${i} user@example.com`);
  }
  assert.equal(logs.length, 60);
  assert.equal(bridge.getLogStatus().dropped, 10);
  assert.ok(!logs[0].message.includes('secret_abc_0'));
  assert.ok(!logs[0].message.includes('user@example.com'));

  // locateTool with empty env returns null
  assert.equal(locateTool('adb', { env: {}, platform: 'linux' }), null);
  assert.equal(locateTool('xcrun', { env: {}, platform: 'win32' }), null);

  // redactLogLine caps at 400 chars
  assert.ok(redactLogLine('Bearer abcdef123456 ' + 'x'.repeat(500)).length <= 401);

  await bridge.close();
});
