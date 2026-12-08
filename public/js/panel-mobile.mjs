import { state, $, hooks, escapeHtml, apiJson } from './state.mjs';
import { t } from './i18n.mjs';

let screenPollTimer = null;
let screenFetching = false;
let lastScreenEtag = '';
let uiTreeTimer = null;
let dragStart = null;

/** Pure helper: maps viewport pointer coordinates onto physical device screen pixels. */
export function mapPointToDevice(rect, clientX, clientY, screen) {
  if (!rect || !screen || !rect.width || !rect.height || !screen.w || !screen.h) return null;
  const rx = (clientX - rect.left) / rect.width;
  const ry = (clientY - rect.top) / rect.height;
  if (rx < 0 || rx > 1 || ry < 0 || ry > 1) return null;
  const x = Math.max(0, Math.min(screen.w - 1, Math.round(rx * screen.w)));
  const y = Math.max(0, Math.min(screen.h - 1, Math.round(ry * screen.h)));
  return { x, y };
}

/** Pure helper: scales Android UI bounds [x1, y1, x2, y2] onto rendered image box coordinates. */
export function scaleBounds(bounds, rect, screen) {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !rect || !screen || !screen.w || !screen.h) return null;
  const [x1, y1, x2, y2] = bounds;
  const sx = rect.width / screen.w;
  const sy = rect.height / screen.h;
  return {
    left: Math.round(x1 * sx * 10) / 10,
    top: Math.round(y1 * sy * 10) / 10,
    width: Math.max(2, Math.round((x2 - x1) * sx * 10) / 10),
    height: Math.max(2, Math.round((y2 - y1) * sy * 10) / 10),
  };
}

function activeDevice() {
  const devices = state.mobileStatus?.devices || [];
  const sel = state.mobileStatus?.selected || state.config?.mobile?.selectedDevice;
  return devices.find((d) => d.id === sel) || devices.find((d) => d.controllable) || devices[0] || null;
}

function setMobileStatusLine(msg, isError = false) {
  const el = $('mobile-status-msg');
  if (!el) return;
  el.textContent = msg || '';
  el.style.color = isError ? 'var(--error)' : 'var(--sub)';
}

function errorLabelFor(err) {
  const code = err?.code;
  if (code) {
    const key = `mobile.err.${code}`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return err?.message || t('mobile.err.CAPTURE_FAILED');
}

export async function refreshMobileStatus({ refreshDevices = false } = {}) {
  try {
    if (refreshDevices) {
      await apiJson('/api/mobile/devices?refresh=1');
    }
    const status = await apiJson('/api/mobile/status');
    state.mobileStatus = status;
    if (!state.viewerModeUserSet) {
      const hasCtrl = (status.devices || []).some((d) => d.controllable);
      if (!state.config.proxyRunning && hasCtrl) {
        state.viewerMode = 'device';
      }
    }
    hooks.updateModeChrome?.();
    renderMobileViewer();
    return status;
  } catch (err) {
    setMobileStatusLine(errorLabelFor(err), true);
    return null;
  }
}

async function fetchScreenOnce() {
  if (screenFetching) return;
  const dev = activeDevice();
  if (!dev || !dev.capabilities?.screen) return;
  if (state.viewerMode !== 'device' || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) return;
  const img = $('mobile-screen-img');
  if (!img) return;

  screenFetching = true;
  try {
    const headers = lastScreenEtag ? { 'If-None-Match': lastScreenEtag } : {};
    const res = await fetch(`/api/mobile/screen?device=${encodeURIComponent(dev.id)}`, {
      credentials: 'same-origin',
      headers,
    });
    if (res.status === 304) return;
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.code = data.code;
      setMobileStatusLine(errorLabelFor(err), true);
      return;
    }
    const etag = res.headers.get('ETag') || '';
    const w = Number(res.headers.get('X-Open-View-Width')) || state.mobileScreen.w;
    const h = Number(res.headers.get('X-Open-View-Height')) || state.mobileScreen.h;
    const blob = await res.blob();
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') {
        img.src = reader.result;
        img.classList.remove('ov-hidden');
      }
    };
    reader.readAsDataURL(blob);

    state.mobileScreen = { w, h, etag };
    const etagChanged = etag && etag !== lastScreenEtag;
    lastScreenEtag = etag;
    if (etagChanged && state.mobileMode === 'inspect' && dev.capabilities?.uiTree) {
      scheduleUiTreeFetch();
    }
  } catch (err) {
    setMobileStatusLine(errorLabelFor(err), true);
  } finally {
    screenFetching = false;
  }
}

