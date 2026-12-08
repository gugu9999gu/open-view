import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { scanProject } from '../lib/scanner.mjs';
import {
  expoRouterPattern,
  scanDartSource,
  scanKotlinSource,
  scanSwiftSource,
  scanAndroidManifest,
  scanAndroidLayoutXml,
  scanMobileSources,
  mergeMobileIntoGraph,
} from '../lib/mobile-scanner.mjs';
import { detectMobileProject } from '../lib/mobile-detector.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_WEB = path.join(ROOT, 'examples', 'demo-project');
const DEMO_EXPO = path.join(ROOT, 'examples', 'mobile-demo', 'expo');
const DEMO_FLUTTER = path.join(ROOT, 'examples', 'mobile-demo', 'flutter');
const DEMO_ANDROID = path.join(ROOT, 'examples', 'mobile-demo', 'android');
const DEMO_IOS = path.join(ROOT, 'examples', 'mobile-demo', 'ios');

test('Phase M1: expoRouterPattern maps Expo Router paths and skips layout/special files', () => {
  assert.equal(expoRouterPattern('app/index.tsx'), '/');
  assert.equal(expoRouterPattern('app/(tabs)/orders/[id].tsx'), '/orders/[id]');
  assert.equal(expoRouterPattern('src/app/(auth)/login.tsx'), '/login');
  assert.equal(expoRouterPattern('app/_layout.tsx'), null);
  assert.equal(expoRouterPattern('app/+not-found.tsx'), null);
  assert.equal(expoRouterPattern('app/+html.tsx'), null);
  assert.equal(expoRouterPattern('components/Button.tsx'), null);
});

test('Phase M1: heuristic Dart/Kotlin/Swift/XML scanners extract screens, UI elements, APIs, envRefs and ignore comments', () => {
  const dartSample = `
    // class FakeCommentScreen extends StatelessWidget {}
    /* GoRoute(path: '/commented') */
    class ProfileScreen extends StatefulWidget {
      final keyVal = String.fromEnvironment('PROFILE_API_URL');
      void onSave() {
        http.post(Uri.parse('/api/profile'));
        setState(() {});
      }
      Widget build() => ElevatedButton(key: const Key('save_profile'), onPressed: onSave, child: const Text('Save'));
    }
  `;
  const dart = scanDartSource(dartSample, 'lib/profile.dart');
  assert.deepEqual(dart.screens.map((s) => s.name), ['ProfileScreen']);
  assert.equal(dart.routes.length, 0);
  assert.equal(dart.uiElements[0].testId, 'save_profile');
  assert.equal(dart.uiElements[0].text, 'Save');
  assert.equal(dart.apiCalls[0].method, 'POST');
  assert.equal(dart.envRefs[0].key, 'PROFILE_API_URL');

  const ktSample = `
    // @Composable fun CommentedScreen() {}
    @Composable
    fun CheckoutScreen() {
      val token = BuildConfig.STRIPE_PUB_KEY
      composable("checkout/{id}") {}
      Button(modifier = Modifier.testTag("pay_btn"), onClick = { pay() }) { Text("Pay") }
    }
  `;
  const kt = scanKotlinSource(ktSample, 'app/CheckoutScreen.kt');
  assert.deepEqual(kt.screens.map((s) => s.name), ['CheckoutScreen']);
  assert.equal(kt.routes[0].route, '/checkout/{id}');
  assert.equal(kt.uiElements[0].testId, 'pay_btn');
  assert.equal(kt.envRefs[0].key, 'STRIPE_PUB_KEY');

  const swiftSample = `
    // struct IgnoredView: View {}
    struct SettingsView: View {
      @State private var enabled = false
      let env = ProcessInfo.processInfo.environment["API_HOST"]
      var body: some View {
        Button("Save Settings", action: { saveAll() }).accessibilityIdentifier("save_settings_btn")
      }
    }
  `;
  const sw = scanSwiftSource(swiftSample, 'Sources/SettingsView.swift');
  assert.deepEqual(sw.screens.map((s) => s.name), ['SettingsView']);
  assert.equal(sw.uiElements[0].testId, 'save_settings_btn');
  assert.equal(sw.envRefs[0].key, 'API_HOST');

  const manifest = scanAndroidManifest('<!-- <activity android:name=".Ghost"/> --><activity android:name=".MainActivity"/>', 'AndroidManifest.xml');
  assert.deepEqual(manifest.screens.map((s) => s.name), ['MainActivity']);

  const layout = scanAndroidLayoutXml('<Button android:id="@+id/ok_btn" android:text="OK" android:onClick="onOk"/>', 'res/layout/main.xml');
  assert.equal(layout.uiElements[0].testId, 'ok_btn');
  assert.equal(layout.uiElements[0].handlers[0].targetName, 'onOk');
});

test('Phase M1: scanProject on Expo, Flutter, Android, iOS fixtures produces routes/screens/uiElements and keeps web demo unchanged', async () => {
  const webGraph = await scanProject(DEMO_WEB);
  assert.equal(webGraph.mobile.detected, false);
  assert.equal(webGraph.nodes.filter((n) => n.kind === 'screen').length, 0);

  const expoGraph = await scanProject(DEMO_EXPO);
  assert.equal(expoGraph.mobile.primary, 'expo');
  const expoRoutes = expoGraph.nodes.filter((n) => n.kind === 'route').map((n) => n.label).sort();
  assert.deepEqual(expoRoutes, ['/', '/orders/[id]']);
  const homeUi = expoGraph.uiElements['app/index.tsx'] || [];
  assert.ok(homeUi.some((u) => u.tag === 'Pressable' && u.testId === 'increment-btn' && u.ariaLabel === 'Increment Counter'));

  const flutterGraph = await scanProject(DEMO_FLUTTER);
  assert.equal(flutterGraph.mobile.primary, 'flutter');
  assert.ok(flutterGraph.nodes.some((n) => n.kind === 'screen' && n.label === 'OrdersScreen'));
  assert.ok(flutterGraph.nodes.some((n) => n.kind === 'route' && n.label === '/orders/:id'));
  assert.ok((flutterGraph.uiElements['lib/main.dart'] || []).some((u) => u.testId === 'refresh_orders_btn'));
  assert.ok(flutterGraph.envRefs.some((r) => r.key === 'API_BASE_URL'));

  // Idempotency check on mergeMobileIntoGraph
  const mobilePart = await scanMobileSources(DEMO_FLUTTER, { detection: detectMobileProject(DEMO_FLUTTER) });
  const mergedAgain = mergeMobileIntoGraph(flutterGraph, mobilePart, flutterGraph.mobile);
  assert.equal(mergedAgain.nodes.length, flutterGraph.nodes.length);

  const androidGraph = await scanProject(DEMO_ANDROID);
  assert.equal(androidGraph.mobile.primary, 'android-native');
  assert.ok(androidGraph.nodes.some((n) => n.kind === 'screen' && n.label === 'MainActivity'));
  assert.ok(androidGraph.nodes.some((n) => n.kind === 'screen' && n.label === 'OrdersScreen'));
  assert.ok((androidGraph.uiElements['app/src/main/res/layout/activity_main.xml'] || []).some((u) => u.testId === 'pay_now_btn'));

  const iosGraph = await scanProject(DEMO_IOS);
  assert.equal(iosGraph.mobile.primary, 'ios-native');
  assert.ok(iosGraph.nodes.some((n) => n.kind === 'screen' && n.label === 'OrdersView'));
  assert.ok((iosGraph.uiElements['Sources/OVIosDemo/OrdersView.swift'] || []).some((u) => u.testId === 'submit_order_btn'));
});
