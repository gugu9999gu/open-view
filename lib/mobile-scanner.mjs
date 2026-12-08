// Heuristic static scanner for mobile stacks (Expo Router, React Navigation, Flutter/Dart, Android Kotlin/Java/XML, iOS Swift).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import ts from 'typescript';
import { extractMobileNavRefs } from './flow-scanner.mjs';

export const MOBILE_SOURCE_RE = /\.(?:dart|kt|kts|java|swift)$/i;
export const MOBILE_XML_RE = /\.xml$/i;

export const RN_UI_TAGS = new Set([
  'View',
  'Text',
  'Pressable',
  'TouchableOpacity',
  'TouchableHighlight',
  'TextInput',
  'ScrollView',
  'FlatList',
  'SectionList',
  'Image',
  'Switch',
  'Modal',
  'SafeAreaView',
  'Button',
]);

export const RN_INTERACTIVE_TAGS = new Set([
  'Pressable',
  'TouchableOpacity',
  'TouchableHighlight',
  'TextInput',
  'Switch',
  'Button',
]);

export const RN_CONTAINER_TAGS = new Set([
  'View',
  'ScrollView',
  'FlatList',
  'SectionList',
  'Modal',
  'SafeAreaView',
]);

export const RN_TEXT_TAGS = new Set(['Text']);

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  '.dart_tool',
  '.gradle',
  '.idea',
  'Pods',
  'DerivedData',
  '.git',
  '.next',
  '.expo',
  '.open-view',
  '.leerness',
  'coverage',
  '__tests__',
  'test',
  'tests',
  'integration_test',
  'androidTest',
  'ios/Pods',
]);

const defaultHash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 20);
const norm = (p) => String(p || '').replace(/\\/g, '/');

/**
 * Strips line & block comments while preserving exact line breaks and character offsets,
 * so commented-out sample code never produces false positives.
 */
function stripCommentsPreserveOffsets(text) {
  const src = String(text || '');
  let out = '';
  let i = 0;
  const n = src.length;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      } else {
        out += ' ';
      }
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripXmlCommentsPreserveOffsets(text) {
  return String(text || '').replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}

function lineAtOffset(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Expo Router file convention:
 *   app/index.tsx -> '/'
 *   app/(tabs)/orders/[id].tsx -> '/orders/[id]'
 *   app/_layout.tsx, app/+not-found.tsx, app/+html.tsx -> null
 */
export function expoRouterPattern(relPath) {
  let p = norm(relPath).replace(/^(?:(?:apps|packages)\/[^/]+\/|mobile\/)?(?:src\/)?/, '');
  if (!/^app\/.+\.[jt]sx?$/.test(p)) return null;
  const stem = p.slice(4).replace(/\.[jt]sx?$/, '');
  const rawSegs = stem.split('/').filter(Boolean);
  if (!rawSegs.length) return null;
  const leaf = rawSegs[rawSegs.length - 1];
  if (leaf.startsWith('_') || leaf.startsWith('+') || /\.api$/i.test(leaf)) return null;
  if (rawSegs.some((s) => s.startsWith('_') || s.startsWith('+'))) return null;
  const segs = rawSegs
    .filter((s) => !/^\([^)]+\)$/.test(s))
    .filter((s, idx, arr) => !(idx === arr.length - 1 && s === 'index'));
  return '/' + segs.join('/');
}

/**
 * Extracts <Stack.Screen name="Home" component={HomeScreen} /> and Tab/Drawer equivalents.
 */