function scheduleUiTreeFetch() {
  if (uiTreeTimer) clearTimeout(uiTreeTimer);
  uiTreeTimer = setTimeout(() => {
    uiTreeTimer = null;
    fetchUiTree();
  }, 800);
}

async function fetchUiTree() {
  const dev = activeDevice();
  if (!dev || !dev.capabilities?.uiTree) return;
  try {
    const tree = await apiJson(`/api/mobile/ui-tree?device=${encodeURIComponent(dev.id)}`);
    state.mobileUiTree = tree;
    if (tree?.screen?.w && tree?.screen?.h) {
      state.mobileScreen.w = tree.screen.w;
      state.mobileScreen.h = tree.screen.h;
    }
    renderUiTreeOverlay();
  } catch (err) {
    setMobileStatusLine(errorLabelFor(err), true);
  }
}

function renderUiTreeOverlay() {
  const overlay = $('mobile-overlay');
  const img = $('mobile-screen-img');
  if (!overlay || !img) return;
  if (state.mobileMode !== 'inspect' || !state.mobileUiTree?.nodes?.length) {
    overlay.innerHTML = '';
    return;
  }
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const screen = state.mobileUiTree.screen || state.mobileScreen;
  const hovered = state.mobileHoveredNodeId;
  const html = [];
  for (const node of state.mobileUiTree.nodes) {
    const box = scaleBounds(node.bounds, rect, screen);
    if (!box) continue;
    const isHit = node.id === hovered;
    const hasMatch = Boolean(node.match);
    if (!isHit && !node.clickable && !hasMatch) continue;
    const borderColor = isHit ? 'var(--accent)' : hasMatch ? 'rgba(76, 195, 138, 0.55)' : 'rgba(148, 163, 184, 0.28)';
    const bg = isHit ? 'rgba(56, 189, 248, 0.16)' : 'transparent';
    html.push(
      `<div class="ov-mobile-node-box" style="left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px;border-color:${borderColor};background:${bg};"></div>`,
    );
  }
  overlay.innerHTML = html.join('');
}

function findSmallestNodeAt(devicePt) {
  const nodes = state.mobileUiTree?.nodes || [];
  let best = null;
  let bestArea = Infinity;
  for (const n of nodes) {
    const [x1, y1, x2, y2] = n.bounds || [];
    if (devicePt.x >= x1 && devicePt.x <= x2 && devicePt.y >= y1 && devicePt.y <= y2) {
      const area = (x2 - x1) * (y2 - y1);
      if (area > 0 && area < bestArea) {
        bestArea = area;
        best = n;
      }
    }
  }
  return best;
}

function renderInspectReadout(node) {
  const box = $('mobile-inspect-readout');
  if (!box) return;
  if (!node) {
    box.classList.add('ov-hidden');
    return;
  }
  const matchHtml = node.match
    ? `<span class="ov-pill text-10 text-success">${escapeHtml(t('mobile.staticMatch', { confidence: node.match.confidence }))}</span>
       <span class="font-mono text-11 text-code">${escapeHtml(node.match.file)}:${node.match.line}</span>
       ${node.match.candidates > 1 ? `<span class="text-10 text-muted">(${escapeHtml(t('mobile.candidates', { count: node.match.candidates }))})</span>` : ''}`
    : `<span class="text-11 text-muted">${escapeHtml(t('mobile.noMatch'))}</span>`;
  box.innerHTML = `
    <div class="flex items-center gap-1-5 flex-wrap">
      <span class="ov-pill text-10 text-accent">${escapeHtml(t('mobile.observed'))}</span>
      <span class="font-mono font-semibold text-11">${escapeHtml(node.cls)}</span>
      ${node.resourceId ? `<span class="font-mono text-10 text-sub">${escapeHtml(node.resourceId)}</span>` : ''}
      ${node.text ? `<span class="text-11 text-ink">"${escapeHtml(node.text)}"</span>` : ''}
    </div>
    <div class="flex items-center gap-1-5 flex-wrap mt-1">${matchHtml}</div>`;
  box.classList.remove('ov-hidden');
}

export function stopMobilePolling() {
  if (screenPollTimer) {
    clearInterval(screenPollTimer);
    screenPollTimer = null;
  }
}

