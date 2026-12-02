import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackTarget(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function parseTarget(rawUrl) {
  if (!isLoopbackTarget(rawUrl)) {
    throw new Error('Only loopback HTTP/HTTPS targets (127.0.0.1, localhost, ::1) are allowed.');
  }
  const u = new URL(rawUrl.trim());
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  return {
    origin: u.origin,
    protocol: u.protocol,
    hostname: u.hostname,
    port,
    hostHeader: u.host,
  };
}

function isStaticAssetPath(urlPath) {
  return (
    urlPath.startsWith('/_next/static/') ||
    urlPath.startsWith('/__nextjs') ||
    urlPath.startsWith('/@vite/') ||
    urlPath.includes('hot-update.json') ||
    urlPath === '/favicon.ico' ||
    /\.(css|js|mjs|map|png|jpg|jpeg|gif|svg|webp|ico|woff2?|ttf)$/i.test(urlPath)
  );
}

function matchStaticApi(reqPath, graph) {
  const clean = String(reqPath || '/').split('?')[0].replace(/\/+$/, '') || '/';
  const cleanSegs = clean.split('/').filter(Boolean);
  if (!graph || !Array.isArray(graph.nodes)) return null;

  const apiNodes = graph.nodes.filter((n) => n.kind === 'api');
  let matched = null;
  for (const api of apiNodes) {
    const labelClean = String(api.label || '').replace(/\/+$/, '') || '/';
    if (labelClean === clean) {
      matched = api;
      break;
    }
    const segs = labelClean.split('/').filter(Boolean);
    if (segs.length !== cleanSegs.length) continue;
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      if ((segs[i].startsWith('[') && segs[i].endsWith(']')) || segs[i].startsWith(':')) continue;
      if (segs[i] !== cleanSegs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matched = api;
      break;
    }
  }
  if (!matched) return null;

  const dbOps = graph.nodes.filter((n) => n.kind === 'db-op' && n.path === matched.path);
  return {
    matchedApiRoute: matched.label,
    matchedFile: matched.path,
    hasStaticLock: dbOps.some((d) => d.hasLock),
    hasStaticTx: dbOps.some((d) => d.inTransaction || d.opKind === 'transaction'),
  };
}

function sanitizeCsp(cspValue) {
  if (typeof cspValue !== 'string') return '';
  return cspValue
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d && !/^frame-ancestors\b/i.test(d))
    .join('; ');
}

function escapeHtmlSimple(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripOvSessionCookie(cookieHeader) {
  if (!cookieHeader) return '';
  return String(cookieHeader)
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && !/^ov_session=/i.test(p))
    .join('; ');
}

function decompressBody(buf, encoding, allowPartial = false) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buf;
  const opts = allowPartial ? { finishFlush: zlib.constants.Z_SYNC_FLUSH } : undefined;
  if (enc.includes('gzip')) return zlib.gunzipSync(buf, opts);
  if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  if (enc.includes('deflate')) return zlib.inflateSync(buf, opts);
  return buf;
}

function makeBridgeTag(uiOrigin, nonce) {
  return `<script src="/__open_view__/bridge.js" data-ov-origin="${escapeHtmlSimple(uiOrigin)}" data-ov-nonce="${escapeHtmlSimple(nonce)}"><\/script>`;
}

function injectBridgeIntoHtml(html, uiOrigin, nonce) {
  const tag = makeBridgeTag(uiOrigin, nonce);
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, tag + '</body>');
  }
  if (/<\/html>/i.test(html)) {
    return html.replace(/<\/html>/i, tag + '</html>');
  }
  return html + tag;
}

export function createHtmlBridgeInjectorStream(uiOrigin, nonce) {
  const tag = makeBridgeTag(uiOrigin, nonce);
  const decoder = new StringDecoder('utf8');
  let tail = '';
  let injected = false;
  const TAIL_KEEP = 24;

  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        const text = tail + decoder.write(chunk);
        if (injected) {
          tail = '';
          cb(null, Buffer.from(text, 'utf8'));
          return;
        }
        const m = /<\/body>/i.exec(text);
        if (m) {
          injected = true;
          tail = '';
          const out = text.slice(0, m.index) + tag + text.slice(m.index);
          cb(null, Buffer.from(out, 'utf8'));
          return;
        }
        if (text.length > TAIL_KEEP) {
          const emitPart = text.slice(0, text.length - TAIL_KEEP);
          tail = text.slice(text.length - TAIL_KEEP);
          cb(null, Buffer.from(emitPart, 'utf8'));
        } else {
          tail = text;
          cb();
        }
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      try {
        const text = tail + decoder.end();
        tail = '';
        if (injected) {
          if (text) this.push(Buffer.from(text, 'utf8'));
          cb();
          return;
        }
        injected = true;
        this.push(Buffer.from(injectBridgeIntoHtml(text, uiOrigin, nonce), 'utf8'));
        cb();
      } catch (err) {
        cb(err);
      }
    },
  });
}

