// Safe, zero-dependency local mobile device bridge (adb / xcrun simctl).
// Every host command uses execFile/spawn with shell:false and a strict argument whitelist.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile as cbExecFile, spawn as cpSpawn } from 'node:child_process';
import { redactStringValue } from './redact.mjs';
import { APP_ID_RE } from './mobile-detector.mjs';

export const ANDROID_SERIAL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const IOS_UDID_RE = /^[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}$/;
export const KEY_WHITELIST = {
  back: 'KEYCODE_BACK',
  home: 'KEYCODE_HOME',
  recents: 'KEYCODE_APP_SWITCH',
  enter: 'KEYCODE_ENTER',
  del: 'KEYCODE_DEL',
  tab: 'KEYCODE_TAB',
};
export const INPUT_TEXT_RE = /^[A-Za-z0-9 @._+\-,:/]{1,200}$/;

export const MOBILE_ERROR_CODES = [
  'ADB_NOT_FOUND',
  'XCRUN_NOT_FOUND',
  'FLUTTER_NOT_FOUND',
  'PLATFORM_UNSUPPORTED',
  'NO_DEVICE',
  'INVALID_DEVICE',
  'DEVICE_NOT_CONTROLLABLE',
  'APP_NOT_RUNNING',
  'RATE_LIMITED',
  'TEXT_UNSUPPORTED',
  'CAPTURE_FAILED',
  'INPUT_UNSUPPORTED',
];