export function syncMobilePolling() {
  const dev = activeDevice();
  const shouldPoll =
    state.viewerMode === 'device' &&
    Boolean(dev && dev.capabilities?.screen) &&
    (typeof document === 'undefined' || document.visibilityState === 'visible');
  if (!shouldPoll) {
    stopMobilePolling();
    return;
  }
  if (!screenPollTimer) {
    fetchScreenOnce();
    screenPollTimer = setInterval(fetchScreenOnce, 500);
  }
}

export function renderMobileViewer() {
  const status = state.mobileStatus;
  const devices = status?.devices || [];
  const dev = activeDevice();

  // Populate device select
  const sel = $('mobile-device-select');
  if (sel) {
    if (!devices.length) {
      sel.innerHTML = `<option value="">${escapeHtml(t('mobile.deviceNone'))}</option>`;
    } else {
      sel.innerHTML = devices
        .map((d) => {
          const stKey = `mobile.deviceState.${d.state}`;
          const stLabel = t(stKey) === stKey ? d.state : t(stKey);
          const suffix = d.transport === 'tcp' ? ' [TCP]' : d.platform === 'ios' ? ' [iOS]' : '';
          return `<option value="${escapeHtml(d.id)}" ${dev && d.id === dev.id ? 'selected' : ''}>${escapeHtml(d.model)} (${escapeHtml(stLabel)})${suffix}</option>`;
        })
        .join('');
    }
  }

  // Mode toggle buttons
  const opBtn = $('mobile-mode-operate');
  const inBtn = $('mobile-mode-inspect');
  if (opBtn) opBtn.classList.toggle('is-on', state.mobileMode === 'operate');
  if (inBtn) inBtn.classList.toggle('is-on', state.mobileMode === 'inspect');

  const canInput = Boolean(dev?.capabilities?.input);
  const canTree = Boolean(dev?.capabilities?.uiTree);
  const canLogs = Boolean(dev?.capabilities?.logs);
  const isIosOnly = Boolean(dev && dev.platform === 'ios');

  for (const id of ['mobile-key-back', 'mobile-key-home', 'mobile-key-recents', 'mobile-text-input', 'mobile-text-send', 'mobile-reverse-btn']) {
    const el = $(id);
    if (el) el.disabled = !canInput;
  }
  if (inBtn) inBtn.disabled = !canTree;
  const logBtn = $('mobile-logs-toggle');
  if (logBtn) {
    logBtn.disabled = !canLogs;
    const streaming = Boolean(status?.logs?.streaming);
    logBtn.textContent = streaming ? t('mobile.logsStop') : t('mobile.logsStart');
    logBtn.classList.toggle('is-on', streaming);
  }
  const scopeSel = $('mobile-logs-scope');
  if (scopeSel) {
    scopeSel.disabled = !canLogs;
    if (status?.logs?.scope) scopeSel.value = status.logs.scope;
  }

  const hintEl = $('mobile-device-hint');
  if (hintEl) {
    if (isIosOnly) {
      hintEl.textContent = t('mobile.iosViewOnly');
      hintEl.classList.remove('ov-hidden');
    } else if (dev && dev.transport === 'tcp') {
      hintEl.textContent = t('mobile.deviceTcpBlocked');
      hintEl.classList.remove('ov-hidden');
    } else if (state.mobileUiTree?.truncated) {
      hintEl.textContent = t('mobile.treeTruncated');
      hintEl.classList.remove('ov-hidden');
    } else {
      hintEl.textContent = t('mobile.secureScreenHint');
      hintEl.classList.toggle('ov-hidden', !dev);
    }
  }

  const emptyBox = $('mobile-empty-state');
  const stageBox = $('mobile-device-stage');
  if (!dev || !dev.capabilities?.screen) {
    if (stageBox) stageBox.classList.add('ov-hidden');
    if (emptyBox) {
      emptyBox.classList.remove('ov-hidden');
      const reason = status?.reason || (dev ? 'DEVICE_NOT_CONTROLLABLE' : 'NO_DEVICE');
      const reasonMsg = t(`mobile.err.${reason}`);
      const tools = status?.tools || {};
      const toolRow = (label, info) => {
        const badge = info?.unsupportedPlatform
          ? t('mobile.err.PLATFORM_UNSUPPORTED')
          : info?.found
            ? t('mobile.toolFound')
            : t('mobile.toolMissing');
        const cls = info?.found ? 'text-success' : 'text-muted';
        return `<div class="flex items-center justify-between py-1 border-t text-xs">
          <span class="font-mono">${escapeHtml(label)}</span>
          <span class="${cls}">${escapeHtml(badge)}</span>
        </div>`;
      };
      const showWebBtn = Boolean(state.config?.proxyRunning || state.config?.mobile?.webPreview?.available);
      emptyBox.innerHTML = `
        <div class="p-3-5 rounded-xl border bg-card ov-stack-2" style="max-width:460px;width:100%;">
          <div class="text-sm font-semibold">${escapeHtml(reasonMsg)}</div>
          <div class="ov-stack-1">
            <div class="text-11 text-sub font-semibold">${escapeHtml(t('mobile.toolsTitle'))}</div>
            ${toolRow('adb (Android SDK)', tools.adb)}
            ${toolRow('xcrun (Xcode / macOS)', tools.xcrun)}
            ${toolRow('flutter', tools.flutter)}
          </div>
          <div class="flex items-center gap-2 flex-wrap pt-1">
            <button id="mobile-empty-refresh" class="ov-ctrl ov-ctrl-primary">${escapeHtml(t('mobile.deviceRefresh'))}</button>
            ${showWebBtn ? `<button id="mobile-empty-web" class="ov-ctrl">${escapeHtml(t('mobile.openWebPreview'))}</button>` : ''}
          </div>
        </div>`;
      $('mobile-empty-refresh')?.addEventListener('click', () => refreshMobileStatus({ refreshDevices: true }));
      $('mobile-empty-web')?.addEventListener('click', () => {
        state.viewerMode = 'web';
        state.viewerModeUserSet = true;
        hooks.updateModeChrome?.();
      });
    }
    stopMobilePolling();
    return;
  }

  if (emptyBox) emptyBox.classList.add('ov-hidden');
  if (stageBox) stageBox.classList.remove('ov-hidden');
  renderUiTreeOverlay();
  syncMobilePolling();
}

