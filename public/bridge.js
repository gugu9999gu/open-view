(function () {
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
  var activeInteraction = null;
  var interactionClearTimer = null;

  function beginInteractionScope(el, eventType) {
    activeInteraction = {
      id: makeTraceId(),
      t0: performance.now(),
      eventType: eventType || 'click',
      tag: el && el.tagName ? el.tagName.toLowerCase() : 'el',
      label: el ? String(el.innerText || el.value || el.id || el.tagName || '').trim().slice(0, 48) : '',
      route: location.pathname
    };
    clearTimeout(interactionClearTimer);
    interactionClearTimer = setTimeout(function () {
      activeInteraction = null;
    }, 0);
    return activeInteraction;
  }
  var prevElValues = new WeakMap();
  var beaconFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  // The Studio may be open as localhost or 127.0.0.1 and sends no referrer, so a message goes to both; the browser drops the other.
  var UI_ORIGIN_KNOWN = false;
  try {
    var ancestor = location.ancestorOrigins && location.ancestorOrigins[0];
    if (ancestor && isAllowedUiOrigin(ancestor)) { UI_ORIGIN = ancestor; UI_ORIGIN_KNOWN = true; }
  } catch (_) {}
  function uiTargets() {
    if (UI_ORIGIN_KNOWN) return [UI_ORIGIN];
    try {
      var b = new URL(UI_ORIGIN);
      if (b.hostname === '127.0.0.1' || b.hostname === 'localhost') {
        return [b.protocol + '//127.0.0.1:' + b.port, b.protocol + '//localhost:' + b.port];
      }
    } catch (_) {}
    return [UI_ORIGIN];
  }
  function post(type, payload) {
    try {
      if (window.parent && window.parent !== window) {
        if (UI_ORIGIN) {
          var msg = { channel: 'open-view', nonce: NONCE, type: type, payload: payload };
          var targets = uiTargets();
          for (var t = 0; t < targets.length; t++) {
            try { window.parent.postMessage(msg, targets[t]); } catch (_) {}
          }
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

  var FIBER_SENSITIVE_KEY_RE = /pass|secret|token|auth|cookie|key|jwt|session|card|email|phone|ssn|credential/i;
  var FIBER_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g;
  var FIBER_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  var fiberRenderTracker = new WeakMap();

  function redactClientText(str) {
    return String(str || '')
      .replace(FIBER_JWT_RE, '[REDACTED_JWT]')
      .replace(FIBER_EMAIL_RE, '•••@•••.••')
      .replace(/((?:Bearer|Basic)\s+)[A-Za-z0-9._\-+/=]{6,}/gi, '$1[REDACTED]');
  }

  function sanitizeFiberVal(val, depth) {
    if (val === null || val === undefined) return val;
    var t = typeof val;
    if (t === 'boolean' || t === 'number') return val;
    if (t === 'string') return redactClientText(val.slice(0, 120));
    if (t === 'function') return '[Function ' + (val.name || 'anon') + ']';
    if (depth >= 2) return Array.isArray(val) ? '[Array(' + val.length + ')]' : '[Object]';
    if (Array.isArray(val)) {
      var arrOut = [];
      for (var i = 0; i < Math.min(val.length, 10); i++) arrOut.push(sanitizeFiberVal(val[i], depth + 1));
      return arrOut;
    }
    if (t === 'object') {
      if (val.$$typeof) return '[ReactElement]';
      var objOut = {};
      var ks = Object.keys(val);
      var cnt = 0;
      for (var k = 0; k < ks.length && cnt < 20; k++) {
        var key = ks[k];
        if (key === 'children' || key.indexOf('_') === 0) continue;
        cnt++;
        objOut[key] = FIBER_SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : sanitizeFiberVal(val[key], depth + 1);
      }
      return objOut;
    }
    return String(val).slice(0, 80);
  }

  function extractFrameworkSource(el) {
    try {
      var cur = el;
      for (var d = 0; cur && d < 6; d++, cur = cur.parentElement) {
        // Astro dev metadata
        var astroFile = cur.getAttribute && cur.getAttribute('data-astro-source-file');
        if (astroFile) {
          var astroLoc = cur.getAttribute('data-astro-source-loc') || '1:1';
          var astroLine = parseInt(String(astroLoc).split(':')[0], 10) || 1;
          return { framework: 'astro', debugSource: { fileName: String(astroFile), lineNumber: astroLine } };
        }
        // Svelte 4/5 dev metadata
        if (cur.__svelte_meta && cur.__svelte_meta.loc && cur.__svelte_meta.loc.file) {
          return {
            framework: 'svelte',
            debugSource: {
              fileName: String(cur.__svelte_meta.loc.file),
              lineNumber: Number(cur.__svelte_meta.loc.line || 0) + 1
            }
          };
        }
        // Vue 3 dev metadata
        if (cur.__vueParentComponent && cur.__vueParentComponent.type && cur.__vueParentComponent.type.__file) {
          return {
            framework: 'vue',
            componentName: cur.__vueParentComponent.type.name || cur.__vueParentComponent.type.__name || null,
            debugSource: {
              fileName: String(cur.__vueParentComponent.type.__file),
              lineNumber: 1
            }
          };
        }
      }
    } catch (_) {}
    return null;
  }

  function inspectReactFiber(el, includeDetails) {
    var result = { reactComponent: null, debugSource: null, handlers: [], props: null, hooks: null, rerendersPerSec: null, framework: null };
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
            if (includeDetails) {
              if (cur.memoizedProps && typeof cur.memoizedProps === 'object') {
                result.props = sanitizeFiberVal(cur.memoizedProps, 0);
              }
              if (cur.memoizedState && typeof cur.memoizedState === 'object') {
                var hookVals = [];
                var st = cur.memoizedState;
                var hCount = 0;
                while (st && hCount < 12) {
                  if (Object.prototype.hasOwnProperty.call(st, 'memoizedState') && (st.queue || typeof st.memoizedState !== 'object' || st.memoizedState === null)) {
                    hookVals.push(sanitizeFiberVal(st.memoizedState, 0));
                  }
                  st = st.next;
                  hCount++;
                }
                if (hookVals.length) result.hooks = hookVals;
              }
              // Track component render frequency when inspected
              var nowMs = Date.now();
              var tracker = fiberRenderTracker.get(cur.type) || { stamps: [], lastWarn: 0 };
              tracker.stamps = tracker.stamps.filter(function (ts) { return nowMs - ts <= 1000; });
              tracker.stamps.push(nowMs);
              fiberRenderTracker.set(cur.type, tracker);
              result.rerendersPerSec = tracker.stamps.length;
              if (tracker.stamps.length >= 15 && nowMs - tracker.lastWarn > 3000) {
                tracker.lastWarn = nowMs;
                post('rerender-warning', {
                  component: result.reactComponent || 'Component',
                  rate: tracker.stamps.length,
                  route: location.pathname,
                  file: result.debugSource ? result.debugSource.fileName : null,
                  line: result.debugSource ? result.debugSource.lineNumber : null
                });
              }
            }
            if (result.reactComponent) break;
          }
          cur = cur._debugOwner || cur.return;
          hops++;
        }
      }
      if (!result.debugSource) {
        var fw = extractFrameworkSource(el);
        if (fw) {
          result.framework = fw.framework;
          result.debugSource = fw.debugSource;
          if (!result.reactComponent && fw.componentName) result.reactComponent = fw.componentName;
        }
      }
    } catch (_) {}
    return result;
  }

  function buildPayload(el, includeFiberDetails) {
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
      text = String(el.textContent).replace(/\s+/g, ' ').trim().slice(0, 120);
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
    var cls = String(rawCls || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    var reactInfo = inspectReactFiber(el, Boolean(includeFiberDetails));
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
      framework: reactInfo.framework,
      debugSource: reactInfo.debugSource,
      handlers: reactInfo.handlers,
      props: reactInfo.props,
      hooks: reactInfo.hooks,
      rerendersPerSec: reactInfo.rerendersPerSec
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
      var payload = buildPayload(target, true);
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
      var pinPayload = buildPayload(target, true);
      showOverlay(target, pinPayload.role);
      if (hudUpdateFn) hudUpdateFn(pinPayload);
      post('pin-hover', pinPayload);
      return;
    }
    var scope = beginInteractionScope(target, 'click');
    var payload = buildPayload(target);
    payload.eventType = 'click';
    payload.interactionId = scope.id;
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
    var scope = beginInteractionScope(target, 'change');
    var payload = buildPayload(target);
    var before = prevElValues.has(target) ? prevElValues.get(target) : null;
    prevElValues.set(target, payload.value);
    payload.eventType = 'change';
    payload.interactionId = scope.id;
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
    var scope = beginInteractionScope(target, 'submit');
    var payload = buildPayload(target);
    payload.eventType = 'submit';
    payload.interactionId = scope.id;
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
      if (/\.supabase\.co$/i.test(hostname) || path.indexOf('/rest/v1/') === 0) {
        provider = 'Supabase';
        if ((m = path.match(/^\/rest\/v1\/([^/?#]+)/))) tableHint = m[1];
        else if ((m = path.match(/^\/functions\/v1\/([^/?#]+)/))) tableHint = 'fn:' + m[1];
        else if (path.indexOf('/auth/v1/') === 0) tableHint = 'auth';
      } else if (/firestore\.googleapis\.com|firebaseio\.com|identitytoolkit\.googleapis\.com|securetoken\.googleapis\.com/i.test(hostname)) {
        provider = /firestore\.googleapis\.com|firebaseio\.com/i.test(hostname) ? 'Firestore' : 'Firebase';
        if ((m = path.match(/\/documents\/([^?#]+)/))) tableHint = m[1].split('/').slice(0, 2).join('/');
      } else if ((m = path.match(/^\/mcp\/([^/?#]+)/))) {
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
      var curInteraction = activeInteraction;
      var interactionId = curInteraction ? curInteraction.id : null;
      var clientOffsetMs = curInteraction ? Math.max(0, Math.round((start - curInteraction.t0) * 10) / 10) : null;
      var nextInit = init ? Object.assign({}, init) : {};
      if (isSameOriginUrl(url)) {
        try {
          var headers = new Headers((init && init.headers) || (input && typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined));
          if (!headers.has('x-open-view-trace')) headers.set('x-open-view-trace', traceId);
          if (interactionId && !headers.has('x-open-view-interaction')) headers.set('x-open-view-interaction', interactionId);
          nextInit.headers = headers;
        } catch (_) {}
      }
      return origFetch.call(this, input, nextInit).then(function (res) {
        var end = performance.now();
        if (!isNoisyPath(cleanPath)) {
          var isMsw = false;
          try {
            var swUrl = navigator.serviceWorker && navigator.serviceWorker.controller && navigator.serviceWorker.controller.scriptURL;
            if (swUrl && /mockServiceWorker/i.test(swUrl)) isMsw = true;
            if (res.headers && res.headers.get && res.headers.get('x-powered-by') && /msw/i.test(res.headers.get('x-powered-by'))) isMsw = true;
          } catch (_) {}
          if (isMsw) {
            post('msw-mock-intercepted', { method: method, url: cleanPath, route: location.pathname, status: res.status, traceId: traceId });
          }
          post('network', {
            traceId: traceId,
            interactionId: interactionId,
            clientOffsetMs: clientOffsetMs,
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

  // WebSocket text frame capture (skips HMR sockets, rate-limited 60 frames/min, 2KB clamp, 1st-pass redacted)
  if (typeof window.WebSocket === 'function' && !window.WebSocket.__ovWrapped) {
    var OrigWebSocket = window.WebSocket;
    var WS_HMR_RE = /\/_next\/webpack-hmr|turbopack-hmr|vite-hmr|@vite\/client|sockjs-node/i;
    var wsFrameTimestamps = [];
    function allowWsFrame() {
      var now = Date.now();
      wsFrameTimestamps = wsFrameTimestamps.filter(function (t) { return now - t < 60000; });
      if (wsFrameTimestamps.length >= 60) return false;
      wsFrameTimestamps.push(now);
      return true;
    }
    function redactWsText(raw) {
      var s = typeof raw === 'string' ? raw.slice(0, 2048) : '[binary frame]';
      return redactClientText(s).replace(
        /(["']?[A-Za-z0-9_.\-]*(?:pass|secret|token|auth|cookie|key|jwt|session|card)[A-Za-z0-9_.\-]*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^&\s\r\n,}\]]+)/gi,
        '$1[REDACTED]'
      );
    }
    function WrappedWebSocket(url, protocols) {
      var ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
      var urlStr = String(url || '');
      if (!WS_HMR_RE.test(urlStr)) {
        var cleanUrl = urlStr.split('?')[0];
        var origWsSend = ws.send.bind(ws);
        ws.send = function (data) {
          try {
            if (allowWsFrame()) {
              post('ws-frame', { direction: 'out', url: cleanUrl, data: redactWsText(data), route: location.pathname });
            }
          } catch (_) {}
          return origWsSend(data);
        };
        ws.addEventListener('message', function (ev) {
          try {
            if (allowWsFrame()) {
              post('ws-frame', { direction: 'in', url: cleanUrl, data: redactWsText(ev.data), route: location.pathname });
            }
          } catch (_) {}
        });
      }
      return ws;
    }
    WrappedWebSocket.prototype = OrigWebSocket.prototype;
    WrappedWebSocket.CONNECTING = OrigWebSocket.CONNECTING;
    WrappedWebSocket.OPEN = OrigWebSocket.OPEN;
    WrappedWebSocket.CLOSING = OrigWebSocket.CLOSING;
    WrappedWebSocket.CLOSED = OrigWebSocket.CLOSED;
    WrappedWebSocket.__ovWrapped = true;
    window.WebSocket = WrappedWebSocket;
  }

  // Console error/warn & runtime error capture (max 300 chars, 5 stack lines)
  function clipStack(stk) {
    if (!stk) return null;
    return String(stk).split('\n').slice(0, 5).join('\n').slice(0, 600);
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
      return String((clone && clone.textContent) || '').replace(/\s+/g, ' ').trim();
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
        var countMatch = combined.match(/(\d+)\s+Issues?\b/i);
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

  // SPA Route hooks (single unified hook for route sync + design capture + page thumbnail capture)
  var lastTrackedRoute = location.pathname;
  function emitRouteChange(cause) {
    var next = location.pathname;
    var prev = lastTrackedRoute;
    lastTrackedRoute = next;
    post('route', { route: next, from: prev, cause: cause });
    if (typeof scheduleDesignCapture === 'function') scheduleDesignCapture(700);
    if (typeof schedulePageSnapshot === 'function') schedulePageSnapshot(1200);
  }
  function wrapHistoryMethod(fn) {
    var orig = history[fn];
    if (typeof orig !== 'function') return;
    history[fn] = function () {
      var r = orig.apply(this, arguments);
      emitRouteChange(fn === 'replaceState' ? 'replace' : 'push');
      return r;
    };
  }
  wrapHistoryMethod('pushState');
  wrapHistoryMethod('replaceState');
  window.addEventListener('popstate', function () {
    emitRouteChange('pop');
  });
  window.addEventListener('hashchange', function () { emitRouteChange('hash'); });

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
  function textOf(el) { return String(el.textContent || '').replace(/\s+/g, ' ').trim(); }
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
    'border', 'border-radius', 'box-shadow', 'text-align',
    'height', 'top', 'right', 'bottom', 'left', 'z-index', 'overflow', 'opacity', 'object-fit', 'background-image'
  ];
  // Values that only restate the browser default; leaving them out keeps the snapshot small.
  var DS_STYLE_DEFAULTS = { top: 'auto', right: 'auto', bottom: 'auto', left: 'auto', 'z-index': 'auto', overflow: 'visible', opacity: '1', 'object-fit': 'fill', 'background-image': 'none' };
  var DS_SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, LINK: 1, META: 1, SVG: 0 };
  function maskSafeText(s) {
    return String(s || '')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '•••@•••.••')
      .replace(/\b01[016789]-?\d{3,4}-?\d{4}\b/g, '010-••••-••••')
      .replace(/\b\d{10,}\b/g, '••••••••••');
  }
  function cloneWithStyles(rootEl, opts) {
    var pageMode = Boolean(opts && opts.pageMode);
    var maxNodes = pageMode ? 600 : 320;
    var maxOut = pageMode ? 96000 : 46000;
    var nodes = 0;
    var budget = pageMode ? 72000 : 30000;
    function walkClone(node) {
      if (nodes >= maxNodes || budget <= 0) return null;
      if (node.nodeType === 3) {
        return document.createTextNode(maskSafeText(node.nodeValue || ''));
      }
      if (node.nodeType !== 1) return null;
      var tag = String(node.tagName || '').toUpperCase();
      if (node.id === '__ov_hover_box__' || node.id === '__ov_standalone_host__') return null;
      if (tag === 'SCRIPT' || tag === 'IFRAME' || tag === 'OBJECT' || tag === 'EMBED' || tag === 'LINK' || tag === 'META') return null;
      nodes += 1;
      if (pageMode && tag === 'IMG') {
        var ph = document.createElement('div');
        try {
          var ir = node.getBoundingClientRect();
          ph.setAttribute('style', 'display:inline-block;background:#26262a;border-radius:4px;width:' + Math.max(16, Math.round(ir.width || 48)) + 'px;height:' + Math.max(16, Math.round(ir.height || 32)) + 'px;');
        } catch (err) {
          ph.setAttribute('style', 'display:inline-block;background:#26262a;width:48px;height:32px;');
        }
        budget -= 120;
        return ph;
      }
      if (pageMode && tag === 'CANVAS') {
        var cWrap = document.createElement('div');
        var dataUrl = '';
        try {
          var cr = node.getBoundingClientRect();
          var cw = Math.min(320, Math.max(40, Math.round(cr.width || node.width || 240)));
          var ch = Math.min(200, Math.max(30, Math.round((cr.height || node.height || 140) * (cw / Math.max(1, cr.width || node.width || cw)))));
          var tmp = document.createElement('canvas');
          tmp.width = cw;
          tmp.height = ch;
          var tctx = tmp.getContext('2d');
          if (tctx) {
            tctx.drawImage(node, 0, 0, cw, ch);
            dataUrl = tmp.toDataURL('image/jpeg', 0.6);
          }
        } catch (err) {
          dataUrl = '';
        }
        if (dataUrl && dataUrl.indexOf('data:image/jpeg;base64,') === 0 && dataUrl.length < 28000) {
          var imgEl = document.createElement('img');
          imgEl.setAttribute('src', dataUrl);
          imgEl.setAttribute('style', 'display:block;max-width:100%;height:auto;border-radius:4px;');
          cWrap.appendChild(imgEl);
          budget -= dataUrl.length;
        } else {
          cWrap.setAttribute('style', 'display:block;background:#1f2430;border:1px solid #333;border-radius:4px;min-height:80px;');
          budget -= 120;
        }
        return cWrap;
      }
      var copy = document.createElement(node.tagName.toLowerCase());
      var attrs = node.attributes || [];
      for (var i = 0; i < attrs.length; i++) {
        var an = attrs[i].name.toLowerCase();
        var av = attrs[i].value || '';
        if (an.indexOf('on') === 0) continue;
        if (an === 'href' || an === 'src') {
          if (/^\s*javascript:/i.test(av)) continue;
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
            if (!val || DS_STYLE_DEFAULTS[prop] === val) continue;
            if (prop === 'box-shadow' && val === 'none') continue;
            if (prop === 'margin' && val === '0px') continue;
            if (prop === 'padding' && val === '0px') continue;
            if (prop === 'border-radius' && val === '0px') continue;
            if (prop === 'background-color' && val === 'rgba(0, 0, 0, 0)') continue;
            inlineCss += prop + ':' + val + ';';
          }
          if (inlineCss) copy.setAttribute('style', inlineCss);
          budget -= inlineCss.length;
        } catch (err) {}
      }
      budget -= 40 + String(copy.getAttribute('class') || '').length;
      var kids = node.childNodes || [];
      for (var k = 0; k < kids.length && nodes < maxNodes && budget > 0; k++) {
        var c = walkClone(kids[k]);
        if (c) copy.appendChild(c);
      }
      return copy;
    }
    var res = walkClone(rootEl);
    if (!res) return '';
    return res.outerHTML.slice(0, maxOut);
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
  // Framework wrappers (Next.js router/segment nodes, next/link, providers) are never a design source.
  var DS_FRAMEWORK_RE = /^(?:SegmentViewNode|SegmentStateProvider|SegmentBoundaryTriggerNode|InnerLayoutRouter|OuterLayoutRouter|RenderFromTemplateContext|InnerScrollAndFocusHandler|ScrollAndFocusHandler|ErrorBoundaryHandler|GlobalError|HotReload|ReactDevOverlay|ServerRoot|Root|ClientPageRoot|ClientSegmentRoot|LinkComponent|Link|Image|ImageElement|Script|Head|AppContainer)$|(?:Provider|Boundary|Router|Context)$/;
  // Names of the project's own components, sent by the Studio from its static scan.
  var DS_NAMES = null;
  function fiberName(f) {
    var t = f && f.type;
    if (!t || typeof t === 'string') return '';
    return t.displayName || t.name || (t.render && (t.render.displayName || t.render.name)) || (t.type && (t.type.displayName || t.type.name)) || '';
  }
  // The component whose outermost DOM node this element is, or '' when another element sits between them.
  function fiberOf(el) {
    var keys = Object.keys(el);
    for (var i = 0; i < keys.length; i++) if (keys[i].indexOf('__reactFiber$') === 0) return el[keys[i]];
    return null;
  }
  // Dev builds record which component wrote each element; for Server Components that record is the only trace on the client.
  function ownerName(f) {
    var o = f && f._debugOwner;
    if (!o) return '';
    return typeof o.name === 'string' ? o.name : fiberName(o);
  }
  function isDesignName(n) { return Boolean(n) && /^[A-Z]/.test(n) && !DS_FRAMEWORK_RE.test(n); }
  function componentRootName(el) {
    try {
      var f = fiberOf(el);
      if (!f) return '';
      for (var g = f.return, hops = 0; g && hops < 12; hops++, g = g.return) {
        if (typeof g.type === 'string') break;
        if (isDesignName(fiberName(g))) return fiberName(g);
      }
      // The element is a component's root when the component wrote it and its parent element came from someone else.
      var own = ownerName(f);
      if (isDesignName(own)) {
        var pf = el.parentElement && fiberOf(el.parentElement);
        if (!pf || ownerName(pf) !== own) return own;
      }
    } catch (_) {}
    return '';
  }
  var dsCaptureTimer = null;
  var dsLateTimer = null;
  function ovCaptureDesignSnapshots() {
    if (!document.body) return;
    try {
      var vw = window.innerWidth || 1280;
      var vh = window.innerHeight || 720;
      // One instance per component: the project's own (by name from the Studio), else those whose name says calendar/card/table/...
      var named = [];
      var seenName = {};
      var all = document.body.getElementsByTagName('*');
      for (var a = 0; a < all.length && a < 5000 && named.length < 40; a++) {
        var nm = componentRootName(all[a]);
        if (!nm || seenName[nm]) continue;
        if (DS_NAMES ? !DS_NAMES[nm] : !classifyBlockKind(all[a], nm, typeof all[a].className === 'string' ? all[a].className : '')) continue;
        var ra = all[a].getBoundingClientRect();
        if (ra.width < 48 || ra.height < 24) continue;
        seenName[nm] = 1;
        named.push({ el: all[a], name: nm });
      }
      var generic = toArr(document.querySelectorAll('[data-ov-src], [role="grid"], [role="dialog"], [role="search"], table, article, section, [data-slot="card"], [data-slot="calendar"], [class*="bg-card"], [class*="calendar"]'));
      var candidates = named.concat(generic.map(function (g) { return { el: g, name: '' }; }));
      var picked = [];
      var blocks = [];
      for (var i = 0; i < candidates.length && blocks.length < 16; i++) {
        var el = candidates[i].el;
        var candName = candidates[i].name;
        if (!el || el.id === '__ov_hover_box__' || el.id === '__ov_standalone_host__') continue;
        if (el.closest && el.closest('#__ov_standalone_host__')) continue;
        var tagUpper = String(el.tagName || '').toUpperCase();
        var elRole = (el.getAttribute && el.getAttribute('role')) || '';
        if ((tagUpper === 'NAV' || tagUpper === 'ASIDE' || tagUpper === 'HEADER' || tagUpper === 'FOOTER') && elRole !== 'dialog') continue;
        var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (!rect || rect.width < 48 || rect.height < 24) continue;
        if (rect.width >= vw * 0.92 && rect.height >= vh * 0.85) continue;
        if (picked.indexOf(el) >= 0) continue;
        // A generic container inside something already captured adds nothing; a named component still does.
        var insideAlready = false;
        for (var p = 0; p < picked.length && !candName; p++) {
          if (picked[p].contains(el)) { insideAlready = true; break; }
        }
        if (insideAlready) continue;
        var fiber = inspectReactFiber(el);
        var ovSrc = el.getAttribute('data-ov-src') || '';
        var cls = typeof el.className === 'string' ? el.className : '';
        var sym = candName || componentRootName(el);
        if (!sym && fiber.reactComponent && !DS_FRAMEWORK_RE.test(fiber.reactComponent)) sym = fiber.reactComponent;
        var kind = classifyBlockKind(el, sym, cls);
        if (!kind && !ovSrc && !sym) continue;
        if (!kind) kind = 'card';
        var tagSeq = [];
        var subEls = el.querySelectorAll ? toArr(el.querySelectorAll('*')).slice(0, 80) : [];
        tagSeq.push(String(el.tagName || 'div').toLowerCase());
        for (var j = 0; j < subEls.length; j++) tagSeq.push(String(subEls[j].tagName || 'div').toLowerCase());
        if (tagSeq.length < 3 && kind === 'card' && !candName) continue;
        var dsId = el.getAttribute('data-ov-ds-id') || ('ds_' + (blocks.length + 1) + '_' + Math.abs(Math.round(rect.top)));
        el.setAttribute('data-ov-ds-id', dsId);
        var styleTags = [];
        if (/(?:^|\s)(?:flex|grid|gap-|p[xytrbl]?-|m[xytrbl]?-|bg-|text-|border|rounded|shadow)/.test(cls)) styleTags.push('Tailwind');
        if (/_[A-Za-z0-9_-]{4,}/.test(cls)) styleTags.push('CSS Module');
        if (el.getAttribute('style')) styleTags.push('Inline');
        if (!styleTags.length && cls) styleTags.push('Global CSS');
        var parts = ovSrc ? ovSrc.split(':') : [];
        var fFile = parts[0] || (fiber.debugSource && fiber.debugSource.fileName) || null;
        var fLine = parts[1] ? Number(parts[1]) : (fiber.debugSource && fiber.debugSource.lineNumber) || null;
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
          classTokens: cls.split(/\s+/).slice(0, 50),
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
      } else if (dsRetries < 5) {
        dsRetries += 1;
        clearTimeout(dsLateTimer);
        dsLateTimer = setTimeout(ovCaptureDesignSnapshots, 2000);
      }
    } catch (err) {}
  }
  var dsRetries = 0;
  function scheduleDesignCapture(delayMs) {
    dsRetries = 0;
    clearTimeout(dsCaptureTimer);
    clearTimeout(dsLateTimer);
    dsCaptureTimer = setTimeout(ovCaptureDesignSnapshots, typeof delayMs === 'number' ? delayMs : 650);
    dsLateTimer = setTimeout(ovCaptureDesignSnapshots, 2200);
  }
  var pfSnapTimer = null;
  function ovCapturePageSnapshot() {
    try {
      if (!document.body) return;
      var html = cloneWithStyles(document.body, { pageMode: true });
      if (!html) return;
      post('page-snapshot', {
        route: location.pathname,
        html: html,
        viewport: { w: window.innerWidth || 1280, h: window.innerHeight || 800 },
        capturedAt: new Date().toISOString()
      });
    } catch (err) {}
  }
  function schedulePageSnapshot(delayMs) {
    clearTimeout(pfSnapTimer);
    pfSnapTimer = setTimeout(ovCapturePageSnapshot, typeof delayMs === 'number' ? delayMs : 1200);
  }
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    scheduleDesignCapture(700);
    schedulePageSnapshot(1200);
  } else {
    window.addEventListener('DOMContentLoaded', function () {
      scheduleDesignCapture(700);
      schedulePageSnapshot(1200);
    });
  }

  window.addEventListener('message', function (e) {
    if (!isAllowedUiOrigin(e.origin)) return;
    if (!e.data || e.data.nonce !== NONCE) return;
    if (e.origin) { UI_ORIGIN = e.origin; UI_ORIGIN_KNOWN = true; }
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
      if (Array.isArray(e.data.names)) {
        DS_NAMES = {};
        e.data.names.slice(0, 800).forEach(function (n) { if (typeof n === 'string') DS_NAMES[n] = 1; });
      }
      ovCaptureDesignSnapshots();
    } else if (e.data.type === 'pf:capture') {
      ovCapturePageSnapshot();
    } else if (typeof e.data.type === 'string' && e.data.type.indexOf('ov:rt-') === 0) {
      if (window.__OPEN_VIEW_RT_CTRL__ && typeof window.__OPEN_VIEW_RT_CTRL__.handleControl === 'function') {
        window.__OPEN_VIEW_RT_CTRL__.handleControl(e.data);
      }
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

  // A framed app navigating to an OAuth page would only show the provider's refusal; hand the URL to the Studio instead.
  var OAUTH_HOST_RE = new RegExp("(?:^|\\.)(?:accounts\\.google\\.com|kauth\\.kakao\\.com|nid\\.naver\\.com|appleid\\.apple\\.com|login\\.microsoftonline\\.com|login\\.live\\.com)$", 'i');
  var OAUTH_PATH_RE = new RegExp("\\/(?:auth\\/v1\\/authorize|__\\/auth\\/handler|oauth2?\\/(?:v\\d+\\/)?authorize|login\\/oauth\\/authorize|dialog\\/oauth|authorize)(?:\\/|$)", 'i');
  if (!IS_STANDALONE && window.navigation && typeof window.navigation.addEventListener === 'function') {
    window.navigation.addEventListener('navigate', function (ev) {
      try {
        var dest = new URL(ev.destination.url);
        if (dest.origin === location.origin || !ev.cancelable || !/^https?:$/.test(dest.protocol)) return;
        if (!OAUTH_HOST_RE.test(dest.hostname) && !OAUTH_PATH_RE.test(dest.pathname)) return;
        ev.preventDefault();
        post('oauth-blocked', { url: dest.href });
      } catch (_) {}
    });
  }

  post('bridge-ready', { route: location.pathname, title: document.title, standalone: IS_STANDALONE });
  if (authBC && IS_STANDALONE) announceAuth();
})();