function mobileError(code, message, statusCode = 400) {
  const err = new Error(message || code);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function isInsideDir(targetPath, dirPath) {
  if (!dirPath) return false;
  try {
    const rel = path.relative(fs.realpathSync(dirPath), targetPath);
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function resolveExecutable(candidate, projectRoot = null) {
  if (!candidate) return null;
  try {
    const st = fs.lstatSync(candidate);
    if (!st.isFile() && !st.isSymbolicLink()) return null;
    const real = fs.realpathSync(candidate);
    const rst = fs.statSync(real);
    if (!rst.isFile()) return null;
    if (projectRoot && isInsideDir(real, projectRoot)) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Finds absolute path to adb / xcrun / flutter using filesystem checks only (never executes binary).
 * Explicitly skips any candidate located inside projectRoot to prevent malicious repo shims.
 */
export function locateTool(name, { env = process.env, platform = process.platform, projectRoot = null } = {}) {
  const allowed = new Set(['adb', 'xcrun', 'flutter']);
  if (!allowed.has(name)) return null;
  if (name === 'xcrun' && platform !== 'darwin') return null;

  const isWin = platform === 'win32';
  const fileNames =
    name === 'adb'
      ? (isWin ? ['adb.exe'] : ['adb'])
      : name === 'flutter'
        ? (isWin ? ['flutter.bat', 'flutter.exe'] : ['flutter'])
        : ['xcrun'];

  const searchDirs = [];
  const pathKey = Object.keys(env || {}).find((k) => k.toUpperCase() === 'PATH');
  const rawPath = pathKey ? String(env[pathKey] || '') : '';
  const sep = isWin ? ';' : ':';
  for (const dir of rawPath.split(sep).map((s) => s.trim()).filter(Boolean)) {
    searchDirs.push(dir);
  }

  if (name === 'adb') {
    const sdkRoots = [env?.ANDROID_HOME, env?.ANDROID_SDK_ROOT].filter(Boolean);
    if (isWin && env?.LOCALAPPDATA) sdkRoots.push(path.join(env.LOCALAPPDATA, 'Android', 'Sdk'));
    if (platform === 'darwin' && env?.HOME) sdkRoots.push(path.join(env.HOME, 'Library', 'Android', 'sdk'));
    if (platform === 'linux' && env?.HOME) sdkRoots.push(path.join(env.HOME, 'Android', 'Sdk'));
    for (const r of sdkRoots) searchDirs.push(path.join(r, 'platform-tools'));
  } else if (name === 'xcrun') {
    searchDirs.push('/usr/bin');
  } else if (name === 'flutter') {
    if (env?.FLUTTER_ROOT) searchDirs.push(path.join(env.FLUTTER_ROOT, 'bin'));
    if (isWin && env?.USERPROFILE) searchDirs.push(path.join(env.USERPROFILE, 'flutter', 'bin'));
    if (env?.HOME) searchDirs.push(path.join(env.HOME, 'flutter', 'bin'));
  }

  for (const dir of searchDirs) {
    for (const fname of fileNames) {
      const resolved = resolveExecutable(path.join(dir, fname), projectRoot);
      if (resolved) return resolved;
    }
  }
  return null;
}

/** Default OS runner (execFile & spawn with shell: false). Tests inject a fake runner with the same interface. */
export function createExecRunner() {
  return {
    execFile(bin, args, { timeout = 5000, maxBuffer = 4 * 1024 * 1024, encoding = 'utf8' } = {}) {
      return new Promise((resolve, reject) => {
        cbExecFile(
          bin,
          args,
          { timeout, maxBuffer, encoding, shell: false, windowsHide: true },
          (err, stdout, stderr) => {
            if (err) {
              err.stdout = stdout;
              err.stderr = stderr;
              reject(err);
              return;
            }
            resolve({ stdout, stderr });
          },
        );
      });
    },
    spawn(bin, args) {
      return cpSpawn(bin, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    },
  };
}

export function parseAdbDevices(stdout) {
  const devices = [];
  const lines = String(stdout || '').replace(/\r\n/g, '\n').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const id = parts[0];
    const state = parts[1];
    const meta = {};
    for (const p of parts.slice(2)) {
      const idx = p.indexOf(':');
      if (idx > 0) meta[p.slice(0, idx)] = p.slice(idx + 1);
    }
    const isTcp = id.includes(':');
    const isEmulator = id.startsWith('emulator-');
    const validSerial = ANDROID_SERIAL_RE.test(id);
    const controllable = Boolean(!isTcp && validSerial && state === 'device');
    devices.push({
      id,
      platform: 'android',
      kind: isEmulator ? 'emulator' : 'device',
      state,
      model: meta.model || meta.device || id,
      transport: isTcp ? 'tcp' : (isEmulator ? 'emulator' : 'usb'),
      controllable,
      capabilities: {
        screen: controllable,
        input: controllable,
        uiTree: controllable,
        logs: controllable,
      },
    });
  }
  return devices;
}

export function parseSimctlDevices(jsonText) {
  let parsed = null;
  try {
    parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  } catch {
    return [];
  }
  const devices = [];
  const byRuntime = parsed?.devices && typeof parsed.devices === 'object' ? parsed.devices : {};
  for (const [runtime, list] of Object.entries(byRuntime)) {
    if (!Array.isArray(list)) continue;
    const runtimeLabel = String(runtime).split('.').pop() || runtime;
    for (const d of list) {
      if (!d || d.state !== 'Booted' || !IOS_UDID_RE.test(String(d.udid || ''))) continue;
      devices.push({
        id: d.udid,
        platform: 'ios',
        kind: 'simulator',
        state: 'Booted',
        model: d.name || d.udid,
        runtime: runtimeLabel,
        transport: 'simulator',
        controllable: true,
        capabilities: {
          screen: true,
          input: false,
          uiTree: false,
          logs: false,
        },
      });
    }
  }
  return devices;
}

function decodeXmlAttr(val) {
  return String(val || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseBounds(raw) {
  const m = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(String(raw || '').trim());
  if (!m) return null;
  const x1 = Number(m[1]);
  const y1 = Number(m[2]);
  const x2 = Number(m[3]);
  const y2 = Number(m[4]);
  if (x2 <= x1 || y2 <= y1) return null;
  return [x1, y1, x2, y2];
}

export function parseUiAutomatorXml(xml, { maxNodes = 1500 } = {}) {
  const src = String(xml || '');
  const nodes = [];
  let truncated = false;
  const nodeRe = /<node\b([^>]*?)\/?>/g;
  let idx = 0;

  for (const m of src.matchAll(nodeRe)) {
    if (nodes.length >= maxNodes) {
      truncated = true;
      break;
    }
    const attrText = m[1] || '';
    const attrs = {};
    for (const am of attrText.matchAll(/([a-zA-Z0-9_:-]+)\s*=\s*"([^"]*)"/g)) {
      attrs[am[1]] = decodeXmlAttr(am[2]);
    }
    const bounds = parseBounds(attrs.bounds);
    if (!bounds) continue;
    const isPassword = attrs.password === 'true';
    const rawText = isPassword ? '' : redactStringValue(attrs.text || '').slice(0, 140);
    const rawDesc = isPassword ? '' : redactStringValue(attrs['content-desc'] || '').slice(0, 140);
    nodes.push({
      id: `ui:${idx++}`,
      cls: String(attrs.class || '').split('.').pop() || 'View',
      text: rawText,
      desc: rawDesc,
      resourceId: String(attrs['resource-id'] || '').slice(0, 140),
      bounds,
      clickable: attrs.clickable === 'true',
      focused: attrs.focused === 'true',
      password: isPassword,
      match: null,
    });
  }
  return { nodes, truncated };
}

/**
 * Matches OBSERVED Android UI hierarchy nodes to STATIC source uiElements in 3 tiers:
 *   1) resourceId (:id/<name>) === ui.testId  -> confidence: 'id'
 *   2) desc === ui.ariaLabel                  -> confidence: 'label'
 *   3) text === ui.text                       -> confidence: 'text'
 */
export function matchUiNodesToSource(nodes, graph, { appId = null } = {}) {
  const flat = [];
  for (const [file, list] of Object.entries(graph?.uiElements || {})) {
    if (!Array.isArray(list)) continue;
    for (const el of list) {
      flat.push({ file, ...el });
    }
  }
  if (!flat.length) return (nodes || []).map((n) => ({ ...n, match: null }));

  return (nodes || []).map((node) => {
    const rid = String(node.resourceId || '');
    const idTail = rid.includes(':id/') ? rid.split(':id/').pop() : (rid.includes('/') ? rid.split('/').pop() : rid);
    const desc = String(node.desc || '').trim();
    const text = String(node.text || '').trim();

    let hits = [];
    let confidence = null;
    if (idTail) {
      hits = flat.filter((el) => el.testId && (el.testId === idTail || el.testId === rid || (appId && `${appId}:id/${el.testId}` === rid)));
      if (hits.length) confidence = 'id';
    }
    if (!hits.length && desc) {
      hits = flat.filter((el) => el.ariaLabel && String(el.ariaLabel).trim() === desc);
      if (hits.length) confidence = 'label';
    }
    if (!hits.length && text) {
      hits = flat.filter((el) => el.text && String(el.text).trim() === text);
      if (hits.length) confidence = 'text';
    }
    if (!hits.length) return { ...node, match: null };

    const first = hits[0];
    return {
      ...node,
      match: {
        basis: 'STATIC',
        confidence,
        candidates: hits.length,
        file: first.file,
        line: first.line || 1,
        tag: first.tag || null,
        handler: first.handlers?.[0] ? `${first.handlers[0].event} → ${first.handlers[0].targetName}` : null,
      },
    };
  });
}

export function redactLogLine(line) {
  const clean = redactStringValue(String(line ?? '').replace(/[\r\n]+/g, ' ').trim());
  return clean.length > 400 ? clean.slice(0, 400) + '…' : clean;
}

function readPngDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width > 0 && width <= 16384 && height > 0 && height <= 16384) return { width, height };
  return null;
}

function parseLogcatLine(raw) {
  const line = redactLogLine(raw);
  // threadtime format: 12-08 11:20:00.123  1234  5678 E TagName: message
  const m = /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\d+\s+([VDIWEFA])\s+([^:]+):\s*(.*)$/.exec(line);
  if (!m) return { ts: new Date().toISOString(), channel: 'LOGCAT', level: 'info', tag: 'adb', message: line };
  const lvlMap = { V: 'debug', D: 'debug', I: 'info', W: 'warn', E: 'error', F: 'error', A: 'error' };
  return {
    ts: new Date().toISOString(),
    channel: 'LOGCAT',
    level: lvlMap[m[1]] || 'info',
    tag: m[2].trim().slice(0, 48),
    message: m[3],
  };
}

export function createMobileBridge({
  projectRoot = null,
  detection = null,
  runner = createExecRunner(),
  tools = null,
  platform = process.platform,
  now = Date.now,
  allowedReversePorts = () => [],
  onLog = () => {},
  onDevicesChanged = () => {},
} = {}) {
  const resolvedTools = tools || {
    adb: locateTool('adb', { platform, projectRoot }),
    xcrun: locateTool('xcrun', { platform, projectRoot }),
    flutter: locateTool('flutter', { platform, projectRoot }),
  };

  let devicesCache = { at: 0, devices: [] };
  const screenCache = new Map();
  const screenInFlight = new Map();
  const wmSizeCache = new Map();
  const uiTreeCache = new Map();
  const uiTreeInFlight = new Map();
  const rateBuckets = new Map();
  const activeLogStreams = new Map();
  const reversedByDevice = new Map();
  let droppedLogCount = 0;

  function getTools() {
    return {
      adb: { found: Boolean(resolvedTools.adb), path: resolvedTools.adb || null },
      xcrun: {
        found: Boolean(resolvedTools.xcrun),
        path: resolvedTools.xcrun || null,
        unsupportedPlatform: platform !== 'darwin',
      },
      flutter: { found: Boolean(resolvedTools.flutter), path: resolvedTools.flutter || null },
    };
  }

  function checkRate(key, limitPerSec) {
    const tNow = now();
    let stamps = rateBuckets.get(key) || [];
    stamps = stamps.filter((ts) => tNow - ts < 1000);
    if (stamps.length >= limitPerSec) {
      rateBuckets.set(key, stamps);
      throw mobileError('RATE_LIMITED', 'Too many device commands per second.', 429);
    }
    stamps.push(tNow);
    rateBuckets.set(key, stamps);
  }

  async function listDevices({ refresh = false } = {}) {
    const tNow = now();
    if (!refresh && devicesCache.at > 0 && tNow - devicesCache.at < 2000) {
      return devicesCache.devices;
    }
    const list = [];
    if (resolvedTools.adb) {
      try {
        const { stdout } = await runner.execFile(resolvedTools.adb, ['devices', '-l'], { timeout: 3000 });
        list.push(...parseAdbDevices(stdout));
      } catch {}
    }
    if (resolvedTools.xcrun) {
      try {
        const { stdout } = await runner.execFile(
          resolvedTools.xcrun,
          ['simctl', 'list', 'devices', 'booted', '--json'],
          { timeout: 3000 },
        );
        list.push(...parseSimctlDevices(stdout));
      } catch {}
    }
    const prevKey = devicesCache.devices.map((d) => `${d.id}:${d.state}`).join(',');
    const nextKey = list.map((d) => `${d.id}:${d.state}`).join(',');
    devicesCache = { at: now(), devices: list };
    if (prevKey !== nextKey) onDevicesChanged(list);
    return list;
  }

  async function requireDevice(deviceId, { requireControllable = true, requireAndroid = false } = {}) {
    const id = String(deviceId || '').trim();
    const isAndroidId = ANDROID_SERIAL_RE.test(id);
    const isIosId = IOS_UDID_RE.test(id);
    if (!id || (!isAndroidId && !isIosId)) {
      throw mobileError('INVALID_DEVICE', 'Invalid mobile device identifier.', 400);
    }
    const devices = await listDevices();
    const dev = devices.find((d) => d.id === id);
    if (!dev) {
      if (!resolvedTools.adb && !resolvedTools.xcrun) {
        throw mobileError('ADB_NOT_FOUND', 'No mobile SDK tool (adb/xcrun) found.', 409);
      }
      throw mobileError('NO_DEVICE', 'Target device is not connected.', 409);
    }
    if (requireControllable && !dev.controllable) {
      throw mobileError('DEVICE_NOT_CONTROLLABLE', 'Device cannot be controlled in its current state or transport.', 409);
    }
    if (requireAndroid && dev.platform !== 'android') {
      throw mobileError('INPUT_UNSUPPORTED', 'Action is supported on Android adb devices only.', 400);
    }
    return dev;
  }

  async function getAndroidScreenSize(deviceId) {
    const cached = wmSizeCache.get(deviceId);
    if (cached && now() - cached.at < 30_000) return cached.size;
    const screen = screenCache.get(deviceId);
    if (screen?.width && screen?.height) {
      return { width: screen.width, height: screen.height };
    }
    try {
      const { stdout } = await runner.execFile(resolvedTools.adb, ['-s', deviceId, 'shell', 'wm', 'size'], { timeout: 3000 });
      const m = /(\d+)x(\d+)/.exec(String(stdout || ''));
      if (m) {
        const size = { width: Number(m[1]), height: Number(m[2]) };
        wmSizeCache.set(deviceId, { at: now(), size });
        return size;
      }
    } catch {}
    return { width: 1080, height: 2400 };
  }

  async function getScreen(deviceId) {
    const dev = await requireDevice(deviceId, { requireControllable: true });
    const cached = screenCache.get(dev.id);
    if (cached && now() - cached.at < 250) return cached.result;
    if (screenInFlight.has(dev.id)) return screenInFlight.get(dev.id);

    const p = (async () => {
      try {
        let png;
        if (dev.platform === 'android') {
          if (!resolvedTools.adb) throw mobileError('ADB_NOT_FOUND', 'adb not found.', 409);
          const { stdout } = await runner.execFile(
            resolvedTools.adb,
            ['-s', dev.id, 'exec-out', 'screencap', '-p'],
            { timeout: 5000, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' },
          );
          png = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
        } else {
          if (!resolvedTools.xcrun) throw mobileError('XCRUN_NOT_FOUND', 'xcrun not found.', 409);
          const { stdout } = await runner.execFile(
            resolvedTools.xcrun,
            ['simctl', 'io', dev.id, 'screenshot', '--type=png', '-'],
            { timeout: 5000, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' },
          );
          png = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
        }
        if (!png || png.length < 24) {
          throw mobileError('CAPTURE_FAILED', 'Screen capture returned empty or invalid PNG.', 502);
        }
        const dims = readPngDimensions(png) || (dev.platform === 'android' ? await getAndroidScreenSize(dev.id) : { width: 390, height: 844 });
        const etag = `"${crypto.createHash('sha1').update(png).digest('hex').slice(0, 20)}"`;
        const result = {
          png,
          etag,
          width: dims.width,
          height: dims.height,
          capturedAt: new Date(now()).toISOString(),
        };
        screenCache.set(dev.id, { at: now(), result });
        return result;
      } catch (err) {
        if (err.code && MOBILE_ERROR_CODES.includes(err.code)) throw err;
        throw mobileError('CAPTURE_FAILED', err.message || 'Screen capture failed.', 502);
      } finally {
        screenInFlight.delete(dev.id);
      }
    })();

    screenInFlight.set(dev.id, p);
    return p;
  }

  async function sendInput(deviceId, action = {}) {
    const dev = await requireDevice(deviceId, { requireControllable: true, requireAndroid: true });
    if (!resolvedTools.adb) throw mobileError('ADB_NOT_FOUND', 'adb not found.', 409);

    const type = String(action?.type || '');
    if (type === 'tap') {
      checkRate(`input:${dev.id}`, 10);
      const { width, height } = await getAndroidScreenSize(dev.id);
      const x = Number(action.x);
      const y = Number(action.y);
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height) {
        throw mobileError('INPUT_UNSUPPORTED', 'Tap coordinates out of screen bounds.', 400);
      }
      await runner.execFile(resolvedTools.adb, ['-s', dev.id, 'shell', 'input', 'tap', String(x), String(y)], { timeout: 3000 });
      return { ok: true };
    }

    if (type === 'swipe') {
      checkRate(`input:${dev.id}`, 10);
      const { width, height } = await getAndroidScreenSize(dev.id);
      const x1 = Number(action.x);
      const y1 = Number(action.y);
      const x2 = Number(action.x2);
      const y2 = Number(action.y2);
      const dur = Number(action.durationMs ?? 250);
      if (
        !Number.isInteger(x1) || !Number.isInteger(y1) ||
        !Number.isInteger(x2) || !Number.isInteger(y2) ||
        !Number.isInteger(dur) || dur < 50 || dur > 2000 ||
        x1 < 0 || x1 >= width || x2 < 0 || x2 >= width ||
        y1 < 0 || y1 >= height || y2 < 0 || y2 >= height
      ) {
        throw mobileError('INPUT_UNSUPPORTED', 'Swipe coordinates or duration out of range.', 400);
      }
      await runner.execFile(
        resolvedTools.adb,
        ['-s', dev.id, 'shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(dur)],
        { timeout: 4000 },
      );
      return { ok: true };
    }

    if (type === 'key') {
      checkRate(`input:${dev.id}`, 10);
      const keyName = String(action.key || '').toLowerCase();
      const keycode = KEY_WHITELIST[keyName];
      if (!keycode) {
        throw mobileError('INPUT_UNSUPPORTED', 'Key is not in allowed whitelist.', 400);
      }
      await runner.execFile(resolvedTools.adb, ['-s', dev.id, 'shell', 'input', 'keyevent', keycode], { timeout: 3000 });
      return { ok: true };
    }

    if (type === 'text') {
      checkRate(`text:${dev.id}`, 5);
      const text = typeof action.text === 'string' ? action.text : '';
      if (!INPUT_TEXT_RE.test(text)) {
        throw mobileError('TEXT_UNSUPPORTED', 'Only basic ASCII characters (1-200 chars) are supported by adb input text.', 400);
      }
      const encoded = text.replace(/ /g, '%s');
      await runner.execFile(resolvedTools.adb, ['-s', dev.id, 'shell', 'input', 'text', encoded], { timeout: 3000 });
      return { ok: true, length: text.length };
    }

    throw mobileError('INPUT_UNSUPPORTED', 'Unknown input action type.', 400);
  }

  async function getUiTree(deviceId, { graph = null } = {}) {
    const dev = await requireDevice(deviceId, { requireControllable: true, requireAndroid: true });
    if (!resolvedTools.adb) throw mobileError('ADB_NOT_FOUND', 'adb not found.', 409);

    const cached = uiTreeCache.get(dev.id);
    if (cached && now() - cached.at < 1000) {
      const matched = matchUiNodesToSource(cached.rawNodes, graph, { appId: detection?.appIds?.android || null });
      return { ...cached.meta, nodes: matched };
    }
    if (uiTreeInFlight.has(dev.id)) return uiTreeInFlight.get(dev.id);

    const p = (async () => {
      try {
        const { stdout } = await runner.execFile(
          resolvedTools.adb,
          ['-s', dev.id, 'exec-out', 'uiautomator', 'dump', '/dev/tty'],
          { timeout: 8000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
        );
        const { nodes: rawNodes, truncated } = parseUiAutomatorXml(stdout, { maxNodes: 1500 });
        const size = await getAndroidScreenSize(dev.id);
        const meta = {
          basis: 'OBSERVED',
          capturedAt: new Date(now()).toISOString(),
          screen: { w: size.width, h: size.height },
          truncated,
        };
        uiTreeCache.set(dev.id, { at: now(), rawNodes, meta });
        const nodes = matchUiNodesToSource(rawNodes, graph, { appId: detection?.appIds?.android || null });
        return { ...meta, nodes };
      } catch (err) {
        if (err.code && MOBILE_ERROR_CODES.includes(err.code)) throw err;
        throw mobileError('CAPTURE_FAILED', err.message || 'UI hierarchy dump failed.', 502);
      } finally {
        uiTreeInFlight.delete(dev.id);
      }
    })();

    uiTreeInFlight.set(dev.id, p);
    return p;
  }

  async function startLogStream(deviceId, { scope = 'app' } = {}) {
    const dev = await requireDevice(deviceId, { requireControllable: true, requireAndroid: true });
    if (!resolvedTools.adb) throw mobileError('ADB_NOT_FOUND', 'adb not found.', 409);

    stopLogStream(dev.id);

    const cleanScope = scope === 'all' ? 'all' : 'app';
    const spawnArgs = ['-s', dev.id, 'logcat', '-v', 'threadtime', '-T', '1'];

    if (cleanScope === 'app') {
      const appId = detection?.appIds?.android || null;
      if (!appId || !APP_ID_RE.test(appId)) {
        throw mobileError('APP_NOT_RUNNING', 'Android applicationId not detected for app-scoped logcat.', 409);
      }
      let pid = null;
      try {
        const { stdout } = await runner.execFile(resolvedTools.adb, ['-s', dev.id, 'shell', 'pidof', appId], { timeout: 3000 });
        const firstToken = String(stdout || '').trim().split(/\s+/)[0];
        if (/^\d+$/.test(firstToken)) pid = firstToken;
      } catch {}
      if (!pid) {
        throw mobileError('APP_NOT_RUNNING', `App (${appId}) is not running on ${dev.id}.`, 409);
      }
      spawnArgs.push(`--pid=${pid}`);
    }

    const child = runner.spawn(resolvedTools.adb, spawnArgs);
    let buf = '';
    let secWindow = Math.floor(now() / 1000);
    let secCount = 0;

    const handleLine = (rawLine) => {
      if (!rawLine || !rawLine.trim()) return;
      const curSec = Math.floor(now() / 1000);
      if (curSec !== secWindow) {
        secWindow = curSec;
        secCount = 0;
      }
      if (secCount >= 60) {
        droppedLogCount += 1;
        return;
      }
      secCount += 1;
      onLog(parseLogcatLine(rawLine));
    };

    child.stdout?.on('data', (chunk) => {
      buf += String(chunk || '');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const ln of lines) handleLine(ln);
    });
    child.on?.('exit', () => {
      if (activeLogStreams.get(dev.id)?.child === child) {
        activeLogStreams.delete(dev.id);
      }
    });

    activeLogStreams.set(dev.id, { child, scope: cleanScope });
    return { streaming: true, scope: cleanScope };
  }

  function stopLogStream(deviceId = null) {
    if (deviceId) {
      const entry = activeLogStreams.get(deviceId);
      if (entry) {
        try { entry.child.kill?.(); } catch {}
        activeLogStreams.delete(deviceId);
      }
      return { streaming: false };
    }
    for (const [id, entry] of activeLogStreams.entries()) {
      try { entry.child.kill?.(); } catch {}
      activeLogStreams.delete(id);
    }
    return { streaming: false };
  }

  async function reversePorts(deviceId, ports = []) {
    const dev = await requireDevice(deviceId, { requireControllable: true, requireAndroid: true });
    if (!resolvedTools.adb) throw mobileError('ADB_NOT_FOUND', 'adb not found.', 409);
    const allowedSet = new Set((allowedReversePorts() || []).filter((p) => Number.isInteger(p) && p >= 1024 && p <= 65535));
    const applied = [];
    for (const rawPort of ports) {
      const p = Number(rawPort);
      if (!Number.isInteger(p) || !allowedSet.has(p)) continue;
      await runner.execFile(resolvedTools.adb, ['-s', dev.id, 'reverse', `tcp:${p}`, `tcp:${p}`], { timeout: 3000 });
      applied.push(p);
      if (!reversedByDevice.has(dev.id)) reversedByDevice.set(dev.id, new Set());
      reversedByDevice.get(dev.id).add(p);
    }
    return { ok: true, ports: applied };
  }

  function getLogStatus() {
    const first = [...activeLogStreams.entries()][0];
    return {
      streaming: Boolean(first),
      deviceId: first ? first[0] : null,
      scope: first ? first[1].scope : 'app',
      dropped: droppedLogCount,
    };
  }

  async function close() {
    stopLogStream(null);
    if (resolvedTools.adb) {
      for (const [devId, portSet] of reversedByDevice.entries()) {
        for (const p of portSet) {
          try {
            await runner.execFile(resolvedTools.adb, ['-s', devId, 'reverse', '--remove', `tcp:${p}`], { timeout: 2000 });
          } catch {}
        }
      }
    }
    reversedByDevice.clear();
    screenCache.clear();
    uiTreeCache.clear();
  }

  return {
    getTools,
    listDevices,
    getScreen,
    sendInput,
    getUiTree,
    startLogStream,
    stopLogStream,
    reversePorts,
    getLogStatus,
    close,
  };
}