export function buildBridgeScript() {
  return `(function () {
  if (window.__OPEN_VIEW_BRIDGE_READY__) return;
  window.__OPEN_VIEW_BRIDGE_READY__ = true;

  var scriptEl = document.currentScript;
  var UI_ORIGIN = (scriptEl && scriptEl.getAttribute('data-ov-origin')) || '';
  var NONCE = (scriptEl && scriptEl.getAttribute('data-ov-nonce')) || '';
  function isAllowedUiOrigin(origin) {
    if (!origin || !UI_ORIGIN) return false;
    if (UI_ORIGIN === '*') return true;
    if (origin === UI_ORIGIN) return true;
    try {
      var a = new URL(origin);
      var b = new URL(UI_ORIGIN);
      var loopA = a.hostname === '127.0.0.1' || a.hostname === 'localhost';
      var loopB = b.hostname === '127.0.0.1' || b.hostname === 'localhost';
      return loopA && loopB && a.protocol === b.protocol && a.port === b.port;
    } catch (_) {
      return false;
    }
  }
  try {
    if (document.referrer) {
      var refOrigin = new URL(document.referrer).origin;
      if (isAllowedUiOrigin(refOrigin)) UI_ORIGIN = refOrigin;
    }
  } catch (_) {}
  var IS_STANDALONE = (function () {
    try { return window.parent === window; } catch (_) { return true; }
  })();
  var inspectEnabled = true;
  var hoverTimer = null;
  var inputTimer = null;
  var lastHoverKey = null;
  var altUsedForPin = false;
  var prevElValues = new WeakMap();
  var beaconFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  function post(type, payload) {
    try {
      if (window.parent && window.parent !== window) {
        if (UI_ORIGIN) {
          window.parent.postMessage({ channel: 'open-view', nonce: NONCE, type: type, payload: payload }, UI_ORIGIN);
        }
        return;
      }
      if (IS_STANDALONE && beaconFetch && NONCE && type !== 'hover' && type !== 'hover-clear' && type !== 'hover-leave') {
        beaconFetch('/__open_view__/events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-open-view-nonce': NONCE },
          body: JSON.stringify({ type: type, payload: payload }),
          keepalive: true
        }).catch(function () {});
      }
    } catch (_) {}
  }

  // Standalone Shadow DOM Floating Pill + Mini Hover HUD (ONLY when directly visiting proxy tab)
  var hudUpdateFn = null;
  var hudHideFn = null;
  if (IS_STANDALONE) {
    var hudHost = document.createElement('div');
    hudHost.id = '__ov_standalone_host__';
    hudHost.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;font-family:system-ui,-apple-system,sans-serif;';
    var shadow = hudHost.attachShadow({ mode: 'open' });
    var hudStyle = document.createElement('style');
    hudStyle.textContent = [
      '.ov-sa-wrap{display:flex;flex-direction:column;align-items:flex-end;gap:8px;font-size:12px;color:#f3f4f6;}',
      '.ov-sa-card{display:none;width:300px;background:#131924;border:1px solid #60a5fa;border-radius:10px;padding:10px;box-shadow:0 16px 32px rgba(0,0,0,0.45);}',
      '.ov-sa-row{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px;}',
      '.ov-sa-badge{font-size:11px;padding:1px 6px;border-radius:4px;border:1px solid #60a5fa;color:#60a5fa;font-family:ui-monospace,monospace;}',
      '.ov-sa-tag{font-size:11px;padding:1px 6px;border-radius:4px;background:#1a2230;color:#cbd5e1;font-family:ui-monospace,monospace;}',
      '.ov-sa-text{color:#9ca3af;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.ov-sa-pill{display:flex;align-items:center;gap:8px;background:#131924;border:1px solid #2d3340;border-radius:9999px;padding:6px 10px;box-shadow:0 10px 24px rgba(0,0,0,0.4);}',
      '.ov-sa-btn{background:#60a5fa;color:#0b1120;border:0;border-radius:9999px;padding:3px 9px;font-size:11px;font-weight:700;cursor:pointer;}',
      '.ov-sa-btn.off{background:#1a2230;color:#9ca3af;border:1px solid #2d3340;}',
      '.ov-sa-link{color:#60a5fa;text-decoration:none;font-size:11.5px;font-weight:600;}',
      '.ov-sa-link:hover{text-decoration:underline;}'
    ].join('');
    shadow.appendChild(hudStyle);

    var wrap = document.createElement('div');
    wrap.className = 'ov-sa-wrap';

    var card = document.createElement('div');
    card.className = 'ov-sa-card';
    var cardRow = document.createElement('div');
    cardRow.className = 'ov-sa-row';
    var cardComp = document.createElement('span');
    cardComp.className = 'ov-sa-badge';
    var cardTag = document.createElement('span');
    cardTag.className = 'ov-sa-tag';
    cardRow.appendChild(cardComp);
    cardRow.appendChild(cardTag);
    var cardMeta = document.createElement('div');
    cardMeta.className = 'ov-sa-text';
    var cardText = document.createElement('div');
    cardText.className = 'ov-sa-text';
    card.appendChild(cardRow);
    card.appendChild(cardMeta);
    card.appendChild(cardText);

    var pill = document.createElement('div');
    pill.className = 'ov-sa-pill';
    var toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'ov-sa-btn';
    toggleBtn.textContent = '검사 ON';
    toggleBtn.addEventListener('click', function () {
      inspectEnabled = !inspectEnabled;
      toggleBtn.textContent = inspectEnabled ? '검사 ON' : '검사 OFF';
      toggleBtn.className = inspectEnabled ? 'ov-sa-btn' : 'ov-sa-btn off';
      if (!inspectEnabled) { hideOverlay(); if (hudHideFn) hudHideFn(); }
    });
    pill.appendChild(toggleBtn);
    if (UI_ORIGIN) {
      var studioLink = document.createElement('a');
      studioLink.className = 'ov-sa-link';
      studioLink.href = UI_ORIGIN + '/';
      studioLink.target = '_blank';
      studioLink.rel = 'noopener noreferrer';
      studioLink.textContent = 'Open View Studio ↗';
      pill.appendChild(studioLink);
    }

    wrap.appendChild(card);
    wrap.appendChild(pill);
    shadow.appendChild(wrap);

    function mountStandaloneHud() {
      if (!hudHost.parentNode && document.body) document.body.appendChild(hudHost);
    }
    if (document.body) mountStandaloneHud();
    else window.addEventListener('DOMContentLoaded', mountStandaloneHud);

    hudUpdateFn = function (payload) {
      mountStandaloneHud();
      cardComp.textContent = payload.reactComponent || payload.role || 'DOM';
      cardTag.textContent = '<' + payload.tag + '>';
      var handlerTxt = payload.handlers && payload.handlers.length ? payload.handlers[0].event + ' -> ' + payload.handlers[0].targetName : '';
      cardMeta.textContent = payload.href ? ('href=' + payload.href) : (handlerTxt || payload.route);
      cardText.textContent = payload.text || payload.id || '(텍스트 없음)';
      card.style.display = 'block';
    };
    hudHideFn = function () {
      card.style.display = 'none';
    };
  }

  // Non-intrusive fixed highlight overlay (never alters target DOM layout)
  var box = document.createElement('div');
  box.id = '__ov_hover_box__';
  box.setAttribute('aria-hidden', 'true');
  box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;display:none;border-radius:4px;box-sizing:border-box;transition:top 60ms,left 60ms,width 60ms,height 60ms;';
  function mountBox() {
    if (!box.parentNode && document.body) document.body.appendChild(box);
  }
  if (document.body) mountBox();
  else window.addEventListener('DOMContentLoaded', mountBox);

  var ROLE_COLORS = {
    interactive: { border: '2px solid #2563eb', shadow: '0 0 0 4px rgba(37,99,235,0.16)' },
    text: { border: '2px solid #6366f1', shadow: '0 0 0 3px rgba(99,102,241,0.15)' },
    container: { border: '2px dashed #0d9488', shadow: '0 0 0 4px rgba(13,148,136,0.12)' }
  };

  function showOverlay(el, role) {
    if (!el || !el.getBoundingClientRect) return;
    mountBox();
    var r = el.getBoundingClientRect();
    var style = ROLE_COLORS[role] || ROLE_COLORS.container;
    box.style.display = 'block';
    box.style.left = Math.max(0, r.left) + 'px';
    box.style.top = Math.max(0, r.top) + 'px';
    box.style.width = Math.max(4, r.width) + 'px';
    box.style.height = Math.max(4, r.height) + 'px';
    box.style.border = style.border;
    box.style.boxShadow = style.shadow;
  }

  function hideOverlay() {
    box.style.display = 'none';
  }

  function classifyRole(el) {
    if (!el || !el.tagName) return 'container';
    var tag = el.tagName.toLowerCase();
    var roleAttr = (el.getAttribute && el.getAttribute('role')) || '';
    if (tag === 'button' || tag === 'a' || tag === 'input' || tag === 'select' || tag === 'textarea' || roleAttr === 'button' || roleAttr === 'link' || roleAttr === 'checkbox') {
      return 'interactive';
    }
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6' || tag === 'p' || tag === 'span' || tag === 'label' || tag === 'strong' || tag === 'em' || tag === 'small') {
      return 'text';
    }
    return 'container';
  }

  function inspectReactFiber(el) {
    var result = { reactComponent: null, debugSource: null, handlers: [] };
    try {
      var keys = Object.keys(el);
      var fiberKey = null;
      var propsKey = null;
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].indexOf('__reactFiber$') === 0 || keys[i].indexOf('__reactInternalInstance$') === 0) fiberKey = keys[i];
        else if (keys[i].indexOf('__reactProps$') === 0) propsKey = keys[i];
      }
      if (propsKey && el[propsKey] && typeof el[propsKey] === 'object') {
        var props = el[propsKey];
        var propNames = Object.keys(props);
        for (var j = 0; j < propNames.length; j++) {
          var pn = propNames[j];
          if (/^on[A-Z]/.test(pn) && typeof props[pn] === 'function') {
            result.handlers.push({ event: pn, targetName: props[pn].name || 'inline handler' });
          }
        }
      }
      if (fiberKey && el[fiberKey]) {
        var cur = el[fiberKey];
        if (cur._debugSource) {
          result.debugSource = { fileName: String(cur._debugSource.fileName || ''), lineNumber: Number(cur._debugSource.lineNumber || 0) || null };
        }
        var hops = 0;
        while (cur && hops < 8) {
          if (cur.type && typeof cur.type === 'function') {
            result.reactComponent = cur.type.displayName || cur.type.name || null;
            if (!result.debugSource && cur._debugSource) {
              result.debugSource = { fileName: String(cur._debugSource.fileName || ''), lineNumber: Number(cur._debugSource.lineNumber || 0) || null };
            }
            if (result.reactComponent) break;
          }
          cur = cur._debugOwner || cur.return;
          hops++;
        }
      }
    } catch (_) {}
    return result;
  }

  function buildPayload(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : 'div';
    var role = classifyRole(el);
    var r = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    var id = el.id || null;
    var name = (el.getAttribute && el.getAttribute('name')) || null;
    var autocomplete = (el.getAttribute && el.getAttribute('autocomplete')) || '';
    var inputType = (tag === 'input' && el.type) ? String(el.type).toLowerCase() : null;
    var isSecretInput = inputType === 'password' || /pass|secret|token|auth|key|credential|jwt|session|ssn|card|cvv|cvc/i.test((name || '') + ' ' + (id || '') + ' ' + autocomplete);
    var text = '';
    if (el.textContent) {
      text = String(el.textContent).replace(/\\s+/g, ' ').trim().slice(0, 120);
    }
    var val = null;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (inputType === 'checkbox' || inputType === 'radio') val = Boolean(el.checked);
      else if (isSecretInput) val = '[REDACTED len=' + String(el.value || '').length + ']';
      else val = String(el.value || '').slice(0, 120);
    }
    var href = el.getAttribute ? el.getAttribute('href') : null;
    var ariaLabel = el.getAttribute ? el.getAttribute('aria-label') : null;
    var dataUiFeature = el.getAttribute ? el.getAttribute('data-ui-feature') : null;
    var placeholder = el.getAttribute ? el.getAttribute('placeholder') : null;
    var ovSrc = el.getAttribute ? el.getAttribute('data-ov-src') : null;
    var rawCls = typeof el.className === 'string' ? el.className : ((el.getAttribute && el.getAttribute('class')) || '');
    var cls = String(rawCls || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
    var reactInfo = inspectReactFiber(el);
    var inspectKey = [tag, id || '', name || '', href || '', ovSrc || '', role, text.slice(0, 28)].join('|');
    return {
      inspectKey: inspectKey,
      tag: tag,
      role: role,
      id: id,
      name: name,
      inputType: inputType,
      isSecretInput: isSecretInput,
      text: text.slice(0, 70),
      value: val,
      checked: typeof el.checked === 'boolean' ? el.checked : null,
      href: href,
      ariaLabel: ariaLabel,
      dataUiFeature: dataUiFeature,
      placeholder: placeholder,
      ovSrc: ovSrc,
      className: cls,
      route: location.pathname,
      rect: { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      reactComponent: reactInfo.reactComponent,
      debugSource: reactInfo.debugSource,
      handlers: reactInfo.handlers
    };
  }

  function findInspectableTarget(start) {
    var el = start;
    while (el && el !== document.documentElement) {
      if (el.id === '__ov_hover_box__' || el.id === '__ov_standalone_host__') return null;
      if (el.tagName) return el;
      el = el.parentElement;
    }
    return document.body || start;
  }

  document.addEventListener('mouseover', function (e) {
    if (!inspectEnabled) return;
    var target = findInspectableTarget(e.target);
    if (!target) return;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(function () {
      var payload = buildPayload(target);
      showOverlay(target, payload.role);
      if (hudUpdateFn) hudUpdateFn(payload);
      if (payload.inspectKey !== lastHoverKey) {
        lastHoverKey = payload.inspectKey;
        post('hover', payload);
      }
    }, 130);
  }, true);

  document.documentElement.addEventListener('mouseleave', function () {
    clearTimeout(hoverTimer);
    lastHoverKey = null;
    hideOverlay();
    if (hudHideFn) hudHideFn();
    post('hover-leave', { route: location.pathname });
  });

  document.addEventListener('click', function (e) {
    var target = findInspectableTarget(e.target);
    if (!target) return;
    if (e.altKey) {
      altUsedForPin = true;
      e.preventDefault();
      e.stopPropagation();
      var pinPayload = buildPayload(target);
      showOverlay(target, pinPayload.role);
      if (hudUpdateFn) hudUpdateFn(pinPayload);
      post('pin-hover', pinPayload);
      return;
    }
    var payload = buildPayload(target);
    payload.eventType = 'click';
    post('interaction', payload);
  }, true);

  document.addEventListener('keyup', function (e) {
    if (e.key === 'Alt' && altUsedForPin) {
      e.preventDefault();
      altUsedForPin = false;
    }
  }, true);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && window.parent && window.parent !== window) {
      post('key', { key: 'Escape' });
    }
  }, true);

  document.addEventListener('focusin', function (e) {
    if (!inspectEnabled) return;
    var target = findInspectableTarget(e.target);
    if (!target) return;
    var payload = buildPayload(target);
    payload.eventType = 'focus';
    if (target.tagName && /^(INPUT|TEXTAREA|SELECT)$/i.test(target.tagName)) {
      prevElValues.set(target, payload.value);
    }
    post('interaction', payload);
  }, true);

  document.addEventListener('change', function (e) {
    var target = findInspectableTarget(e.target);
    if (!target) return;
    var payload = buildPayload(target);
    var before = prevElValues.has(target) ? prevElValues.get(target) : null;
    prevElValues.set(target, payload.value);
    payload.eventType = 'change';
    payload.stateDelta = { before: before, after: payload.value };
    post('interaction', payload);
  }, true);

  document.addEventListener('input', function (e) {
    var target = findInspectableTarget(e.target);
    if (!target) return;
    clearTimeout(inputTimer);
    inputTimer = setTimeout(function () {
      var payload = buildPayload(target);
      var before = prevElValues.has(target) ? prevElValues.get(target) : null;
      prevElValues.set(target, payload.value);
      payload.eventType = 'input';
      payload.stateDelta = { before: before, after: payload.value };
      post('interaction', payload);
    }, 180);
  }, true);

  document.addEventListener('submit', function (e) {
    var target = findInspectableTarget(e.target);
    if (!target) return;
    var payload = buildPayload(target);
    payload.eventType = 'submit';
    post('interaction', payload);
  }, true);

  // Fetch + XHR trace correlation
  function makeTraceId() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'ov-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  }

  function resolveInputUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof URL !== 'undefined' && input instanceof URL) return input.href;
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }

  function isSameOriginUrl(rawUrl) {
    if (!rawUrl || !String(rawUrl).trim()) return false;
    try {
      var u = new URL(String(rawUrl), location.href);
      return u.origin === location.origin;
    } catch (_) {
      return false;
    }
  }

  function hashSafeQuery(searchParams) {
    try {
      var pairs = [];
      searchParams.forEach(function (val, key) {
        if (/pass|secret|token|auth|key|sig|jwt|cookie/i.test(key)) return;
        pairs.push(key + '=' + String(val).slice(0, 64));
      });
      if (!pairs.length) return null;
      pairs.sort();
      var joined = pairs.join('&');
      var h = 2166136261;
      for (var i = 0; i < joined.length; i++) {
        h ^= joined.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return (h >>> 0).toString(16);
    } catch (_) {
      return null;
    }
  }

  function classifyNetworkUrl(rawUrl) {
    try {
      var u = new URL(String(rawUrl || ''), location.href);
      var path = u.pathname || '/';
      var host = u.host || location.host || '';
      var hostname = u.hostname || '';
      var provider = null;
      var tableHint = null;
      var m = null;
      if (/\\.supabase\\.co$/i.test(hostname) || path.indexOf('/rest/v1/') === 0) {
        provider = 'Supabase';
        if ((m = path.match(/^\\/rest\\/v1\\/([^/?#]+)/))) tableHint = m[1];
        else if ((m = path.match(/^\\/functions\\/v1\\/([^/?#]+)/))) tableHint = 'fn:' + m[1];
        else if (path.indexOf('/auth/v1/') === 0) tableHint = 'auth';
      } else if (/firestore\\.googleapis\\.com|firebaseio\\.com|identitytoolkit\\.googleapis\\.com|securetoken\\.googleapis\\.com/i.test(hostname)) {
        provider = /firestore\\.googleapis\\.com|firebaseio\\.com/i.test(hostname) ? 'Firestore' : 'Firebase';
        if ((m = path.match(/\\/documents\\/([^?#]+)/))) tableHint = m[1].split('/').slice(0, 2).join('/');
      } else if ((m = path.match(/^\\/mcp\\/([^/?#]+)/))) {
        provider = 'Firebase';
        tableHint = m[1];
      }
      return { host: host, origin: u.origin || location.origin, path: path, provider: provider, tableHint: tableHint, queryHash: hashSafeQuery(u.searchParams) };
    } catch (_) {
      var fallback = String(rawUrl || '').split('?')[0];
      return { host: location.host || '', origin: location.origin || '', path: fallback, provider: null, tableHint: null, queryHash: null };
    }
  }

  function isNoisyPath(p) {
    return p.indexOf('/_next/static/') === 0 || p.indexOf('/__open_view__/') === 0 || p.indexOf('/@vite/') === 0 || p.indexOf('hot-update.json') >= 0;
  }

  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      var url = resolveInputUrl(input);
      var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      var info = classifyNetworkUrl(url);
      var cleanPath = info.path;
      var traceId = makeTraceId();
      var start = performance.now();
      var nextInit = init ? Object.assign({}, init) : {};
      if (isSameOriginUrl(url)) {
        try {
          var headers = new Headers((init && init.headers) || (input && typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined));
          if (!headers.has('x-open-view-trace')) headers.set('x-open-view-trace', traceId);
          nextInit.headers = headers;
        } catch (_) {}
      }
      return origFetch.call(this, input, nextInit).then(function (res) {
        var end = performance.now();
        if (!isNoisyPath(cleanPath)) {
          post('network', {
            traceId: traceId,
            method: method,
            url: cleanPath,
            path: cleanPath,
            host: info.host,
            origin: info.origin,
            provider: info.provider,
            tableHint: info.tableHint,
            queryHash: info.queryHash,
            clientStartMs: Math.round(start * 10) / 10,
            clientEndMs: Math.round(end * 10) / 10,
            status: res.status,
            ok: res.ok,
            durationMs: Math.round((end - start) * 10) / 10,
            route: location.pathname
          });
        }
        return res;
      }, function (err) {
        var end = performance.now();
        var isRscAbort = err && err.name === 'AbortError' && String(url).indexOf('_rsc=') >= 0;
        if (!isNoisyPath(cleanPath) && !isRscAbort) {
          post('network', {
            traceId: traceId,
            method: method,
            url: cleanPath,
            path: cleanPath,
            host: info.host,
            origin: info.origin,
            provider: info.provider,
            tableHint: info.tableHint,
            queryHash: info.queryHash,
            clientStartMs: Math.round(start * 10) / 10,
            clientEndMs: Math.round(end * 10) / 10,
            status: 0,
            ok: false,
            error: String((err && err.message) || err || 'Network error'),
            durationMs: Math.round((end - start) * 10) / 10,
            route: location.pathname
          });
        }
        throw err;
      });
    };
  }

  if (typeof XMLHttpRequest !== 'undefined') {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__ovMeta = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), traceId: makeTraceId() };
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      var xhr = this;
      var meta = xhr.__ovMeta;
      var start = performance.now();
      if (meta && isSameOriginUrl(meta.url)) {
        try { xhr.setRequestHeader('x-open-view-trace', meta.traceId); } catch (_) {}
      }
      if (meta) {
        xhr.addEventListener('loadend', function () {
          var end = performance.now();
          var info = classifyNetworkUrl(meta.url);
          if (isNoisyPath(info.path)) return;
          post('network', {
            traceId: meta.traceId,
            method: meta.method,
            url: info.path,
            path: info.path,
            host: info.host,
            origin: info.origin,
            provider: info.provider,
            tableHint: info.tableHint,
            queryHash: info.queryHash,
            clientStartMs: Math.round(start * 10) / 10,
            clientEndMs: Math.round(end * 10) / 10,
            status: xhr.status,
            ok: xhr.status >= 200 && xhr.status < 400,
            durationMs: Math.round((end - start) * 10) / 10,
            route: location.pathname
          });
        });
      }
      return origSend.apply(this, arguments);
    };
  }

  // Console error/warn & runtime error capture (max 300 chars, 5 stack lines)
  function clipStack(stk) {
    if (!stk) return null;
    return String(stk).split('\\n').slice(0, 5).join('\\n').slice(0, 600);
  }
  ['error', 'warn'].forEach(function (lvl) {
    var orig = console[lvl];
    if (typeof orig !== 'function') return;
    console[lvl] = function () {
      try {
        var msgParts = [];
        for (var i = 0; i < arguments.length; i++) {
          var a = arguments[i];
          if (a instanceof Error) msgParts.push(a.message || String(a));
          else if (typeof a === 'object' && a !== null) { try { msgParts.push(JSON.stringify(a)); } catch (_) { msgParts.push(String(a)); } }
          else msgParts.push(String(a));
        }
        post('console', { level: lvl, message: msgParts.join(' ').slice(0, 300), stack: null, route: location.pathname });
      } catch (_) {}
      return orig.apply(console, arguments);
    };
  });
  window.addEventListener('error', function (ev) {
    var msg = String((ev && ev.message) || 'Uncaught error').slice(0, 300);
    var stk = clipStack(ev && ev.error && ev.error.stack);
    post('console', { level: 'error', message: msg, stack: stk, route: location.pathname });
    post('runtime-issue', {
      source: 'window-error',
      severity: 'error',
      fingerprint: 'window-error:' + location.pathname + ':' + msg.slice(0, 80),
      title: msg,
      detail: (ev && ev.filename ? ev.filename + ':' + ev.lineno : ''),
      stack: stk,
      url: location.pathname
    });
  });
  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev && ev.reason;
    var msg = String((reason && reason.message) || reason || 'Unhandled promise rejection').slice(0, 300);
    var stk = clipStack(reason && reason.stack);
    post('console', { level: 'error', message: msg, stack: stk, route: location.pathname });
    post('runtime-issue', {
      source: 'unhandled-rejection',
      severity: 'error',
      fingerprint: 'unhandled-rejection:' + location.pathname + ':' + msg.slice(0, 80),
      title: msg,
      stack: stk,
      url: location.pathname
    });
  });

  // Framework dev error overlay / badge detection (Next.js <nextjs-portal>, Vite <vite-error-overlay>)
  var seenIssueSigs = Object.create(null);
  var activeOverlayKeys = Object.create(null);
  var observedShadowRoots = new WeakSet();
  var issueScanTimer = null;
  function readShadowText(rootNode) {
    if (!rootNode) return '';
    try {
      var clone = rootNode.cloneNode(true);
      if (clone && clone.querySelectorAll) {
        var ignored = clone.querySelectorAll('style, script');
        for (var k = 0; k < ignored.length; k++) ignored[k].remove();
      }
      return String((clone && clone.textContent) || '').replace(/\\s+/g, ' ').trim();
    } catch (_) {
      return '';
    }
  }
  function emitRuntimeIssue(payload) {
    var sig = String(payload.fingerprint || '') + '|' + String(payload.title || '') + '|' + String(payload.issueCount || 1);
    if (seenIssueSigs[sig]) return;
    seenIssueSigs[sig] = true;
    post('runtime-issue', payload);
  }
  function scanFrameworkIssues() {
    try {
      var currentOverlayKeys = Object.create(null);
      var portals = document.querySelectorAll('nextjs-portal');
      for (var i = 0; i < portals.length; i++) {
        var sr = portals[i].shadowRoot;
        if (!sr) continue;
        if (!observedShadowRoots.has(sr) && typeof MutationObserver !== 'undefined') {
          observedShadowRoots.add(sr);
          try {
            new MutationObserver(scheduleIssueScan).observe(sr, { childList: true, subtree: true, characterData: true });
          } catch (_) {}
        }
        var badgeBtn = sr.querySelector('button[aria-label*="issues" i], button[data-issues], [data-nextjs-toast]');
        var badgeText = readShadowText(badgeBtn);
        var dialogEl = sr.querySelector('[role="dialog"], [data-nextjs-dialog], [data-nextjs-error-overlay], [data-nextjs-errors-dialog-left-sidebar]');
        var dialogText = readShadowText(dialogEl);
        var combined = (badgeText + ' ' + dialogText).trim();
        var countMatch = combined.match(/(\\d+)\\s+Issues?\\b/i);
        var parsedCount = countMatch ? parseInt(countMatch[1], 10) : 0;
        var hasDialogErr = /unhandled|runtime error|build error|hydration|typeerror|referenceerror/i.test(dialogText);
        if (parsedCount <= 0 && !hasDialogErr) continue;
        var issueCount = parsedCount > 0 ? parsedCount : 1;
        var fp = 'nextjs-overlay:' + location.pathname;
        currentOverlayKeys[fp] = 'nextjs-overlay';
        activeOverlayKeys[fp] = 'nextjs-overlay';
        var title = dialogText ? dialogText.slice(0, 180) : ('Next.js Dev Overlay: ' + (badgeText || (issueCount + ' Issue')));
        emitRuntimeIssue({
          source: 'nextjs-overlay',
          severity: 'error',
          fingerprint: fp,
          title: title,
          detail: combined.slice(0, 500),
          url: location.pathname,
          issueCount: issueCount
        });
      }
      var viteOverlays = document.querySelectorAll('vite-error-overlay');
      for (var j = 0; j < viteOverlays.length; j++) {
        var vsr = viteOverlays[j].shadowRoot || viteOverlays[j];
        var msgNode = vsr.querySelector('.message-body, .message, pre');
        var vText = readShadowText(msgNode) || readShadowText(vsr);
        if (!vText) continue;
        var vfp = 'vite-overlay:' + location.pathname;
        currentOverlayKeys[vfp] = 'vite-overlay';
        activeOverlayKeys[vfp] = 'vite-overlay';
        emitRuntimeIssue({
          source: 'vite-overlay',
          severity: 'error',
          fingerprint: vfp,
          title: 'Vite Overlay: ' + vText.slice(0, 180),
          detail: vText.slice(0, 500),
          url: location.pathname,
          issueCount: 1
        });
      }
      for (var prevFp in activeOverlayKeys) {
        if (!Object.prototype.hasOwnProperty.call(currentOverlayKeys, prevFp)) {
          var srcName = activeOverlayKeys[prevFp];
          delete activeOverlayKeys[prevFp];
          for (var sk in seenIssueSigs) {
            if (sk.indexOf(prevFp + '|') === 0) delete seenIssueSigs[sk];
          }
          post('runtime-issue', {
            source: srcName,
            fingerprint: prevFp,
            resolved: true,
            url: location.pathname
          });
        }
      }
    } catch (_) {}
  }
  function scheduleIssueScan() {
    if (issueScanTimer) clearTimeout(issueScanTimer);
    issueScanTimer = setTimeout(scanFrameworkIssues, 350);
  }
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    new MutationObserver(scheduleIssueScan).observe(document.documentElement, { childList: true, subtree: true });
  }
  setTimeout(scanFrameworkIssues, 800);
  setTimeout(scanFrameworkIssues, 2200);

  // SPA Route hooks
  ['pushState', 'replaceState'].forEach(function (fn) {
    var orig = history[fn];
    if (typeof orig === 'function') {
      history[fn] = function () {
        var r = orig.apply(this, arguments);
        post('route', { route: location.pathname });
        return r;
      };
    }
  });
  window.addEventListener('popstate', function () { post('route', { route: location.pathname }); });
  window.addEventListener('hashchange', function () { post('route', { route: location.pathname }); });

  // Blueprint selection in Studio -> outline every matching element (boxes follow scroll/resize).
  var syncBoxes = [];
  var syncEls = [];
  function clearSync() {
    for (var i = 0; i < syncBoxes.length; i++) if (syncBoxes[i].parentNode) syncBoxes[i].parentNode.removeChild(syncBoxes[i]);
    syncBoxes = [];
    syncEls = [];
  }
  function placeSync() {
    for (var i = 0; i < syncEls.length; i++) {
      var r = syncEls[i].getBoundingClientRect();
      var b = syncBoxes[i];
      b.style.left = r.left + 'px';
      b.style.top = r.top + 'px';
      b.style.width = Math.max(4, r.width) + 'px';
      b.style.height = Math.max(4, r.height) + 'px';
    }
  }
  function toArr(list) { return Array.prototype.slice.call(list || []); }
  function textOf(el) { return String(el.textContent || '').replace(/\\s+/g, ' ').trim(); }
  function findSyncTargets(d) {
    if (d.dsId) {
      var byDs = toArr(document.querySelectorAll('[data-ov-ds-id]')).filter(function (el) { return el.getAttribute('data-ov-ds-id') === d.dsId; });
      if (byDs.length) return { els: byDs, estimated: false };
    }
    if (d.ovSrc) {
      var bySrc = toArr(document.querySelectorAll('[data-ov-src]')).filter(function (el) { return el.getAttribute('data-ov-src') === d.ovSrc; });
      if (bySrc.length) return { els: bySrc, estimated: false };
    }
    if (d.id) {
      var byId = document.getElementById(d.id);
      if (byId) return { els: [byId], estimated: false };
    }
    var pool = d.tag ? toArr(document.getElementsByTagName(d.tag)) : toArr(document.querySelectorAll('body *'));
    if (d.handlerNames && d.handlerNames.length) {
      var byHandler = pool.filter(function (el) {
        return inspectReactFiber(el).handlers.some(function (h) { return d.handlerNames.indexOf(h.targetName) >= 0; });
      });
      if (byHandler.length) return { els: byHandler, estimated: false };
    }
    var tokens = [];
    if (Array.isArray(d.classTokens)) {
      for (var ci = 0; ci < d.classTokens.length && tokens.length < 6; ci++) {
        var tk = d.classTokens[ci];
        if (typeof tk === 'string' && tk && tk.length <= 64) tokens.push(tk);
      }
    }
    function hasAll(el) {
      if (!el.classList || el.id === '__ov_hover_box__') return false;
      for (var i = 0; i < tokens.length; i++) if (!el.classList.contains(tokens[i])) return false;
      return true;
    }
    if (tokens.length) {
      var byClass = pool.filter(hasAll);
      var withText = d.text ? byClass.filter(function (el) { return textOf(el).indexOf(d.text) === 0; }) : byClass;
      if (withText.length) return { els: withText, estimated: withText.length !== 1 };
      if (byClass.length) return { els: byClass, estimated: true };
    }
    if (!d.tag) return { els: [], estimated: true };
    if (!d.name && !d.placeholder && !d.text) return { els: [], estimated: true };
    var byShape = pool.filter(function (el) {
      if (el.id === '__ov_hover_box__') return false;
      if (d.name && el.getAttribute('name') !== d.name) return false;
      if (d.placeholder && el.getAttribute('placeholder') !== d.placeholder) return false;
      if (d.text && textOf(el).indexOf(d.text) !== 0) return false;
      return true;
    });
    return { els: byShape, estimated: true };
  }
  function showSync(targets) {
    clearSync();
    var estimated = false;
    for (var i = 0; i < targets.length && syncEls.length < 24; i++) {
      var found = findSyncTargets(targets[i] || {});
      if (found.els.length) estimated = estimated || found.estimated;
      for (var j = 0; j < found.els.length && syncEls.length < 24; j++) {
        if (syncEls.indexOf(found.els[j]) < 0) syncEls.push(found.els[j]);
      }
    }
    for (var k = 0; k < syncEls.length; k++) {
      var b = document.createElement('div');
      b.setAttribute('aria-hidden', 'true');
      b.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483645;border:2px solid #e5a93c;border-radius:4px;box-shadow:0 0 0 4px rgba(229,169,60,0.18);box-sizing:border-box;';
      document.body.appendChild(b);
      syncBoxes.push(b);
    }
    if (syncEls[0] && syncEls[0].scrollIntoView) syncEls[0].scrollIntoView({ block: 'nearest', inline: 'nearest' });
    placeSync();
    post('sync-highlight-result', { matched: syncEls.length, estimated: estimated });
  }
  window.addEventListener('scroll', function () { if (syncEls.length) placeSync(); }, true);
  window.addEventListener('resize', function () { if (syncEls.length) placeSync(); });

  // Design Source live block snapshot capture (sanitized HTML + computed CSS + style provenance)
  var DS_STYLE_PROPS = [
    'display', 'position', 'grid-template-columns', 'grid-template-rows', 'flex-direction',
    'align-items', 'justify-content', 'gap', 'padding', 'margin', 'width', 'max-width',
    'background-color', 'color', 'font-family', 'font-size', 'font-weight', 'line-height',
    'border', 'border-radius', 'box-shadow', 'text-align'
  ];
  var DS_SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, LINK: 1, META: 1, SVG: 0 };
  function maskSafeText(s) {
    return String(s || '')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g, '•••@•••.••')
      .replace(/\\b01[016789]-?\\d{3,4}-?\\d{4}\\b/g, '010-••••-••••')
      .replace(/\\b\\d{10,}\\b/g, '••••••••••');
  }
  function cloneWithStyles(rootEl) {
    var nodes = 0;
    function walkClone(node) {
      if (nodes >= 320) return null;
      if (node.nodeType === 3) {
        return document.createTextNode(maskSafeText(node.nodeValue || ''));
      }
      if (node.nodeType !== 1) return null;
      var tag = String(node.tagName || '').toUpperCase();
      if (node.id === '__ov_hover_box__' || node.id === '__ov_standalone_host__') return null;
      if (tag === 'SCRIPT' || tag === 'IFRAME' || tag === 'OBJECT' || tag === 'EMBED' || tag === 'LINK' || tag === 'META') return null;
      nodes += 1;
      var copy = document.createElement(node.tagName.toLowerCase());
      var attrs = node.attributes || [];
      for (var i = 0; i < attrs.length; i++) {
        var an = attrs[i].name.toLowerCase();
        var av = attrs[i].value || '';
        if (an.indexOf('on') === 0) continue;
        if (an === 'href' || an === 'src') {
          if (/^\\s*javascript:/i.test(av)) continue;
        }
        if (an === 'value') continue;
        copy.setAttribute(attrs[i].name, av);
      }
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        copy.setAttribute('value', '');
        if (node.value) copy.textContent = '';
      }
      if (tag !== 'SVG' && node.namespaceURI !== 'http://www.w3.org/2000/svg') {
        try {
          var cs = getComputedStyle(node);
          var inlineCss = '';
          for (var p = 0; p < DS_STYLE_PROPS.length; p++) {
            var prop = DS_STYLE_PROPS[p];
            var val = cs.getPropertyValue(prop);
            if (!val) continue;
            if (prop === 'box-shadow' && val === 'none') continue;
            if (prop === 'margin' && val === '0px') continue;
            if (prop === 'padding' && val === '0px') continue;
            if (prop === 'border-radius' && val === '0px') continue;
            if (prop === 'background-color' && val === 'rgba(0, 0, 0, 0)') continue;
            inlineCss += prop + ':' + val + ';';
          }
          if (inlineCss) copy.setAttribute('style', inlineCss);
        } catch (err) {}
      }
      var kids = node.childNodes || [];
      for (var k = 0; k < kids.length && nodes < 320; k++) {
        var c = walkClone(kids[k]);
        if (c) copy.appendChild(c);
      }
      return copy;
    }
    var res = walkClone(rootEl);
    if (!res) return '';
    return res.outerHTML.slice(0, 18000);
  }
  function classifyBlockKind(el, sym, cls) {
    var role = (el.getAttribute && el.getAttribute('role')) || '';
    var txt = (sym || '') + ' ' + role + ' ' + cls;
    if (/calendar|datepicker|date-range|monthpicker|달력|캘린더/i.test(txt) || /grid-cols-7/.test(cls)) return 'calendar';
    if (role === 'dialog' || /modal|dialog|drawer/i.test(txt)) return 'modal';
    if (el.tagName === 'TABLE' || role === 'table' || /orderlist|datatable|table/i.test(txt)) return 'table';
    if (role === 'search' || role === 'toolbar' || /filter|toolbar|search/i.test(txt)) return 'filter';
    if (role === 'status' || /badge|pill|chip/i.test(txt)) return 'badge';
    if (/card|kpi|metric|summary|stat|widget/i.test(txt)) return 'card';
    return null;
  }
  var dsCaptureTimer = null;
  var dsLateTimer = null;
  function ovCaptureDesignSnapshots() {
    if (!document.body) return;
    try {
      var vw = window.innerWidth || 1280;
      var vh = window.innerHeight || 720;
      var candidates = toArr(document.querySelectorAll('[data-ov-src], [role="grid"], [role="dialog"], [role="search"], table, article, section, [data-slot="card"], [data-slot="calendar"], [class*="bg-card"], [class*="calendar"]'));
      var picked = [];
      var blocks = [];
      for (var i = 0; i < candidates.length && blocks.length < 10; i++) {
        var el = candidates[i];
        if (!el || el.id === '__ov_hover_box__' || el.id === '__ov_standalone_host__') continue;
        if (el.closest && el.closest('#__ov_standalone_host__')) continue;
        var tagUpper = String(el.tagName || '').toUpperCase();
        var elRole = (el.getAttribute && el.getAttribute('role')) || '';
        if ((tagUpper === 'NAV' || tagUpper === 'ASIDE' || tagUpper === 'HEADER' || tagUpper === 'FOOTER') && elRole !== 'dialog') continue;
        var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (!rect || rect.width < 48 || rect.height < 24) continue;
        if (rect.width >= vw * 0.92 && rect.height >= vh * 0.85) continue;
        var insideAlready = false;
        for (var p = 0; p < picked.length; p++) {
          if (picked[p].contains(el)) { insideAlready = true; break; }
        }
        if (insideAlready) continue;
        var fiber = inspectReactFiber(el);
        var ovSrc = el.getAttribute('data-ov-src') || '';
        var cls = typeof el.className === 'string' ? el.className : '';
        var sym = (fiber && fiber.componentName) || '';
        var kind = classifyBlockKind(el, sym, cls);
        if (!kind && !ovSrc && !sym) continue;
        if (!kind) kind = 'card';
        var tagSeq = [];
        var subEls = el.querySelectorAll ? toArr(el.querySelectorAll('*')).slice(0, 80) : [];
        tagSeq.push(String(el.tagName || 'div').toLowerCase());
        for (var j = 0; j < subEls.length; j++) tagSeq.push(String(subEls[j].tagName || 'div').toLowerCase());
        if (tagSeq.length < 3 && kind === 'card') continue;
        var dsId = el.getAttribute('data-ov-ds-id') || ('ds_' + (blocks.length + 1) + '_' + Math.abs(Math.round(rect.top)));
        el.setAttribute('data-ov-ds-id', dsId);
        var styleTags = [];
        if (/(?:^|\\s)(?:flex|grid|gap-|p[xytrbl]?-|m[xytrbl]?-|bg-|text-|border|rounded|shadow)/.test(cls)) styleTags.push('Tailwind');
        if (/_[A-Za-z0-9_-]{4,}/.test(cls)) styleTags.push('CSS Module');
        if (el.getAttribute('style')) styleTags.push('Inline');
        if (!styleTags.length && cls) styleTags.push('Global CSS');
        var parts = ovSrc ? ovSrc.split(':') : [];
        var fFile = parts[0] || (fiber && fiber.file) || null;
        var fLine = parts[1] ? Number(parts[1]) : (fiber && fiber.line) || null;
        var htmlSnap = cloneWithStyles(el);
        if (!htmlSnap) continue;
        picked.push(el);
        blocks.push({
          dsId: dsId,
          kind: kind,
          name: sym || (kind + ' (' + el.tagName.toLowerCase() + ')'),
          symbol: sym || null,
          file: fFile,
          line: Number.isInteger(fLine) ? fLine : null,
          styleTags: styleTags,
          styleDetail: cls ? cls.slice(0, 180) : 'inline/computed',
          className: cls.slice(0, 200),
          classTokens: cls.split(/\\s+/).slice(0, 50),
          tagSeq: tagSeq,
          nodeCount: tagSeq.length,
          hasInlineStyle: Boolean(el.getAttribute('style')),
          rect: { w: Math.round(rect.width), h: Math.round(rect.height) },
          html: htmlSnap,
          capturedAt: new Date().toISOString()
        });
      }
      if (blocks.length) {
        post('design-snapshot', { route: location.pathname, blocks: blocks });
      }
    } catch (err) {}
  }
  function scheduleDesignCapture(delayMs) {
    clearTimeout(dsCaptureTimer);
    clearTimeout(dsLateTimer);
    dsCaptureTimer = setTimeout(ovCaptureDesignSnapshots, typeof delayMs === 'number' ? delayMs : 650);
    dsLateTimer = setTimeout(ovCaptureDesignSnapshots, 2200);
  }
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    scheduleDesignCapture(700);
  } else {
    window.addEventListener('DOMContentLoaded', function () { scheduleDesignCapture(700); });
  }
  window.addEventListener('popstate', function () { scheduleDesignCapture(650); });
  if (typeof history !== 'undefined' && history.pushState) {
    var origPush = history.pushState;
    history.pushState = function () {
      var r = origPush.apply(this, arguments);
      scheduleDesignCapture(700);
      return r;
    };
  }

  window.addEventListener('message', function (e) {
    if (!isAllowedUiOrigin(e.origin)) return;
    if (!e.data || e.data.nonce !== NONCE) return;
    if (e.origin && e.origin !== UI_ORIGIN) UI_ORIGIN = e.origin;
    if (e.data.type === 'ov:set-inspect') {
      inspectEnabled = Boolean(e.data.enabled);
      if (!inspectEnabled) hideOverlay();
    } else if (e.data.type === 'ov:clear-highlight') {
      hideOverlay();
      lastHoverKey = null;
    } else if (e.data.type === 'ov:sync-highlight') {
      showSync(Array.isArray(e.data.targets) ? e.data.targets.slice(0, 12) : []);
    } else if (e.data.type === 'ov:clear-sync') {
      clearSync();
    } else if (e.data.type === 'ds:highlight') {
      showSync([e.data.target || {}]);
    } else if (e.data.type === 'ds:clear-highlight') {
      clearSync();
    } else if (e.data.type === 'ds:capture') {
      ovCaptureDesignSnapshots();
    }
  });

  var authBC = null;
  try { authBC = new BroadcastChannel('open-view-auth'); } catch (_) {}
  function cameFromExternal() {
    try {
      if (document.referrer && new URL(document.referrer).origin !== location.origin) return true;
    } catch (_) {}
    return /[?&#](code|access_token|id_token|state|error)=/.test(location.search + location.hash);
  }
  function announceAuth() {
    try { authBC.postMessage({ t: 'ov-auth', nonce: NONCE, fromExternal: cameFromExternal() }); } catch (_) {}
  }
  if (authBC) {
    if (IS_STANDALONE) {
      window.addEventListener('pageshow', function (ev) { if (ev && ev.persisted) announceAuth(); });
    } else {
      authBC.onmessage = function (ev) {
        var m = ev.data;
        if (!m || m.t !== 'ov-auth' || m.nonce !== NONCE) return;
        post('auth-changed', { fromExternal: m.fromExternal === true });
      };
    }
  }

  post('bridge-ready', { route: location.pathname, title: document.title, standalone: IS_STANDALONE });
  if (authBC && IS_STANDALONE) announceAuth();
})();`;
}