export function onMobileStreamMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.kind === 'mobile-devices' && Array.isArray(msg.devices)) {
    state.mobileStatus = { ...(state.mobileStatus || {}), devices: msg.devices, available: msg.devices.length > 0 };
    renderMobileViewer();
  } else if (msg.kind === 'mobile-log' && msg.item) {
    state.traces.mobileLogs = state.traces.mobileLogs || [];
    state.traces.mobileLogs.push(msg.item);
    if (state.traces.mobileLogs.length > 500) state.traces.mobileLogs.splice(0, state.traces.mobileLogs.length - 500);
  }
}

export function initMobileControls() {
  $('mobile-device-select')?.addEventListener('change', async (e) => {
    const id = e.target.value;
    lastScreenEtag = '';
    state.mobileUiTree = null;
    try {
      await apiJson('/api/mobile/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: id || null }),
      });
      await refreshMobileStatus({ refreshDevices: false });
    } catch (err) {
      setMobileStatusLine(errorLabelFor(err), true);
    }
  });

  $('mobile-device-refresh')?.addEventListener('click', () => refreshMobileStatus({ refreshDevices: true }));

  $('mobile-mode-operate')?.addEventListener('click', () => {
    state.mobileMode = 'operate';
    state.mobileHoveredNodeId = null;
    renderInspectReadout(null);
    renderMobileViewer();
  });
  $('mobile-mode-inspect')?.addEventListener('click', () => {
    state.mobileMode = 'inspect';
    renderMobileViewer();
    fetchUiTree();
  });

  const bindKey = (elId, keyName) => {
    $(elId)?.addEventListener('click', async () => {
      const dev = activeDevice();
      if (!dev) return;
      try {
        await apiJson('/api/mobile/input', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: dev.id, type: 'key', key: keyName }),
        });
        setMobileStatusLine('');
        setTimeout(fetchScreenOnce, 220);
      } catch (err) {
        setMobileStatusLine(errorLabelFor(err), true);
      }
    });
  };
  bindKey('mobile-key-back', 'back');
  bindKey('mobile-key-home', 'home');
  bindKey('mobile-key-recents', 'recents');

  $('mobile-screen-refresh')?.addEventListener('click', () => {
    lastScreenEtag = '';
    fetchScreenOnce();
    if (state.mobileMode === 'inspect') fetchUiTree();
  });

  $('mobile-screenshot-save')?.addEventListener('click', () => {
    const img = $('mobile-screen-img');
    if (!img?.src || !img.src.startsWith('data:image/png')) return;
    const a = document.createElement('a');
    a.href = img.src;
    a.download = `open-view-device-${Date.now()}.png`;
    a.click();
  });

  $('mobile-text-send')?.addEventListener('click', async () => {
    const dev = activeDevice();
    const input = $('mobile-text-input');
    if (!dev || !input) return;
    const text = input.value;
    if (!text) return;
    try {
      await apiJson('/api/mobile/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: dev.id, type: 'text', text }),
      });
      input.value = '';
      setMobileStatusLine('');
      setTimeout(fetchScreenOnce, 220);
    } catch (err) {
      setMobileStatusLine(errorLabelFor(err), true);
    }
  });

  $('mobile-reverse-btn')?.addEventListener('click', async () => {
    const dev = activeDevice();
    if (!dev) return;
    try {
      const res = await apiJson('/api/mobile/reverse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: dev.id, targets: ['studio', 'proxy', 'metro'] }),
      });
      setMobileStatusLine(t('mobile.reverseDone', { ports: (res.ports || []).join(', ') || '-' }));
    } catch (err) {
      setMobileStatusLine(errorLabelFor(err), true);
    }
  });

  $('mobile-logs-toggle')?.addEventListener('click', async () => {
    const dev = activeDevice();
    if (!dev) return;
    const streaming = Boolean(state.mobileStatus?.logs?.streaming);
    const scope = $('mobile-logs-scope')?.value === 'all' ? 'all' : 'app';
    try {
      await apiJson('/api/mobile/logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: dev.id, action: streaming ? 'stop' : 'start', scope }),
      });
      await refreshMobileStatus({ refreshDevices: false });
      if (!streaming && scope === 'all') setMobileStatusLine(t('mobile.logsScopeAllWarn'));
      else setMobileStatusLine('');
    } catch (err) {
      setMobileStatusLine(errorLabelFor(err), true);
    }
  });

  // Pointer interaction on device screen frame (operate: tap/swipe; inspect: hover/click UI tree -> source)
  const frame = $('mobile-screen-frame');
  if (frame) {
    frame.addEventListener('pointerdown', (e) => {
      const img = $('mobile-screen-img');
      if (!img || state.mobileMode !== 'operate') return;
      const rect = img.getBoundingClientRect();
      const pt = mapPointToDevice(rect, e.clientX, e.clientY, state.mobileScreen);
      if (!pt) return;
      dragStart = { clientX: e.clientX, clientY: e.clientY, pt, at: Date.now() };
    });

    frame.addEventListener('pointerup', async (e) => {
      const dev = activeDevice();
      const img = $('mobile-screen-img');
      if (!dev || !img) return;
      const rect = img.getBoundingClientRect();
      const pt = mapPointToDevice(rect, e.clientX, e.clientY, state.mobileScreen);

      if (state.mobileMode === 'inspect') {
        if (!pt) return;
        const hit = findSmallestNodeAt(pt);
        state.mobileHoveredNodeId = hit?.id || null;
        renderUiTreeOverlay();
        renderInspectReadout(hit);
        if (hit?.match?.file) {
          hooks.openSourceFile?.(hit.match.file, { lockedByUser: true, focusLine: hit.match.line || 1 });
          hooks.setTab?.('source');
        }
        return;
      }

      if (!dragStart || !pt) {
        dragStart = null;
        return;
      }
      const start = dragStart;
      dragStart = null;
      const dist = Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY);
      try {
        if (dist >= 12) {
          const dur = Math.max(80, Math.min(1200, Date.now() - start.at));
          await apiJson('/api/mobile/input', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              deviceId: dev.id,
              type: 'swipe',
              x: start.pt.x,
              y: start.pt.y,
              x2: pt.x,
              y2: pt.y,
              durationMs: dur,
            }),
          });
        } else {
          await apiJson('/api/mobile/input', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: dev.id, type: 'tap', x: pt.x, y: pt.y }),
          });
        }
        setMobileStatusLine('');
        setTimeout(fetchScreenOnce, 220);
      } catch (err) {
        setMobileStatusLine(errorLabelFor(err), true);
      }
    });

    frame.addEventListener('pointermove', (e) => {
      if (state.mobileMode !== 'inspect' || !state.mobileUiTree?.nodes?.length) return;
      const img = $('mobile-screen-img');
      if (!img) return;
      const rect = img.getBoundingClientRect();
      const pt = mapPointToDevice(rect, e.clientX, e.clientY, state.mobileScreen);
      if (!pt) return;
      const hit = findSmallestNodeAt(pt);
      if ((hit?.id || null) !== state.mobileHoveredNodeId) {
        state.mobileHoveredNodeId = hit?.id || null;
        renderUiTreeOverlay();
        renderInspectReadout(hit);
      }
    });
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => syncMobilePolling());
  }
}
