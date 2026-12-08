// Phase M3: Read-only loopback clients for Flutter VM Service & Android WebView DevTools sockets (zero external deps).
import { isLoopbackTarget } from './proxy.mjs';

/**
 * Extracts abstract Android WebView DevTools unix sockets from `cat /proc/net/unix` output.
 * Matches `@webview_devtools_remote_<pid>` and `@chrome_devtools_remote` only.
 */
export function parseAndroidWebViewSockets(procNetUnixOutput) {
  const sockets = [];
  const seen = new Set();
  for (const raw of String(procNetUnixOutput || '').split(/\r?\n/)) {
    const m = /@((?:webview_devtools_remote|chrome_devtools_remote)(?:_\d+)?)\b/.exec(raw);
    if (!m) continue;
    const name = m[1];
    if (seen.has(name)) continue;
    seen.add(name);
    const pidMatch = /_(\d+)$/.exec(name);
    sockets.push({
      socket: name,
      abstractArg: `localabstract:${name}`,
      pid: pidMatch ? Number(pidMatch[1]) : null,
    });
  }
  return sockets;
}

/**
 * Parses `flutter run --machine` JSON-lines output to extract loopback `app.debugPort` / `wsUri`.
 */
export function parseFlutterDebugUri(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('[')) return null;
  try {
    const arr = JSON.parse(trimmed);
    const ev = Array.isArray(arr) ? arr[0] : null;
    if (ev?.event === 'app.debugPort' && typeof ev.params?.wsUri === 'string') {
      const wsUri = ev.params.wsUri;
      const httpCheck = wsUri.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
      if (isLoopbackTarget(httpCheck)) return wsUri;
    }
  } catch {}
  return null;
}

/**
 * Queries a loopback Flutter VM Service (`ws://127.0.0.1:<port>/.../ws`) for VM & root widget creation locations
 * using Node 22 built-in WebSocket (read-only JSON-RPC 2.0, strict timeout).
 */
export async function queryFlutterVmService(wsUri, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 3000 } = {}) {
  if (typeof wsUri !== 'string' || !/^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/i.test(wsUri)) {
    throw new Error('Flutter VM Service URI must be a loopback ws:// endpoint.');
  }
  if (typeof WebSocketImpl !== 'function') {
    throw new Error('WebSocket implementation unavailable.');
  }

  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(wsUri);
    let settled = false;
    let id = 0;
    const pending = new Map();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      reject(new Error('Flutter VM Service request timed out.'));
    }, timeoutMs);

    const callRpc = (method, params = {}) =>
      new Promise((res, rej) => {
        const reqId = String(++id);
        pending.set(reqId, { res, rej });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params }));
      });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (msg.id && pending.has(String(msg.id))) {
          const { res, rej } = pending.get(String(msg.id));
          pending.delete(String(msg.id));
          if (msg.error) rej(new Error(msg.error.message || 'VM RPC error'));
          else res(msg.result);
        }
      } catch {}
    });

    ws.addEventListener('open', async () => {
      try {
        const vm = await callRpc('getVM');
        const mainIsolate = (vm?.isolates || [])[0] || null;
        let widgetTree = null;
        if (mainIsolate?.id) {
          try {
            widgetTree = await callRpc('ext.flutter.inspector.getRootWidgetSummaryTree', {
              isolateId: mainIsolate.id,
              objectGroup: 'open-view',
            });
          } catch {}
        }
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          resolve({
            basis: 'OBSERVED',
            vmVersion: vm?.version || null,
            isolateId: mainIsolate?.id || null,
            widgetTree,
          });
        }
      } catch (err) {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          reject(err);
        }
      }
    });

    ws.addEventListener('error', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new Error('Failed to connect to Flutter VM Service.'));
      }
    });
  });
}