export function extractReactNavigationScreens(sf, relPath, { lineOf }) {
  const screens = [];
  const visit = (node) => {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tag = node.tagName.getText(sf);
      if (/(?:^|\.)Screen$/.test(tag)) {
        let name = null;
        let component = null;
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) continue;
          const k = attr.name.text;
          if (k === 'name') {
            if (attr.initializer && ts.isStringLiteral(attr.initializer)) name = attr.initializer.text;
            else if (
              attr.initializer &&
              ts.isJsxExpression(attr.initializer) &&
              attr.initializer.expression &&
              (ts.isStringLiteral(attr.initializer.expression) || ts.isNoSubstitutionTemplateLiteral(attr.initializer.expression))
            ) {
              name = attr.initializer.expression.text;
            }
          } else if (k === 'component' && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            component = attr.initializer.expression.getText(sf).trim();
          }
        }
        if (name) {
          screens.push({
            name,
            component,
            line: lineOf(sf, node),
            path: norm(relPath),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return screens;
}

function makeEmptyScanResult(text) {
  return {
    screens: [],
    routes: [],
    uiElements: [],
    handlers: [],
    apiCalls: [],
    stateVars: [],
    envRefs: [],
    imports: [],
    exports: [],
    dbOps: [],
    lineCount: String(text || '').replace(/\r\n/g, '\n').split('\n').length,
  };
}

/** Heuristic Dart / Flutter scanner. */
export function scanDartSource(text, relPath) {
  const res = makeEmptyScanResult(text);
  const clean = stripCommentsPreserveOffsets(text);
  const file = norm(relPath);

  for (const m of clean.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    res.imports.push(m[1]);
  }

  const isReusableWidgetDir = /(?:^|\/)(?:widgets?|components?)\//i.test(file);
  const isPageLikeDir = /(?:^|\/)(?:pages?|screens?|views?|routes?|tabs?)\//i.test(file) || /(?:^|\/)(?:main|app)\.dart$/i.test(file);
  const hasScaffoldInFile = /\b(?:Scaffold|CupertinoPageScaffold|MaterialApp|CupertinoApp)\s*\(/.test(clean);
  for (const m of clean.matchAll(/\bclass\s+([A-Z][A-Za-z0-9_]*)\s+extends\s+(StatelessWidget|StatefulWidget|ConsumerWidget|ConsumerStatefulWidget|HookWidget)\b/g)) {
    const className = m[1];
    const line = lineAtOffset(clean, m.index);
    res.exports.push(className);
    const bodyWindow = clean.slice(m.index, m.index + 2400);
    const bodyHasScaffold = /\b(?:Scaffold|CupertinoPageScaffold|MaterialApp|CupertinoApp)\s*\(/.test(bodyWindow);
    const isStrongScreenName = /(?:Page|Screen)$/.test(className);
    const isPageLikeName = /(?:Page|Screen|View|Tab|App|Home|Scaffold)$/.test(className);
    const isScreen = isReusableWidgetDir
      ? (isStrongScreenName || bodyHasScaffold)
      : (isPageLikeName || isPageLikeDir || bodyHasScaffold || (hasScaffoldInFile && /State<|StatefulWidget/.test(m[0])));
    if (isScreen) {
      res.screens.push({ name: className, kind: m[2], line, platform: 'flutter' });
    }
  }

  // GoRoute(path: '/orders/:id', ...)
  for (const m of clean.matchAll(/\bGoRoute\s*\([^)]*?\bpath\s*:\s*['"]([^'"]+)['"]/gs)) {
    res.routes.push({ route: m[1], line: lineAtOffset(clean, m.index), framework: 'go_router' });
  }
  // MaterialApp routes: { '/home': ... }
  for (const m of clean.matchAll(/\broutes\s*:\s*\{([\s\S]{0,1200}?)\}/g)) {
    const baseOffset = m.index;
    for (const rm of m[1].matchAll(/['"](\/[A-Za-z0-9_/:.-]*)['"]\s*:/g)) {
      res.routes.push({ route: rm[1], line: lineAtOffset(clean, baseOffset + rm.index), framework: 'flutter-navigator' });
    }
  }

  // Interactive widgets & Key / Semantics / Text
  const widgetRe = /\b(ElevatedButton|TextButton|OutlinedButton|IconButton|FloatingActionButton|TextField|TextFormField|InkWell|GestureDetector|Switch|Checkbox|ListTile)\s*\(/g;
  for (const m of clean.matchAll(widgetRe)) {
    const line = lineAtOffset(clean, m.index);
    const windowText = clean.slice(m.index, m.index + 420);
    const keyMatch = /\bkey\s*:\s*(?:const\s+)?(?:Value)?Key\s*\(\s*['"]([^'"]+)['"]\s*\)/.exec(windowText);
    const textMatch = /\bText\s*\(\s*['"]([^'"]{1,80})['"]/.exec(windowText) || /\blabelText\s*:\s*['"]([^'"]{1,80})['"]/.exec(windowText);
    const semMatch = /\bSemantics\s*\([^)]*?\blabel\s*:\s*['"]([^'"]+)['"]/.exec(clean.slice(Math.max(0, m.index - 160), m.index + 160));
    const handlerMatch = /\b(onPressed|onTap|onChanged|onSubmitted)\s*:\s*([A-Za-z_][A-Za-z0-9_.]*|\(\)\s*(?:async\s*)?=>\s*[A-Za-z_][A-Za-z0-9_.]*)/.exec(windowText);
    const handlers = [];
    if (handlerMatch) {
      const targetName = handlerMatch[2].replace(/^\(\)\s*(?:async\s*)?=>\s*/, '').trim();
      handlers.push({ event: handlerMatch[1], targetName, line: lineAtOffset(clean, m.index + handlerMatch.index) });
      res.handlers.push({ name: targetName, event: handlerMatch[1], line: lineAtOffset(clean, m.index + handlerMatch.index) });
    }
    res.uiElements.push({
      tag: m[1],
      role: 'interactive',
      text: textMatch ? textMatch[1] : '',
      testId: keyMatch ? keyMatch[1] : null,
      ariaLabel: semMatch ? semMatch[1] : null,
      platform: 'flutter',
      line,
      endLine: line,
      handlers,
    });
  }

  // HTTP / Dio calls
  for (const m of clean.matchAll(/\b(?:http|dio)\.(get|post|put|patch|delete)\s*\(\s*(?:Uri\.parse\s*\(\s*)?(['"])([^'"]+)\2/gi)) {
    const rawUrl = m[3];
    res.apiCalls.push({
      method: m[1].toUpperCase(),
      url: rawUrl,
      dynamic: rawUrl.includes('$'),
      line: lineAtOffset(clean, m.index),
    });
  }

  // State patterns: setState, ChangeNotifier, StateNotifier, ValueNotifier
  for (const m of clean.matchAll(/\bclass\s+([A-Z][A-Za-z0-9_]*)\s+(?:extends|with)\s+(ChangeNotifier|StateNotifier|Cubit|Bloc)\b/g)) {
    res.stateVars.push({ name: m[1], kind: m[2], line: lineAtOffset(clean, m.index) });
  }
  for (const m of clean.matchAll(/\bsetState\s*\(/g)) {
    res.stateVars.push({ name: 'setState', kind: 'setState', line: lineAtOffset(clean, m.index) });
  }

  // DB / SDK ops: sqflite, supabase_flutter, firebase
  for (const m of clean.matchAll(/\b(?:db|database)\.(rawQuery|query|insert|update|delete|transaction)\s*\(/g)) {
    res.dbOps.push({ opKind: m[1].toLowerCase().replace('raw', ''), label: `SQLITE ${m[1].toUpperCase()}`, line: lineAtOffset(clean, m.index) });
  }
  for (const m of clean.matchAll(/\bsupabase\.from\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    res.dbOps.push({ opKind: 'query', tableHint: m[1], label: `SUPABASE ${m[1]}`, line: lineAtOffset(clean, m.index) });
  }

  // Env refs: String.fromEnvironment('KEY'), dotenv.env['KEY']
  for (const m of clean.matchAll(/\bString\.fromEnvironment\s*\(\s*['"]([A-Z0-9_]+)['"]/g)) {
    res.envRefs.push({ key: m[1], file, line: lineAtOffset(clean, m.index), sourceObj: 'String.fromEnvironment' });
  }
  for (const m of clean.matchAll(/\bdotenv\.env\s*\[\s*['"]([A-Z0-9_]+)['"]\s*\]/g)) {
    res.envRefs.push({ key: m[1], file, line: lineAtOffset(clean, m.index), sourceObj: 'dotenv.env' });
  }

  return res;
}

/** Heuristic Kotlin & Java Android scanner. */
export function scanKotlinSource(text, relPath) {
  const res = makeEmptyScanResult(text);
  const clean = stripCommentsPreserveOffsets(text);
  const file = norm(relPath);

  for (const m of clean.matchAll(/^\s*import\s+([A-Za-z0-9_.*]+)/gm)) {
    res.imports.push(m[1]);
  }

  // Activity / Fragment / ViewModel classes
  for (const m of clean.matchAll(/\bclass\s+([A-Z][A-Za-z0-9_]*)\b[^{]*?(?::|extends)\s*[^{]*\b(AppCompatActivity|ComponentActivity|FragmentActivity|Activity|Fragment)\b/g)) {
    const line = lineAtOffset(clean, m.index);
    res.screens.push({ name: m[1], kind: m[2], line, platform: 'android' });
    res.exports.push(m[1]);
  }

  // @Composable screen functions
  for (const m of clean.matchAll(/@Composable\s+(?:(?:public|internal|private)\s+)?fun\s+([A-Z][A-Za-z0-9_]*)\s*\(/g)) {
    const line = lineAtOffset(clean, m.index);
    res.screens.push({ name: m[1], kind: 'Composable', line, platform: 'android' });
    res.exports.push(m[1]);
  }

  // Compose Navigation: composable("orders/{id}")
  for (const m of clean.matchAll(/\bcomposable\s*\(\s*(?:route\s*=\s*)?"([^"]+)"/g)) {
    const r = m[1].startsWith('/') ? m[1] : '/' + m[1];
    res.routes.push({ route: r, line: lineAtOffset(clean, m.index), framework: 'compose-navigation' });
  }

  // Compose Button / TextField / clickable + testTag / contentDescription
  for (const m of clean.matchAll(/\b(Button|OutlinedButton|IconButton|FloatingActionButton|TextField|OutlinedTextField|Switch|Checkbox)\s*\(/g)) {
    const line = lineAtOffset(clean, m.index);
    const win = clean.slice(m.index, m.index + 420);
    const tagMatch = /\btestTag\s*\(\s*"([^"]+)"\s*\)/.exec(win);
    const descMatch = /\bcontentDescription\s*=\s*"([^"]+)"/.exec(win);
    const textMatch = /\bText\s*\(\s*"([^"]{1,80})"\s*\)/.exec(win);
    const clickMatch = /\bonClick\s*=\s*\{\s*([A-Za-z_][A-Za-z0-9_.]*)/.exec(win);
    const handlers = [];
    if (clickMatch) {
      handlers.push({ event: 'onClick', targetName: clickMatch[1], line: lineAtOffset(clean, m.index + clickMatch.index) });
      res.handlers.push({ name: clickMatch[1], event: 'onClick', line: lineAtOffset(clean, m.index + clickMatch.index) });
    }
    res.uiElements.push({
      tag: m[1],
      role: 'interactive',
      text: textMatch ? textMatch[1] : '',
      testId: tagMatch ? tagMatch[1] : null,
      ariaLabel: descMatch ? descMatch[1] : null,
      platform: 'android',
      line,
      endLine: line,
      handlers,
    });
  }

  // View setOnClickListener
  for (const m of clean.matchAll(/\b([A-Za-z_][A-Za-z0-9_.]*)\.setOnClickListener\s*[\({]/g)) {
    const line = lineAtOffset(clean, m.index);
    res.handlers.push({ name: m[1], event: 'setOnClickListener', line });
  }

  // Retrofit @GET/@POST/@PUT/@PATCH/@DELETE
  for (const m of clean.matchAll(/@(GET|POST|PUT|PATCH|DELETE)\s*\(\s*"([^"]+)"\s*\)/g)) {
    res.apiCalls.push({
      method: m[1],
      url: m[2],
      dynamic: m[2].includes('{'),
      line: lineAtOffset(clean, m.index),
    });
  }

  // State: mutableStateOf / MutableStateFlow / MutableLiveData
  for (const m of clean.matchAll(/\b(?:val|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|by\s+remember\s*\{)\s*(?:mutableStateOf|MutableStateFlow|MutableLiveData)\b/g)) {
    res.stateVars.push({ name: m[1], kind: 'android-state', line: lineAtOffset(clean, m.index) });
  }

  // Room @Query("SELECT ...")
  for (const m of clean.matchAll(/@Query\s*\(\s*"([^"]+)"\s*\)/g)) {
    const sqlHead = m[1].trim().split(/\s+/)[0].toUpperCase();
    res.dbOps.push({ opKind: sqlHead.toLowerCase(), label: `ROOM ${sqlHead}`, line: lineAtOffset(clean, m.index) });
  }

  // Env refs: BuildConfig.KEY
  for (const m of clean.matchAll(/\bBuildConfig\.([A-Z][A-Z0-9_]{2,})\b/g)) {
    if (m[1] === 'DEBUG' || m[1] === 'BUILD_TYPE' || m[1] === 'APPLICATION_ID' || m[1] === 'VERSION_NAME' || m[1] === 'VERSION_CODE') continue;
    res.envRefs.push({ key: m[1], file, line: lineAtOffset(clean, m.index), sourceObj: 'BuildConfig' });
  }

  return res;
}

/** Heuristic Swift / SwiftUI scanner. */
export function scanSwiftSource(text, relPath) {
  const res = makeEmptyScanResult(text);
  const clean = stripCommentsPreserveOffsets(text);
  const file = norm(relPath);

  for (const m of clean.matchAll(/^\s*import\s+([A-Za-z0-9_]+)/gm)) {
    res.imports.push(m[1]);
  }

  // struct X: View / class X: UIViewController
  for (const m of clean.matchAll(/\b(?:struct|class)\s+([A-Z][A-Za-z0-9_]*)\s*:\s*[^{]*\b(View|UIViewController|ObservableObject)\b/g)) {
    const line = lineAtOffset(clean, m.index);
    if (m[2] === 'ObservableObject') {
      res.stateVars.push({ name: m[1], kind: 'ObservableObject', line });
    } else {
      res.screens.push({ name: m[1], kind: m[2], line, platform: 'ios' });
      res.exports.push(m[1]);
    }
  }

  // SwiftUI Button / TextField / Toggle + accessibilityIdentifier / accessibilityLabel
  for (const m of clean.matchAll(/\b(Button|TextField|SecureField|Toggle|NavigationLink)\s*\(/g)) {
    const line = lineAtOffset(clean, m.index);
    const win = clean.slice(m.index, m.index + 420);
    const titleMatch = /^\w+\s*\(\s*"([^"]{1,80})"/.exec(win);
    const idMatch = /\.accessibilityIdentifier\s*\(\s*"([^"]+)"\s*\)/.exec(win);
    const lblMatch = /\.accessibilityLabel\s*\(\s*"([^"]+)"\s*\)/.exec(win);
    const actionMatch = /\baction\s*:\s*\{\s*([A-Za-z_][A-Za-z0-9_.]*)/.exec(win);
    const handlers = [];
    if (actionMatch) {
      handlers.push({ event: 'action', targetName: actionMatch[1], line: lineAtOffset(clean, m.index + actionMatch.index) });
      res.handlers.push({ name: actionMatch[1], event: 'action', line: lineAtOffset(clean, m.index + actionMatch.index) });
    }
    res.uiElements.push({
      tag: m[1],
      role: 'interactive',
      text: titleMatch ? titleMatch[1] : '',
      testId: idMatch ? idMatch[1] : null,
      ariaLabel: lblMatch ? lblMatch[1] : null,
      platform: 'ios',
      line,
      endLine: line,
      handlers,
    });
  }

  // URL(string: "https://...")
  for (const m of clean.matchAll(/\bURL\s*\(\s*string\s*:\s*"([^"]+)"\s*\)/g)) {
    res.apiCalls.push({
      method: 'GET',
      url: m[1],
      dynamic: m[1].includes('\\('),
      line: lineAtOffset(clean, m.index),
    });
  }

  // @State / @Published / @StateObject
  for (const m of clean.matchAll(/@(State|Published|StateObject|ObservedObject)\s+(?:private\s+)?var\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
    res.stateVars.push({ name: m[2], kind: `@${m[1]}`, line: lineAtOffset(clean, m.index) });
  }

  // ProcessInfo.processInfo.environment["KEY"]
  for (const m of clean.matchAll(/\bProcessInfo\.processInfo\.environment\s*\[\s*"([A-Z0-9_]+)"\s*\]/g)) {
    res.envRefs.push({ key: m[1], file, line: lineAtOffset(clean, m.index), sourceObj: 'ProcessInfo.environment' });
  }

  return res;
}

/** Extracts Activity screens from AndroidManifest.xml. */
export function scanAndroidManifest(text, relPath) {
  const res = makeEmptyScanResult(text);
  const clean = stripXmlCommentsPreserveOffsets(text);
  for (const m of clean.matchAll(/<activity\b[^>]*\bandroid:name\s*=\s*"([^"]+)"/gi)) {
    const shortName = m[1].split('.').pop() || m[1];
    res.screens.push({ name: shortName, kind: 'ManifestActivity', line: lineAtOffset(clean, m.index), platform: 'android' });
  }
  return res;
}

/** Extracts UI views with android:id / text / contentDescription / onClick from res/layout/*.xml. */
export function scanAndroidLayoutXml(text, relPath) {
  const res = makeEmptyScanResult(text);
  const clean = stripXmlCommentsPreserveOffsets(text);
  const tagRe = /<([A-Za-z][A-Za-z0-9_.]*)\b([^>]*?)\/?>/g;
  for (const m of clean.matchAll(tagRe)) {
    const tag = m[1].split('.').pop();
    const attrsStr = m[2] || '';
    const idMatch = /\bandroid:id\s*=\s*"@\+?id\/([^"]+)"/.exec(attrsStr);
    const textMatch = /\bandroid:text\s*=\s*"([^"]+)"/.exec(attrsStr);
    const descMatch = /\bandroid:contentDescription\s*=\s*"([^"]+)"/.exec(attrsStr);
    const clickMatch = /\bandroid:onClick\s*=\s*"([^"]+)"/.exec(attrsStr);
    if (!idMatch && !clickMatch && !/Button|EditText|Switch|CheckBox/i.test(tag)) continue;
    const line = lineAtOffset(clean, m.index);
    const handlers = clickMatch ? [{ event: 'android:onClick', targetName: clickMatch[1], line }] : [];
    if (clickMatch) res.handlers.push({ name: clickMatch[1], event: 'android:onClick', line });
    res.uiElements.push({
      tag,
      role: /Button|EditText|Switch|CheckBox/i.test(tag) || clickMatch ? 'interactive' : /TextView/i.test(tag) ? 'text' : 'container',
      text: textMatch ? textMatch[1] : '',
      testId: idMatch ? idMatch[1] : null,
      ariaLabel: descMatch ? descMatch[1] : null,
      platform: 'android',
      line,
      endLine: line,
      handlers,
    });
  }
  return res;
}

async function walkMobileFiles(resolvedRoot, { maxFiles, maxBytes, maxTotalBytes }) {
  const collected = [];
  let totalBytes = 0;
  let truncated = false;

  async function walk(dir, depth) {
    if (truncated || depth > 20) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (truncated) break;
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      let lst;
      try {
        lst = await fs.lstat(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        await walk(full, depth + 1);
      } else if (lst.isFile()) {
        const rel = norm(path.relative(resolvedRoot, full));
        const isCode = MOBILE_SOURCE_RE.test(ent.name) && !/\.(?:g|freezed|mocks)\.dart$/i.test(ent.name);
        const isManifest = ent.name === 'AndroidManifest.xml';
        const isLayoutXml = MOBILE_XML_RE.test(ent.name) && /(?:^|\/)res\/layout[^/]*\/[^/]+\.xml$/i.test(rel);
        if (!isCode && !isManifest && !isLayoutXml) continue;
        if (lst.size > maxBytes) continue;
        if (collected.length >= maxFiles || totalBytes + lst.size > maxTotalBytes) {
          truncated = true;
          break;
        }
        totalBytes += lst.size;
        collected.push({ full, rel, ext: path.extname(ent.name).toLowerCase(), isManifest, isLayoutXml });
      }
    }
  }

  await walk(resolvedRoot, 0);
  return { files: collected, truncated };
}

function langForMobileFile(f) {
  if (f.ext === '.dart') return { language: 'dart', platform: 'flutter' };
  if (f.ext === '.kt' || f.ext === '.kts') return { language: 'kotlin', platform: 'android' };
  if (f.ext === '.java') return { language: 'java', platform: 'android' };
  if (f.ext === '.swift') return { language: 'swift', platform: 'ios' };
  if (f.ext === '.xml') return { language: 'xml', platform: 'android' };
  return { language: 'unknown', platform: 'mobile' };
}

/**
 * Scans all mobile-language sources (.dart, .kt, .java, .swift, AndroidManifest.xml, res/layout/*.xml)
 * into a graph fragment compatible with Open View's schemaVersion 1.
 */
export async function scanMobileSources(
  resolvedRoot,
  { detection = null, hash = defaultHash, maxFiles = 1500, maxBytes = 512 * 1024, maxTotalBytes = 8 * 1024 * 1024 } = {},
) {
  const { files, truncated } = await walkMobileFiles(resolvedRoot, { maxFiles, maxBytes, maxTotalBytes });
  const nodes = [];
  const edges = [];
  const uiElements = {};
  const fileMeta = {};
  const envRefs = [];
  const findings = [];
  const notices = [];
  const projectId = 'project:' + hash(resolvedRoot);

  const makeEdge = (source, target, kind, evidence) => ({
    id: hash(`${source}|${target}|${kind}|${JSON.stringify(evidence)}`),
    source,
    target,
    kind,
    basis: 'static',
    confidence: 'heuristic',
    evidence,
  });

  for (const f of files) {
    let text;
    try {
      const real = await fs.realpath(f.full);
      const relCheck = path.relative(resolvedRoot, real);
      if (relCheck.startsWith('..' + path.sep) || path.isAbsolute(relCheck)) continue;
      text = await fs.readFile(real, 'utf8');
    } catch {
      continue;
    }

    const { language, platform } = langForMobileFile(f);
    let parsed;
    let navRefs = [];
    if (f.ext === '.dart') {
      parsed = scanDartSource(text, f.rel);
      navRefs = extractMobileNavRefs(stripCommentsPreserveOffsets(text), f.rel, 'flutter');
    } else if (f.ext === '.kt' || f.ext === '.kts' || f.ext === '.java') {
      parsed = scanKotlinSource(text, f.rel);
      navRefs = extractMobileNavRefs(stripCommentsPreserveOffsets(text), f.rel, 'android');
    } else if (f.ext === '.swift') {
      parsed = scanSwiftSource(text, f.rel);
      navRefs = extractMobileNavRefs(stripCommentsPreserveOffsets(text), f.rel, 'ios');
    } else if (f.isManifest) parsed = scanAndroidManifest(text, f.rel);
    else parsed = scanAndroidLayoutXml(text, f.rel);

    const fileId = 'file:' + hash(f.rel);
    nodes.push({
      id: fileId,
      kind: 'file',
      label: path.basename(f.rel),
      path: f.rel,
      platform,
      language,
      basis: 'static',
      confidence: 'heuristic',
    });
    edges.push(makeEdge(projectId, fileId, 'contains', { file: f.rel }));

    fileMeta[f.rel] = {
      lineCount: parsed.lineCount,
      route: parsed.routes[0]?.route || null,
      apiRoute: null,
      isClient: false,
      isServerActions: false,
      imports: parsed.imports,
      exports: parsed.exports,
      navRefs,
      guardRefs: [],
      language,
      platform,
    };

    for (const r of parsed.routes) {
      const rid = 'route:' + hash(`mobile:${f.rel}:${r.route}:${r.line}`);
      nodes.push({
        id: rid,
        kind: 'route',
        label: r.route,
        path: f.rel,
        line: r.line,
        framework: r.framework,
        platform,
        basis: 'static',
        confidence: 'heuristic',
        status: r.route.includes(':') || r.route.includes('{') || r.route.includes('[') ? 'needs-parameter' : 'not-visited',
      });
      edges.push(makeEdge(rid, fileId, 'implemented-by', { file: f.rel, line: r.line }));
    }

    for (const sc of parsed.screens) {
      const scid = 'screen:' + hash(`${f.rel}:${sc.name}:${sc.line}`);
      nodes.push({
        id: scid,
        kind: 'screen',
        label: sc.name,
        screenKind: sc.kind,
        path: f.rel,
        line: sc.line,
        platform: sc.platform || platform,
        basis: 'static',
        confidence: 'heuristic',
        status: 'not-visited',
      });
      edges.push(makeEdge(fileId, scid, 'declares', { file: f.rel, line: sc.line }));
    }

    for (const h of parsed.handlers) {
      const hid = 'function:' + hash(`mobile:${f.rel}:${h.name}:${h.line}`);
      nodes.push({
        id: hid,
        kind: 'function',
        label: h.name,
        path: f.rel,
        line: h.line,
        platform,
        basis: 'static',
        confidence: 'heuristic',
        status: 'not-observed',
      });
      edges.push(makeEdge(fileId, hid, `handler:${h.event}`, { file: f.rel, line: h.line }));
    }

    for (const call of parsed.apiCalls) {
      const aid = 'api:' + hash(`mobile-call:${f.rel}:${call.method}:${call.url}:${call.line}`);
      nodes.push({
        id: aid,
        kind: 'api',
        side: 'client-call',
        label: `${call.method} ${call.url}`,
        methods: [call.method],
        url: call.url,
        dynamic: Boolean(call.dynamic),
        path: f.rel,
        line: call.line,
        platform,
        basis: 'static',
        confidence: 'heuristic',
        status: 'not-observed',
      });
      edges.push(makeEdge(fileId, aid, 'fetches-api', { file: f.rel, line: call.line, url: call.url }));
    }

    for (const st of parsed.stateVars) {
      const sid = 'state:' + hash(`mobile:${f.rel}:${st.name}:${st.line}`);
      nodes.push({
        id: sid,
        kind: 'state',
        label: st.name,
        stateKind: st.kind,
        path: f.rel,
        line: st.line,
        platform,
        basis: 'static',
        confidence: 'heuristic',
        status: 'not-observed',
      });
      edges.push(makeEdge(fileId, sid, 'declares-state', { file: f.rel, line: st.line }));
    }

    for (const db of parsed.dbOps) {
      const did = 'db-op:' + hash(`mobile:${f.rel}:${db.label}:${db.line}`);
      nodes.push({
        id: did,
        kind: 'db-op',
        label: db.label,
        opKind: db.opKind,
        tableHint: db.tableHint || null,
        path: f.rel,
        line: db.line,
        platform,
        basis: 'static',
        confidence: 'heuristic',
        status: 'not-observed',
      });
      edges.push(makeEdge(fileId, did, 'queries-db', { file: f.rel, line: db.line }));
    }

    if (parsed.uiElements.length) {
      uiElements[f.rel] = parsed.uiElements;
    }
    envRefs.push(...parsed.envRefs);
  }

  const limitations = [];
  if (files.length > 0 || detection?.detected) {
    limitations.push(
      'Dart/Kotlin/Java/Swift static extraction uses token-based heuristics (not a full language compiler AST).',
      'Code-generated files and runtime reflection are not resolved statically.',
      'Unused-code detection is available for TS/JS only; mobile native/Dart unused analysis is not performed.',
    );
  }

  return {
    nodes,
    edges,
    uiElements,
    fileMeta,
    envRefs,
    findings,
    notices,
    coverage: {
      files: files.length,
      truncated,
      limitations,
    },
  };
}

/**
 * Idempotently merges a mobile scan fragment into an existing Open View graph.
 * Replaces any previous platform-tagged nodes and their file paths' uiElements/fileMeta/envRefs.
 */
export function mergeMobileIntoGraph(graph, mobilePart, detection = null) {
  const prev = graph || {};
  const prevNodes = prev.nodes || [];
  const prevMobileFilePaths = new Set();
  for (const [rel, meta] of Object.entries(prev.fileMeta || {})) {
    if (meta && meta.platform) prevMobileFilePaths.add(rel);
  }
  const newMobileFilePaths = new Set(Object.keys(mobilePart?.fileMeta || {}));
  const replacedPaths = new Set([...prevMobileFilePaths, ...newMobileFilePaths]);

  const keptNodes = prevNodes.filter((n) => !n.platform && !(n.path && prevMobileFilePaths.has(n.path)));
  const mergedNodesMap = new Map();
  for (const n of keptNodes) mergedNodesMap.set(n.id, n);
  for (const n of mobilePart?.nodes || []) mergedNodesMap.set(n.id, n);
  const mergedNodes = [...mergedNodesMap.values()];
  const validIds = new Set(mergedNodes.map((n) => n.id));

  const keptEdges = (prev.edges || []).filter(
    (e) =>
      validIds.has(e.source) &&
      validIds.has(e.target) &&
      !(e.evidence?.file && prevMobileFilePaths.has(e.evidence.file)),
  );
  const edgeMap = new Map();
  for (const e of keptEdges) edgeMap.set(e.id, e);
  for (const e of mobilePart?.edges || []) {
    if (validIds.has(e.source) && validIds.has(e.target)) edgeMap.set(e.id, e);
  }

  const nextUi = {};
  for (const [k, v] of Object.entries(prev.uiElements || {})) {
    if (!replacedPaths.has(k)) nextUi[k] = v;
  }
  for (const [k, v] of Object.entries(mobilePart?.uiElements || {})) {
    nextUi[k] = v;
  }

  const nextFileMeta = {};
  for (const [k, v] of Object.entries(prev.fileMeta || {})) {
    if (!replacedPaths.has(k)) nextFileMeta[k] = v;
  }
  for (const [k, v] of Object.entries(mobilePart?.fileMeta || {})) {
    nextFileMeta[k] = v;
  }

  const nextEnvRefs = (prev.envRefs || [])
    .filter((r) => !replacedPaths.has(r.file))
    .concat(mobilePart?.envRefs || []);

  const prevLimitations = prev.coverage?.limitations || [];
  const mergedLimitations = [...new Set([...prevLimitations, ...(mobilePart?.coverage?.limitations || [])])];

  const prevUnused = prev.unused || { items: [], total: 0, limitations: [] };
  const mobileUnusedNote = 'Dart/Kotlin/Java/Swift unused-code analysis is not performed.';
  const nextUnusedLimitations =
    (mobilePart?.coverage?.files || 0) > 0 && !prevUnused.limitations?.includes(mobileUnusedNote)
      ? [...(prevUnused.limitations || []), mobileUnusedNote]
      : prevUnused.limitations || [];

  const nonMobileFileCount = Object.values(nextFileMeta).filter((m) => !m?.platform).length;
  const mobileFileCount = mobilePart?.coverage?.files || 0;

  return {
    ...prev,
    mobile: detection || prev.mobile || null,
    nodes: mergedNodes,
    edges: [...edgeMap.values()],
    uiElements: nextUi,
    fileMeta: nextFileMeta,
    envRefs: nextEnvRefs,
    unused: {
      ...prevUnused,
      limitations: nextUnusedLimitations,
    },
    coverage: {
      ...(prev.coverage || {}),
      files: nonMobileFileCount + mobileFileCount,
      mobileFiles: mobileFileCount,
      truncated: Boolean(prev.coverage?.truncated || mobilePart?.coverage?.truncated),
      limitations: mergedLimitations,
    },
  };
}
