// Read-only, synchronous mobile project detector (never executes project code).
import fs from 'node:fs';
import path from 'node:path';

export const MOBILE_STACK_IDS = [
  'expo',
  'react-native',
  'flutter',
  'capacitor',
  'ionic',
  'android-native',
  'ios-native',
];

export const APP_ID_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const MAX_CONFIG_BYTES = 128 * 1024;

function readSafeFileSync(root, relPath) {
  try {
    const resolvedRoot = fs.realpathSync(root);
    const candidate = path.resolve(resolvedRoot, relPath);
    const st = fs.lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_BYTES) return null;
    const real = fs.realpathSync(candidate);
    const rel = path.relative(resolvedRoot, real);
    if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) return null;
    return fs.readFileSync(real, 'utf8');
  } catch {
    return null;
  }
}

function safeDirExistsSync(root, relPath) {
  try {
    const resolvedRoot = fs.realpathSync(root);
    const candidate = path.resolve(resolvedRoot, relPath);
    const st = fs.lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const real = fs.realpathSync(candidate);
    const rel = path.relative(resolvedRoot, real);
    if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) return false;
    return true;
  } catch {
    return false;
  }
}

function safeFileExistsSync(root, relPath) {
  try {
    const resolvedRoot = fs.realpathSync(root);
    const candidate = path.resolve(resolvedRoot, relPath);
    const st = fs.lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const real = fs.realpathSync(candidate);
    const rel = path.relative(resolvedRoot, real);
    if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) return false;
    return true;
  } catch {
    return false;
  }
}

function hasXcodeProjSync(root, dirRel = '.') {
  try {
    const resolvedRoot = fs.realpathSync(root);
    const target = path.resolve(resolvedRoot, dirRel);
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    for (const ent of fs.readdirSync(target, { withFileTypes: true })) {
      if (ent.name.endsWith('.xcodeproj') || ent.name.endsWith('.xcworkspace')) {
        return dirRel === '.' ? ent.name : `${dirRel}/${ent.name}`;
      }
    }
  } catch {}
  return null;
}

function sanitizeAppId(raw) {
  const val = String(raw || '').trim();
  return APP_ID_RE.test(val) ? val : null;
}

/** Minimal pubspec.yaml reader: name, dependency keys, and flutter section detection. */
export function parsePubspec(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let name = null;
  const dependencies = [];
  let isFlutter = false;
  let section = null;

  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '');
    if (!line.trim()) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent === 0) {
      const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
      if (!m) continue;
      const key = m[1];
      const val = m[2].trim().replace(/^["']|["']$/g, '');
      if (key === 'name' && val) name = val;
      if (key === 'flutter') isFlutter = true;
      section = key === 'dependencies' || key === 'dev_dependencies' ? key : null;
    } else if (section && indent <= 4) {
      const m = /^\s{1,4}([A-Za-z0-9_-]+)\s*:/.exec(line);
      if (m) {
        dependencies.push(m[1]);
        if (m[1] === 'flutter') isFlutter = true;
      }
    }
  }
  return { name, dependencies: [...new Set(dependencies)], isFlutter };
}

/** Extracts Android applicationId / namespace from build.gradle(.kts) or AndroidManifest.xml package. */
export function readAndroidAppId(projectRoot, androidDir = 'android') {
  const base = androidDir && androidDir !== '.' ? androidDir : '';
  const joinRel = (...parts) => parts.filter(Boolean).join('/');

  for (const gradle of ['app/build.gradle.kts', 'app/build.gradle', 'build.gradle.kts', 'build.gradle']) {
    const text = readSafeFileSync(projectRoot, joinRel(base, gradle));
    if (!text) continue;
    const appIdMatch = /\bapplicationId\s*(?:=|\s)\s*["']([^"']+)["']/.exec(text);
    if (appIdMatch) {
      const valid = sanitizeAppId(appIdMatch[1]);
      if (valid) return valid;
    }
    const nsMatch = /\bnamespace\s*(?:=|\s)\s*["']([^"']+)["']/.exec(text);
    if (nsMatch) {
      const valid = sanitizeAppId(nsMatch[1]);
      if (valid) return valid;
    }
  }

  for (const manifest of ['app/src/main/AndroidManifest.xml', 'src/main/AndroidManifest.xml', 'AndroidManifest.xml']) {
    const text = readSafeFileSync(projectRoot, joinRel(base, manifest));
    if (!text) continue;
    const pkgMatch = /<manifest\b[^>]*\bpackage\s*=\s*["']([^"']+)["']/i.exec(text);
    if (pkgMatch) {
      const valid = sanitizeAppId(pkgMatch[1]);
      if (valid) return valid;
    }
  }
  return null;
}