export function createTargetProxy({
  targetUrl,
  uiOrigin,
  bridgeNonce = crypto.randomBytes(16).toString('hex'),
  traceHub,
  getGraph = () => null,
}) {
  let currentTarget = parseTarget(targetUrl);
  let activeUiOrigin = uiOrigin;
  let actualProxyOrigin = '';
  let actualProxyPort = 0;
  const bridgeScript = buildBridgeScript();
  const replayCache = new Map();
  const MAX_REPLAY_ENTRIES = 50;

  function saveReplayEntry(traceId, entry) {
    replayCache.set(traceId, entry);
    if (replayCache.size > MAX_REPLAY_ENTRIES) {
      const oldest = replayCache.keys().next().value;
      replayCache.delete(oldest);
    }
  }

  function setTarget(nextUrl) {
    currentTarget = parseTarget(nextUrl);
    replayCache.clear();
    return currentTarget.origin;
  }

  function setUiOrigin(nextOrigin) {
    if (nextOrigin && typeof nextOrigin === 'string') {
      activeUiOrigin = nextOrigin;
    }
    return activeUiOrigin;
  }

  const server = http.createServer((req, res) => {
    const reqHost = req.headers.host || '';
    if (reqHost !== `127.0.0.1:${actualProxyPort}` && reqHost !== `localhost:${actualProxyPort}`) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Host denied');
      return;
    }

    const parsedUrl = new URL(req.url || '/', `http://${reqHost}`);
    if (parsedUrl.pathname === '/__open_view__/bridge.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(bridgeScript);
      return;
    }

    if (parsedUrl.pathname === '/__open_view__/events') {
      if (req.method !== 'POST' || req.headers['x-open-view-nonce'] !== bridgeNonce) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const chunks = [];
      let total = 0;
      let aborted = false;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > 768 * 1024) {
          aborted = true;
          res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Payload too large');
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (traceHub && parsed && typeof parsed === 'object') {
            if (parsed.type === 'design-snapshot') {
              traceHub.recordDesignSnapshot(parsed.payload || parsed);
            } else {
              traceHub.recordEvent({
                ...(parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : {}),
                kind: parsed.type || 'interaction',
                channel: 'BROWSER (STANDALONE)',
              });
            }
          }
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Invalid JSON');
        }
      });
      return;
    }

    const t = currentTarget;
    const client = t.protocol === 'https:' ? https : http;
    const isHtmlAccept = /\btext\/html\b/i.test(String(req.headers.accept || ''));
    const shouldTraceReq = !isStaticAssetPath(parsedUrl.pathname);
    const rawTraceHdr = req.headers['x-open-view-trace'];
    const traceId = typeof rawTraceHdr === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(rawTraceHdr)
      ? rawTraceHdr
      : crypto.randomUUID();

    const upstreamHeaders = { ...req.headers };
    if (upstreamHeaders.cookie) {
      const cleanedCookie = stripOvSessionCookie(upstreamHeaders.cookie);
      if (cleanedCookie) upstreamHeaders.cookie = cleanedCookie;
      else delete upstreamHeaders.cookie;
    }
    upstreamHeaders.host = t.hostHeader;
    if (isHtmlAccept) {
      upstreamHeaders['accept-encoding'] = 'identity';
    }
    upstreamHeaders['x-open-view-trace'] = traceId;
    if (upstreamHeaders.origin) {
      upstreamHeaders.origin = t.origin;
    }
    if (upstreamHeaders.referer) {
      try {
        const refU = new URL(upstreamHeaders.referer);
        upstreamHeaders.referer = `${t.origin}${refU.pathname}${refU.search}`;
      } catch {
        delete upstreamHeaders.referer;
      }
    }

    const MAX_CAPTURE_BYTES = 16 * 1024;
    const MAX_REPLAY_BYTES = 256 * 1024;
    const reqCaptureChunks = [];
    let reqCaptureBytes = 0;
    const replayBodyChunks = [];
    let replayBodyBytes = 0;
    let replayBodyTruncated = false;
    const shouldCaptureReqBody =
      shouldTraceReq &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method || 'GET').toUpperCase());
    if (shouldCaptureReqBody) {
      req.on('data', (chunk) => {
        if (reqCaptureBytes < MAX_CAPTURE_BYTES) {
          const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - reqCaptureBytes);
          reqCaptureChunks.push(slice);
          reqCaptureBytes += slice.length;
        }
        if (replayBodyBytes + chunk.length <= MAX_REPLAY_BYTES) {
          replayBodyChunks.push(chunk);
          replayBodyBytes += chunk.length;
        } else {
          replayBodyTruncated = true;
        }
      });
    }

    const staticMatch = shouldTraceReq ? matchStaticApi(parsedUrl.pathname, getGraph()) : null;
    if (shouldTraceReq && traceHub) {
      traceHub.startProxyRequest({
        traceId,
        method: req.method,
        path: parsedUrl.pathname,
        matchedApiRoute: staticMatch?.matchedApiRoute || null,
        matchedFile: staticMatch?.matchedFile || null,
        hasStaticLock: Boolean(staticMatch?.hasStaticLock),
        hasStaticTx: Boolean(staticMatch?.hasStaticTx),
        reqHeaders: upstreamHeaders,
      });
    }

    const startTime = performance.now();
    let settled = false;
    const markFinished = (status, error = null, resHeaders = null, resBody = null) => {
      if (settled) return;
      settled = true;
      if (shouldTraceReq) {
        const rawReqBody = reqCaptureChunks.length ? Buffer.concat(reqCaptureChunks).toString('utf8') : null;
        if (status !== 499) {
          const fullBodyBuffer = !replayBodyTruncated && replayBodyChunks.length
            ? Buffer.concat(replayBodyChunks)
            : null;
          saveReplayEntry(traceId, {
            traceId,
            method: String(req.method || 'GET').toUpperCase(),
            pathWithSearch: parsedUrl.pathname + parsedUrl.search,
            headers: { ...upstreamHeaders },
            bodyBuffer: fullBodyBuffer,
            bodyTruncated: replayBodyTruncated,
          });
        }
        if (traceHub) {
          traceHub.finishProxyRequest(traceId, {
            status,
            durationMs: performance.now() - startTime,
            error,
            reqBody: rawReqBody,
            resHeaders,
            resBody,
          });
        }
      }
    };

    const reqUiOrigin = (() => {
      try {
        if (req.headers.origin && /^(?:127\.0\.0\.1|localhost)$/.test(new URL(req.headers.origin).hostname)) {
          return req.headers.origin;
        }
      } catch {}
      return activeUiOrigin;
    })();

    const upstreamReq = client.request(
      {
        hostname: t.hostname,
        port: t.port,
        method: req.method,
        path: parsedUrl.pathname + parsedUrl.search,
        headers: upstreamHeaders,
      },
      (upstreamRes) => {
        const respHeaders = { ...upstreamRes.headers };
        delete respHeaders['x-frame-options'];
        if (typeof respHeaders['content-security-policy'] === 'string') {
          const nextCsp = sanitizeCsp(respHeaders['content-security-policy']);
          if (nextCsp) respHeaders['content-security-policy'] = nextCsp;
          else delete respHeaders['content-security-policy'];
        }
        if (typeof respHeaders.location === 'string' && isLoopbackTarget(respHeaders.location)) {
          // Dev servers redirect via any loopback alias (Next.js answers localhost for a 127.0.0.1 target).
          const loc = new URL(respHeaders.location);
          const locPort = loc.port ? Number(loc.port) : loc.protocol === 'https:' ? 443 : 80;
          if (loc.protocol === t.protocol && locPort === t.port) {
            respHeaders.location = actualProxyOrigin + loc.pathname + loc.search + loc.hash;
          }
        }

        const ctype = String(respHeaders['content-type'] || '');
        const isHtmlResponse = /\btext\/html\b/i.test(ctype);

        if (!isHtmlResponse) {
          const captureRes = shouldTraceReq && /\b(?:json|text\/plain|xml)\b/i.test(ctype);
          const resCapChunks = [];
          let resCapBytes = 0;
          let resCapTruncated = false;
          if (captureRes) {
            upstreamRes.on('data', (chunk) => {
              if (resCapBytes < MAX_CAPTURE_BYTES) {
                const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - resCapBytes);
                resCapChunks.push(slice);
                resCapBytes += slice.length;
                if (slice.length < chunk.length) resCapTruncated = true;
              } else {
                resCapTruncated = true;
              }
            });
          }
          res.writeHead(upstreamRes.statusCode || 200, respHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on('end', () => {
            let capturedResText = null;
            if (captureRes && resCapChunks.length) {
              try {
                const rawBuf = Buffer.concat(resCapChunks);
                capturedResText = decompressBody(rawBuf, respHeaders['content-encoding'], resCapTruncated).toString('utf8');
              } catch {
                const cEnc = String(respHeaders['content-encoding'] || '').toLowerCase();
                capturedResText = cEnc && cEnc !== 'identity'
                  ? `[Compressed ${cEnc} response body skipped]`
                  : Buffer.concat(resCapChunks).toString('utf8');
              }
            }
            markFinished(upstreamRes.statusCode || 200, null, respHeaders, capturedResText);
          });
          upstreamRes.on('error', (err) => markFinished(502, err.message, respHeaders, null));
          return;
        }

        const isChunkedUncompressedHtml =
          !respHeaders['content-encoding'] &&
          (/\bchunked\b/i.test(String(respHeaders['transfer-encoding'] || '')) || !respHeaders['content-length']);

        if (isChunkedUncompressedHtml) {
          delete respHeaders['content-length'];
          respHeaders['cache-control'] = 'no-store';
          res.writeHead(upstreamRes.statusCode || 200, respHeaders);
          const injector = createHtmlBridgeInjectorStream(reqUiOrigin, bridgeNonce);
          upstreamRes.pipe(injector).pipe(res);
          injector.on('finish', () => markFinished(upstreamRes.statusCode || 200, null, respHeaders, null));
          upstreamRes.on('error', (err) => {
            injector.destroy();
            markFinished(502, err.message, respHeaders, null);
          });
          return;
        }

        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          try {
            const raw = Buffer.concat(chunks);
            const decoded = decompressBody(raw, respHeaders['content-encoding']);
            const html = decoded.toString('utf8');
            const injected = injectBridgeIntoHtml(html, reqUiOrigin, bridgeNonce);
            const outBuf = Buffer.from(injected, 'utf8');

            delete respHeaders['content-encoding'];
            delete respHeaders['transfer-encoding'];
            respHeaders['content-length'] = String(outBuf.length);
            respHeaders['cache-control'] = 'no-store';

            res.writeHead(upstreamRes.statusCode || 200, respHeaders);
            res.end(outBuf);
            markFinished(upstreamRes.statusCode || 200, null, respHeaders, null);
          } catch (err) {
            markFinished(502, err.message, respHeaders, null);
            if (!res.headersSent) {
              res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Open View proxy HTML injection failed: ' + err.message);
            }
          }
        });
        upstreamRes.on('error', (err) => {
          markFinished(502, err.message, respHeaders, null);
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Upstream response error: ' + err.message);
          }
        });
      },
    );

    upstreamReq.on('error', (err) => {
      markFinished(502, err.message);
      if (res.headersSent) return;
      const html = `<!doctype html><html lang="ko"><meta charset="utf-8"><body style="font-family:system-ui,sans-serif;padding:32px;background:#f8fafc;color:#0f172a;">
        <h2 style="margin:0 0 8px;">대상 개발서버(${escapeHtmlSimple(t.origin)})에 연결할 수 없습니다</h2>
        <p style="color:#475569;font-size:14px;">오류: <code>${escapeHtmlSimple(err.message)}</code></p>
        <p style="color:#475569;font-size:13px;">대상 프로젝트(예: <code>npm run dev</code>)가 해당 포트에서 실행 중인지 확인한 뒤 다시 시도해 주세요.</p>
      </body></html>`;
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });

    res.on('close', () => {
      if (!settled && !res.writableEnded) {
        upstreamReq.destroy();
        markFinished(499, 'Client aborted request');
      }
    });

    req.pipe(upstreamReq);
  });

  // WebSocket HMR / Realtime upgrade tunneling on loopback only (enforce Host + Origin)
  server.on('upgrade', (req, clientSocket, head) => {
    const reqHost = req.headers.host || '';
    if (reqHost !== `127.0.0.1:${actualProxyPort}` && reqHost !== `localhost:${actualProxyPort}`) {
      clientSocket.destroy();
      return;
    }
    const reqOrigin = req.headers.origin;
    if (
      reqOrigin &&
      reqOrigin !== `http://127.0.0.1:${actualProxyPort}` &&
      reqOrigin !== `http://localhost:${actualProxyPort}`
    ) {
      clientSocket.destroy();
      return;
    }
    const t = currentTarget;
    const onConnect = () => {
      let rawReq = `${req.method || 'GET'} ${req.url || '/'} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const val = k.toLowerCase() === 'host' ? t.hostHeader : v;
        if (Array.isArray(val)) {
          for (const item of val) rawReq += `${k}: ${item}\r\n`;
        } else {
          rawReq += `${k}: ${val}\r\n`;
        }
      }
      rawReq += '\r\n';
      upstreamSocket.write(rawReq);
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    };

    const upstreamSocket =
      t.protocol === 'https:'
        ? tls.connect({ host: t.hostname, port: t.port, servername: t.hostname }, onConnect)
        : net.connect({ host: t.hostname, port: t.port }, onConnect);

    upstreamSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstreamSocket.destroy());
  });

  async function listen(port = 0) {
    await new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      server.once('error', onErr);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onErr);
        const addr = server.address();
        actualProxyPort = typeof addr === 'object' && addr ? addr.port : port;
        actualProxyOrigin = `http://127.0.0.1:${actualProxyPort}`;
        resolve();
      });
    });
    return {
      proxyPort: actualProxyPort,
      proxyUrl: actualProxyOrigin,
      targetUrl: currentTarget.origin,
      bridgeNonce,
    };
  }

  async function close() {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    bridgeNonce,
    setTarget,
    setUiOrigin,
    clearReplayCache: () => replayCache.clear(),
    getReplayableRequest: (id) => replayCache.get(id) || null,
    getInfo: () => ({
      proxyPort: actualProxyPort,
      proxyUrl: actualProxyOrigin,
      targetUrl: currentTarget.origin,
      bridgeNonce,
    }),
    listen,
    close,
  };
}
