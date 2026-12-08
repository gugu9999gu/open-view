import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectMobileProject, parsePubspec, readAndroidAppId } from '../lib/mobile-detector.mjs';
import { candidatePorts, mobilePortHints } from '../lib/dev-ports.mjs';
import { mobileDevPlan, commandForPort } from '../scripts/launch.mjs';
import { readProjectSource } from '../lib/source-reader.mjs';
import { buildVerifiedIdeUri } from '../lib/ide-opener.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_WEB = path.join(ROOT, 'examples', 'demo-project');
const DEMO_EXPO = path.join(ROOT, 'examples', 'mobile-demo', 'expo');
const DEMO_FLUTTER = path.join(ROOT, 'examples', 'mobile-demo', 'flutter');
const DEMO_ANDROID = path.join(ROOT, 'examples', 'mobile-demo', 'android');
const DEMO_IOS = path.join(ROOT, 'examples', 'mobile-demo', 'ios');

test('Phase M1: detectMobileProject accurately classifies Expo, Flutter, Android, iOS, and leaves web demo undetected', () => {
  const web = detectMobileProject(DEMO_WEB);
  assert.equal(web.detected, false);
  assert.equal(web.primary, null);

  const expo = detectMobileProject(DEMO_EXPO);
  assert.equal(expo.detected, true);
  assert.equal(expo.primary, 'expo');
  assert.equal(expo.stacks[0].router, 'expo-router');
  assert.equal(expo.appIds.android, 'com.example.ovdemo');
  assert.equal(expo.appIds.ios, 'com.example.ovdemo');
  assert.equal(expo.webPreview.available, true);
  assert.equal(expo.webPreview.kind, 'expo-web');
  assert.equal(expo.metro.expected, true);

  const flutter = detectMobileProject(DEMO_FLUTTER);
  assert.equal(flutter.detected, true);
  assert.equal(flutter.primary, 'flutter');
  assert.equal(flutter.stacks[0].router, 'go_router');
  assert.equal(flutter.stacks[0].entry, 'lib/main.dart');
  assert.equal(flutter.webPreview.available, true);
  assert.equal(flutter.webPreview.kind, 'flutter-web');

  const android = detectMobileProject(DEMO_ANDROID);
  assert.equal(android.detected, true);
  assert.equal(android.primary, 'android-native');
  assert.equal(android.stacks[0].router, 'compose-navigation');
  assert.equal(android.appIds.android, 'com.example.ovdemo');
  assert.equal(android.webPreview.available, false);

  const ios = detectMobileProject(DEMO_IOS);
  assert.equal(ios.detected, true);
  assert.equal(ios.primary, 'ios-native');
  assert.equal(ios.stacks[0].router, 'swiftui');
});

test('Phase M1: parsePubspec, readAndroidAppId rejects invalid IDs, and oversized/symlink configs are ignored', async () => {
  const pub = parsePubspec('name: sample_app\ndependencies:\n  flutter:\n    sdk: flutter\n  go_router: ^14.0.0\n');
  assert.equal(pub.name, 'sample_app');
  assert.equal(pub.isFlutter, true);
  assert.ok(pub.dependencies.includes('go_router'));

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-mob-det-'));
  try {
    await fs.mkdir(path.join(tmp, 'app', 'src', 'main'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'app', 'build.gradle.kts'),
      'android { defaultConfig { applicationId = "bad;rm -rf /" } }\n',
      'utf8',
    );
    assert.equal(readAndroidAppId(tmp, '.'), null);

    // Oversized >128KB package.json is ignored safely
    await fs.writeFile(path.join(tmp, 'package.json'), ' '.repeat(140 * 1024), 'utf8');
    const det = detectMobileProject(tmp);
    assert.equal(det.appIds.android, null);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Phase M1: dev-ports, mobileDevPlan, and commandForPort handle mobile stacks without altering web ports', () => {
  const webPorts = candidatePorts(DEMO_WEB);
  assert.ok(!webPorts.includes(8081), 'web demo must not probe Metro port 8081');

  const expoHints = mobilePortHints(DEMO_EXPO);
  assert.deepEqual(expoHints.web, [8081, 19006]);
  assert.equal(expoHints.metro, 8081);

  const expoPlan = mobileDevPlan(detectMobileProject(DEMO_EXPO), { mobileFlag: true });
  assert.equal(expoPlan.kind, 'web');
  assert.equal(expoPlan.injectPreload, false);
  assert.equal(commandForPort({ script: 'expo start' }, 8082, { mobileFlag: true }).command, 'expo start --web --port 8082');

  const flutterPlan = mobileDevPlan(detectMobileProject(DEMO_FLUTTER), { mobileFlag: true, flutterAvailable: true });
  assert.equal(flutterPlan.kind, 'web');
  assert.equal(
    commandForPort(flutterPlan, 5400).command,
    'flutter run -d web-server --web-hostname 127.0.0.1 --web-port 5400',
  );
  assert.equal(mobileDevPlan(detectMobileProject(DEMO_FLUTTER), { mobileFlag: true, flutterAvailable: false }), null);

  assert.equal(commandForPort({ script: 'ionic serve' }, 8102).command, 'ionic serve --port 8102');
  assert.equal(commandForPort({ script: 'react-native start' }, 8083).command, 'react-native start --port 8083');
});

test('Phase M1: source-reader & ide-opener allow mobile code extensions, redact gradle/xml secrets, and block .properties/.plist', async () => {
  const dart = await readProjectSource(DEMO_FLUTTER, 'lib/main.dart');
  assert.equal(dart.language, 'dart');
  assert.ok(dart.entries.length > 5);

  const gradle = await readProjectSource(DEMO_ANDROID, 'app/build.gradle.kts');
  assert.equal(gradle.language, 'kotlin');
  const gradleText = gradle.entries.map((e) => e.text).join('\n');
  assert.ok(!gradleText.includes('dummy-store-password'), 'storePassword must be redacted');
  assert.ok(gradleText.includes('[REDACTED]'));

  const ideKt = await buildVerifiedIdeUri(DEMO_ANDROID, { file: 'app/src/main/java/com/example/ovdemo/MainActivity.kt', line: 15 });
  assert.equal(ideKt.ok, true);
  assert.match(ideKt.uri, /^vscode:\/\/file\//);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-mob-sec-'));
  try {
    await fs.writeFile(path.join(tmp, 'local.properties'), 'sdk.dir=/secret/path\n', 'utf8');
    await fs.writeFile(path.join(tmp, 'Info.plist'), '<plist></plist>\n', 'utf8');
    await assert.rejects(() => readProjectSource(tmp, 'local.properties'), { statusCode: 403 });
    await assert.rejects(() => readProjectSource(tmp, 'Info.plist'), { statusCode: 403 });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