function readIosBundleId(projectRoot, appJson, capacitorText) {
  const fromExpo = sanitizeAppId(appJson?.expo?.ios?.bundleIdentifier);
  if (fromExpo) return fromExpo;
  if (capacitorText) {
    const m = /appId\s*[:=]\s*["']([^"']+)["']/.exec(capacitorText);
    if (m) {
      const valid = sanitizeAppId(m[1]);
      if (valid) return valid;
    }
  }
  return null;
}

function readCapacitorServerPort(capText) {
  if (!capText) return null;
  const m = /url\s*:\s*["'](https?:\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})[^"']*)["']/i.exec(capText);
  if (!m) return null;
  const port = Number(m[2]);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

function readAndroidLauncherEntry(projectRoot, manifestRel) {
  const text = readSafeFileSync(projectRoot, manifestRel);
  if (!text) return null;
  const clean = text.replace(/<!--[\s\S]*?-->/g, '');
  // Prefer activity with MAIN/LAUNCHER intent-filter
  for (const m of clean.matchAll(/<activity\b([^>]*)>([\s\S]*?)<\/activity>/gi)) {
    if (/android\.intent\.action\.MAIN/.test(m[2]) || /android\.intent\.category\.LAUNCHER/.test(m[2])) {
      const nameMatch = /\bandroid:name\s*=\s*["']([^"']+)["']/.exec(m[1]);
      if (nameMatch) return nameMatch[1].split('.').pop() || nameMatch[1];
    }
  }
  const anyAct = /<activity\b[^>]*\bandroid:name\s*=\s*["']([^"']+)["']/i.exec(clean);
  return anyAct ? (anyAct[1].split('.').pop() || anyAct[1]) : null;
}

function detectMobileAtDir(resolvedRoot) {
  const stacks = [];
  const notes = [];
  const appIds = { android: null, ios: null };
  const dirs = { android: null, ios: null };
  let webPreview = { available: false, kind: null, defaultPort: null, plan: null };
  const metro = { expected: false, port: 8081 };

  const pkgText = readSafeFileSync(resolvedRoot, 'package.json');
  let pkg = null;
  if (pkgText) {
    try { pkg = JSON.parse(pkgText); } catch {}
  }
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };

  const appJsonText = readSafeFileSync(resolvedRoot, 'app.json') || readSafeFileSync(resolvedRoot, 'app.config.json');
  let appJson = null;
  if (appJsonText) {
    try { appJson = JSON.parse(appJsonText); } catch {}
  }

  // Locate android / ios directories
  if (safeDirExistsSync(resolvedRoot, 'android')) dirs.android = 'android';
  else if (
    safeFileExistsSync(resolvedRoot, 'app/src/main/AndroidManifest.xml') ||
    safeFileExistsSync(resolvedRoot, 'src/main/AndroidManifest.xml') ||
    safeFileExistsSync(resolvedRoot, 'AndroidManifest.xml') ||
    safeFileExistsSync(resolvedRoot, 'app/build.gradle') ||
    safeFileExistsSync(resolvedRoot, 'app/build.gradle.kts')
  ) {
    dirs.android = '.';
  }

  const iosSubProj = safeDirExistsSync(resolvedRoot, 'ios') ? hasXcodeProjSync(resolvedRoot, 'ios') : null;
  const rootIosProj = hasXcodeProjSync(resolvedRoot, '.');
  const hasSwiftPackage = safeFileExistsSync(resolvedRoot, 'Package.swift');
  if (iosSubProj || safeDirExistsSync(resolvedRoot, 'ios')) dirs.ios = 'ios';
  else if (rootIosProj || hasSwiftPackage) dirs.ios = '.';

  // (A) Expo / React Native
  const hasExpo = Boolean(deps.expo || appJson?.expo);
  const hasRn = Boolean(deps['react-native']);
  if (hasExpo) {
    const router = deps['expo-router']
      ? 'expo-router'
      : deps['@react-navigation/native']
        ? 'react-navigation'
        : null;
    const evidence = [];
    if (deps.expo) evidence.push({ file: 'package.json', key: 'expo' });
    if (appJson?.expo) evidence.push({ file: 'app.json', key: 'expo' });
    stacks.push({
      id: 'expo',
      router,
      entry: safeFileExistsSync(resolvedRoot, 'app/_layout.tsx')
        ? 'app/_layout.tsx'
        : safeFileExistsSync(resolvedRoot, 'App.tsx')
          ? 'App.tsx'
          : null,
      evidence,
    });
    metro.expected = true;
    const expoAndroidId = sanitizeAppId(appJson?.expo?.android?.package);
    if (expoAndroidId) appIds.android = expoAndroidId;
    if (deps['react-native-web'] && deps['react-dom']) {
      webPreview = { available: true, kind: 'expo-web', defaultPort: 8081, plan: { id: 'expo-web' } };
    }
  } else if (hasRn) {
    const router = deps['@react-navigation/native'] ? 'react-navigation' : null;
    stacks.push({
      id: 'react-native',
      router,
      entry: safeFileExistsSync(resolvedRoot, 'App.tsx')
        ? 'App.tsx'
        : safeFileExistsSync(resolvedRoot, 'index.js')
          ? 'index.js'
          : null,
      evidence: [{ file: 'package.json', key: 'react-native' }],
    });
    metro.expected = true;
  }

  // (B) Flutter
  const pubspecText = readSafeFileSync(resolvedRoot, 'pubspec.yaml');
  if (pubspecText) {
    const pub = parsePubspec(pubspecText);
    if (pub.isFlutter) {
      const router = pub.dependencies.includes('go_router') ? 'go_router' : 'navigator';
      stacks.push({
        id: 'flutter',
        router,
        entry: safeFileExistsSync(resolvedRoot, 'lib/main.dart') ? 'lib/main.dart' : null,
        evidence: [{ file: 'pubspec.yaml', key: 'flutter' }],
      });
      if (!webPreview.available) {
        webPreview = { available: true, kind: 'flutter-web', defaultPort: null, plan: { id: 'flutter-web' } };
      }
    }
  }

  // (C) Capacitor / Ionic
  let capFile = null;
  let capText = null;
  for (const candidate of ['capacitor.config.json', 'capacitor.config.ts', 'capacitor.config.js']) {
    const t = readSafeFileSync(resolvedRoot, candidate);
    if (t !== null) {
      capFile = candidate;
      capText = t;
      break;
    }
  }
  const hasCapacitor = Boolean(capFile || deps['@capacitor/core']);
  if (hasCapacitor) {
    const evidence = [];
    if (capFile) evidence.push({ file: capFile, key: 'capacitor' });
    if (deps['@capacitor/core']) evidence.push({ file: 'package.json', key: '@capacitor/core' });
    stacks.push({ id: 'capacitor', router: null, entry: null, evidence });
    if (capText) {
      const capAppIdMatch = /["']?appId["']?\s*[:=]\s*["']([^"']+)["']/.exec(capText);
      const validCapId = capAppIdMatch ? sanitizeAppId(capAppIdMatch[1]) : null;
      if (validCapId && !appIds.android) appIds.android = validCapId;
    }
    const capPort = readCapacitorServerPort(capText);
    if (!webPreview.available) {
      webPreview = { available: true, kind: 'capacitor-dev', defaultPort: capPort, plan: null };
    }
  }

  const ionicText = readSafeFileSync(resolvedRoot, 'ionic.config.json');
  const hasIonic = Boolean(ionicText || deps['@ionic/react'] || deps['@ionic/angular'] || deps['@ionic/vue']);
  if (hasIonic) {
    const evidence = [];
    if (ionicText) evidence.push({ file: 'ionic.config.json', key: 'ionic' });
    for (const k of ['@ionic/react', '@ionic/angular', '@ionic/vue']) {
      if (deps[k]) evidence.push({ file: 'package.json', key: k });
    }
    stacks.push({ id: 'ionic', router: null, entry: null, evidence });
    if (!webPreview.available || webPreview.kind === 'capacitor-dev') {
      webPreview = { available: true, kind: 'ionic-serve', defaultPort: 8100, plan: { id: 'ionic-serve' } };
    }
  }

  // (D) Native Android & iOS (only add as standalone stacks when not already covered by cross-platform wrapper, or if root native)
  const hasWrapper = stacks.length > 0;
  if (dirs.android) {
    const detectedAndroidId = readAndroidAppId(resolvedRoot, dirs.android);
    if (detectedAndroidId && !appIds.android) appIds.android = detectedAndroidId;
    if (!hasWrapper) {
      const androidPrefix = dirs.android === '.' ? '' : `${dirs.android}/`;
      const gradleCandidates = [
        `${androidPrefix}app/build.gradle.kts`,
        `${androidPrefix}app/build.gradle`,
        `${androidPrefix}build.gradle.kts`,
        `${androidPrefix}build.gradle`,
      ];
      let gradleFile = null;
      let gradleText = '';
      for (const gc of gradleCandidates) {
        const t = readSafeFileSync(resolvedRoot, gc);
        if (t !== null) {
          gradleFile = gc;
          gradleText = t;
          break;
        }
      }
      const manifestCandidates = [
        `${androidPrefix}app/src/main/AndroidManifest.xml`,
        `${androidPrefix}src/main/AndroidManifest.xml`,
        `${androidPrefix}AndroidManifest.xml`,
      ];
      let manifestFile = null;
      for (const mc of manifestCandidates) {
        if (safeFileExistsSync(resolvedRoot, mc)) {
          manifestFile = mc;
          break;
        }
      }
      const hasCompose = /compose\s*=\s*true|androidx\.compose/i.test(gradleText);
      const evidence = [];
      if (manifestFile) evidence.push({ file: manifestFile, key: 'manifest' });
      if (gradleFile) evidence.push({ file: gradleFile, key: hasCompose ? 'compose' : 'android' });
      const launcherEntry = manifestFile ? readAndroidLauncherEntry(resolvedRoot, manifestFile) : null;
      stacks.push({
        id: 'android-native',
        router: hasCompose ? 'compose-navigation' : null,
        entry: launcherEntry,
        evidence,
      });
    }
  }

  appIds.ios = readIosBundleId(resolvedRoot, appJson, capText);
  if (!hasWrapper && (rootIosProj || hasSwiftPackage)) {
    const evidence = [];
    if (rootIosProj) evidence.push({ file: rootIosProj, key: 'xcodeproj' });
    if (hasSwiftPackage) evidence.push({ file: 'Package.swift', key: 'swift-package' });
    stacks.push({
      id: 'ios-native',
      router: 'swiftui',
      entry: null,
      evidence,
    });
  }

  const detected = stacks.length > 0;
  const primary = detected ? stacks[0].id : null;
  if (detected && primary === 'ios-native') {
    notes.push('iOS simulator supports live screen view only; touch input and UI tree require Android adb.');
  }

  return {
    detected,
    primary,
    stacks,
    appIds,
    dirs,
    webPreview,
    metro,
    notes,
  };
}

function collectMobileSubdirCandidates(resolvedRoot) {
  const candidates = [];
  const seen = new Set();
  const pushIfDir = (rel) => {
    if (candidates.length >= 16 || seen.has(rel)) return;
    if (safeDirExistsSync(resolvedRoot, rel)) {
      seen.add(rel);
      candidates.push(rel);
    }
  };
  for (const direct of ['app', 'mobile', 'client', 'frontend']) pushIfDir(direct);
  for (const parent of ['apps', 'packages']) {
    if (!safeDirExistsSync(resolvedRoot, parent)) continue;
    try {
      const ents = fs.readdirSync(path.join(resolvedRoot, parent), { withFileTypes: true });
      ents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (candidates.length >= 16) break;
        if (ent.name.startsWith('.') || !ent.isDirectory()) continue;
        pushIfDir(`${parent}/${ent.name}`);
      }
    } catch {}
  }
  return candidates;
}

/**
 * Synchronous, read-only mobile project stack detection.
 * Never executes project files (app.config.js/ts, capacitor.config.ts are read as plain text).
 * Probes 1-level monorepo subdirectories (app/, mobile/, apps/*, packages/*) when root has no mobile stack.
 */
export function detectMobileProject(projectRoot) {
  let resolvedRoot = projectRoot;
  try {
    resolvedRoot = fs.realpathSync(path.resolve(projectRoot || process.cwd()));
  } catch {
    return {
      detected: false,
      primary: null,
      stacks: [],
      appIds: { android: null, ios: null },
      dirs: { android: null, ios: null },
      webPreview: { available: false, kind: null, defaultPort: null, plan: null },
      metro: { expected: false, port: 8081 },
      notes: [],
    };
  }

  const rootResult = detectMobileAtDir(resolvedRoot);
  if (rootResult.detected) return rootResult;

  const prefixRel = (sub, p) => {
    if (!p) return null;
    if (p === '.') return sub;
    return `${sub}/${p}`;
  };

  for (const subRel of collectMobileSubdirCandidates(resolvedRoot)) {
    const subFull = path.join(resolvedRoot, subRel);
    const subRes = detectMobileAtDir(subFull);
    if (!subRes.detected) continue;
    // In monorepo subdir fallback, require explicit evidence (avoid empty android/ folders).
    const validStacks = subRes.stacks.filter((s) => (s.evidence || []).length > 0);
    if (!validStacks.length) continue;
    return {
      ...subRes,
      primary: validStacks[0].id,
      subDir: subRel,
      stacks: validStacks.map((s) => ({
        ...s,
        subDir: subRel,
        entry: s.entry && s.entry.includes('/') ? prefixRel(subRel, s.entry) : s.entry,
        evidence: (s.evidence || []).map((ev) => ({ ...ev, file: prefixRel(subRel, ev.file) })),
      })),
      dirs: {
        android: prefixRel(subRel, subRes.dirs.android),
        ios: prefixRel(subRel, subRes.dirs.ios),
      },
    };
  }

  return rootResult;
}
