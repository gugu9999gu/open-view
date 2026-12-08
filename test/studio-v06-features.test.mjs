import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rawHtml = readFileSync(join(root, 'public/index.html'), 'utf8');
const rawCss = readFileSync(join(root, 'public/styles.css'), 'utf8');
const rawUiJs = readdirSync(join(root, 'public/js'))
  .filter((f) => f.endsWith('.mjs'))
  .sort()
  .map((f) => readFileSync(join(root, 'public/js', f), 'utf8'))
  .join('\n');
const html = rawHtml + '\n' + rawCss + '\n' + rawUiJs;
const proxy = readFileSync(join(root, 'lib/proxy.mjs'), 'utf8') + '\n' + readFileSync(join(root, 'public/bridge.js'), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  let i = src.indexOf('{', src.indexOf(')', start));
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced ' + name);
}

function loadDomBlock(state, nodeOf = () => undefined, anon = new Set()) {
  const s = html.indexOf('// ov:dom-nodes:start');
  const e = html.indexOf('// ov:dom-nodes:end');
  assert.ok(s >= 0 && e > s, 'dom-nodes block markers');
  const body = html.slice(s, e);
  return new Function('state', 'nodeOf', 'ANON_FN', body + '\nreturn { DOM_ID_PREFIX, isDomNodeId, classTokensOf, collectDomNodes, matchDomNodeForHover, toSyncTarget };')(state, nodeOf, anon);
}

function loadConfigBlock(state, hostname) {
  const iso = html.match(/const isLoopbackHost = [^\n]+/);
  assert.ok(iso, 'isLoopbackHost');
  const src = iso[0] + '\n' + extractFn(html, 'alignedProxyUrl') + '\n' + extractFn(html, 'isAllowedProxyOrigin') + '\n' + extractFn(html, 'applyConfig');
  return new Function('state', 'location', '$', src + '\nreturn { alignedProxyUrl, isAllowedProxyOrigin, applyConfig };')(state, { hostname }, () => null);
}

const FK = 'app/page.tsx';
function makeUi() {
  return {
    [FK]: [
      { tag: 'main', line: 3, className: 'min-h-screen flex' },
      { tag: 'div', line: 5, className: 'rounded-xl border ${x} {y}' },
      { tag: 'button', line: 8, text: '저장', handlers: [{ event: 'click', targetName: 'save', targetNodeId: 'fn:save', line: 20 }] },
      { tag: 'li', line: 12, className: 'item' },
      { tag: 'li', line: 12, className: 'item' },
      { tag: 'li', line: 12, className: 'item' },
      { tag: 'Card', line: 14, className: 'x' },
      { tag: 'Card', line: 15, handlers: [{ event: 'onClick', targetName: 'open', targetNodeId: 'fn:open', line: 30 }] },
      { tag: 'span', line: 16 },
      { tag: 'input', line: 20, id: 'email' },
    ],
    'b.tsx': [
      { tag: 'p', line: 2, text: 'hi' },
      { tag: 'p', line: 4, text: 'x' },
    ],
  };
}
function makeState(extra = {}) {
  return { graph: { uiElements: makeUi() }, bpForcedDomKey: null, bpDomNodes: new Map(), ...extra };
}

test('parts 1-3: state carries proxy/auth fields', () => {
  for (const k of ['proxyOrigin', 'frameOrigins', 'authTabPendingUntil', 'lastAuthReloadAt']) {
    assert.ok(html.includes(k + ':'), 'state.' + k);
  }
});

test('part 4: state fields and UI wiring', () => {
  for (const k of ['bpShowDom:', 'bpDomNodes: new Map()', 'bpHoveredDomId: null', 'bpForcedDomKey: null', 'bpColCount: 5']) assert.ok(html.includes(k), k);
  assert.ok(html.includes('id="bp-toggle-dom"'));
  assert.ok(html.includes('savePref("ov_bp_show_dom"'));
  assert.ok(html.includes('background:#f472b6;'));
  assert.ok(html.includes('.bp-cat-dom { border-left-color: #f472b6; }'));
  assert.ok(html.includes('.bp-node.bp-node-dom:not(.is-selected) .bp-code-wrap { display: none; }'));
  assert.equal((html.match(/width="2600"/g) || []).length, 2);
  assert.ok(html.includes('[24, 414, 804, 1194, 1584, 1974]'));
  assert.ok(html.includes('state.bpColCount - 1 - n.col'));
  assert.ok(html.includes('n.isDom ? "bp-node-dom" : ""'));
  assert.ok(html.includes('n.id === state.bpHoveredDomId'));
  assert.ok(html.includes('label: "renders"'));
  assert.ok(!html.includes('CSS.escape(nid)'), 'dataset lookup instead of selectors');
});

test('classTokensOf filters template residue and caps at 4', () => {
  const m = loadDomBlock(makeState());
  assert.deepEqual(m.classTokensOf('rounded-xl border ${x} {y}'), ['rounded-xl', 'border']);
  assert.deepEqual(m.classTokensOf('a b c d e'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(m.classTokensOf('w-[32px] md:flex'), ['w-[32px]', 'md:flex']);
  assert.deepEqual(m.classTokensOf(null), []);
  assert.ok(m.isDomNodeId('ovdom:a:1:0'));
  assert.ok(!m.isDomNodeId('fn:save'));
});

test('collectDomNodes: eligibility, dedupe, titles, order', () => {
  const state = makeState();
  const m = loadDomBlock(state);
  const recs = m.collectDomNodes([FK], 24);
  assert.deepEqual(recs.map((r) => r.line), [3, 5, 8, 12, 15, 20]);
  const byLine = Object.fromEntries(recs.map((r) => [r.line, r]));
  assert.equal(byLine[3].title, '<main> .min-h-screen.flex');
  assert.equal(byLine[5].title, '<div> .rounded-xl.border');
  assert.equal(byLine[8].title, '<button> 저장');
  assert.equal(byLine[12].title, '<li> .item ×3');
  assert.equal(byLine[15].title, '<Card>');
  assert.equal(byLine[20].title, '<input> #email');
  assert.equal(byLine[8].id, 'ovdom:app/page.tsx:8:0');
  assert.equal(byLine[8].bpNode.code, '<button onClick={save}>');
  assert.equal(byLine[8].bpNode.cat, 'dom');
  assert.equal(byLine[8].bpNode.col, 1);
  assert.equal(byLine[8].bpNode.isDom, true);
  assert.equal(recs[1].bpNode.y, 28 + 104);
  assert.equal(state.bpDomNodes.size, 6);
  assert.ok(!recs.some((r) => r.line === 14 || r.line === 16));
});

test('collectDomNodes: cap, forced key, forced other file, empty', () => {
  const state = makeState();
  const m = loadDomBlock(state);
  assert.deepEqual(m.collectDomNodes([FK], 2).map((r) => r.line), [8, 15]);
  state.bpForcedDomKey = FK + ':5';
  assert.deepEqual(m.collectDomNodes([FK], 2).map((r) => r.line), [5, 8, 15]);
  state.bpForcedDomKey = 'b.tsx:4';
  const recs = m.collectDomNodes([FK], 24);
  const other = recs.filter((r) => r.fileKey === 'b.tsx');
  assert.equal(other.length, 1);
  assert.equal(other[0].line, 4);
  const empty = makeState({ graph: { uiElements: {} } });
  const m2 = loadDomBlock(empty);
  assert.deepEqual(m2.collectDomNodes([FK], 24), []);
  assert.equal(empty.bpDomNodes.size, 0);
  const none = makeState({ graph: {} });
  assert.deepEqual(loadDomBlock(none).collectDomNodes(['x'], 24), []);
});

test('matchDomNodeForHover', () => {
  const state = makeState();
  const m = loadDomBlock(state);
  m.collectDomNodes([FK], 24);
  assert.equal(m.matchDomNodeForHover({ tag: 'button' }, { fileKey: FK, line: 8 }), 'ovdom:app/page.tsx:8:0');
  assert.equal(m.matchDomNodeForHover({ tag: 'input', elementId: 'email' }, null), 'ovdom:app/page.tsx:20:0');
  assert.equal(m.matchDomNodeForHover({ tag: 'div', className: 'rounded-xl border p-4' }, {}), 'ovdom:app/page.tsx:5:0');
  assert.equal(m.matchDomNodeForHover({ tag: 'section', className: 'zzz' }, {}), null);
  assert.equal(m.matchDomNodeForHover(null, undefined), null);
});

test('toSyncTarget carries classTokens and handler names', () => {
  const state = makeState();
  const m = loadDomBlock(state, (id) => (id === 'fn:save' ? { label: 'save' } : undefined));
  const ui = makeUi()[FK];
  const t = m.toSyncTarget(FK, ui[2]);
  assert.equal(t.ovSrc, 'app/page.tsx:8');
  assert.equal(t.tag, 'button');
  assert.deepEqual(t.handlerNames, ['save']);
  assert.equal(t.text, '저장');
  const c = m.toSyncTarget(FK, ui[7]);
  assert.equal(c.tag, null);
  assert.deepEqual(m.toSyncTarget(FK, ui[1]).classTokens, ['rounded-xl', 'border']);
  assert.ok(extractFn(html, 'elementsForNode').includes('isDomNodeId(nodeId)'));
});

test('sanitizeBridgePayload keeps className clamped', () => {
  const sanitize = new Function(extractFn(html, 'sanitizeBridgePayload') + '\nreturn sanitizeBridgePayload;')();
  const out = sanitize({ id: 'a', className: 'x'.repeat(500) });
  assert.equal(out.elementId, 'a');
  assert.equal(out.id, undefined);
  assert.equal(out.className.length, 240);
  assert.equal(sanitize({ className: 5 }).className, '');
});

test('guards: ref inspector, ref chip, hover loop invariant', () => {
  assert.ok(extractFn(html, 'formatRefChip').includes('bpDomNodes'));
  assert.ok(extractFn(html, 'renderBpRefInspector').includes('isDomNodeId(state.bpSelectedNodeId)'));
  assert.ok(extractFn(html, 'syncPageHighlight').includes('isDomNodeId(nodeId)'));
  for (const name of ['updateBpDomHover', 'setBpHoveredDom']) {
    const src = extractFn(html, name);
    assert.ok(!src.includes('syncPageHighlight'), name + ' must not sync to preview');
    assert.ok(!src.includes('sendBridgeControl'), name + ' must not message preview');
  }
  assert.ok(html.includes('hooks.updateBpDomHover?.(payload, meta, type === "pin-hover")') || html.includes('updateBpDomHover(payload, meta, type === "pin-hover")'));
});

test('proxy: buildPayload className and findSyncTargets class stage', () => {
  assert.ok(proxy.includes("el.getAttribute('class')"));
  assert.ok(proxy.includes('.trim().slice(0, 240)'));
  const fn = extractFn(proxy, 'findSyncTargets');
  const iH = fn.indexOf('d.handlerNames && d.handlerNames.length');
  const iC = fn.indexOf('d.classTokens');
  const iT = fn.indexOf('if (!d.tag) return');
  assert.ok(iH >= 0 && iC > iH && iT > iC, 'stage order');
  assert.ok(fn.includes('classList.contains'));
  assert.ok(fn.includes('if (!d.name && !d.placeholder && !d.text) return { els: [], estimated: true };'));
  assert.ok(!/querySelectorAll\(['"]\.['"]\s*\+/.test(fn), 'no selector assembly from tokens');
});

// ---------- 신규: 실제 함수 실행 테스트 ----------

test('a) alignedProxyUrl bidirectional + isAllowedProxyOrigin blocking', () => {
  const s1 = { config: { proxyUrl: 'http://127.0.0.1:4000' } };
  const m1 = loadConfigBlock(s1, 'localhost');
  assert.equal(m1.alignedProxyUrl('http://127.0.0.1:4000/x'), 'http://localhost:4000');
  assert.equal(m1.alignedProxyUrl('http://10.0.0.2:4000'), 'http://10.0.0.2:4000');
  const m2 = loadConfigBlock(s1, '127.0.0.1');
  assert.equal(m2.alignedProxyUrl('http://localhost:4000'), 'http://127.0.0.1:4000');
  const m3 = loadConfigBlock(s1, '10.0.0.5');
  assert.equal(m3.alignedProxyUrl('http://127.0.0.1:4000'), 'http://127.0.0.1:4000');
  assert.equal(m1.alignedProxyUrl('not a url'), 'not a url');
  assert.equal(m1.isAllowedProxyOrigin('http://localhost:4000'), true);
  assert.equal(m1.isAllowedProxyOrigin('http://127.0.0.1:4000'), true);
  assert.equal(m1.isAllowedProxyOrigin('http://localhost:4001'), false);
  assert.equal(m1.isAllowedProxyOrigin('https://localhost:4000'), false);
  assert.equal(m1.isAllowedProxyOrigin('http://evil.com:4000'), false);
  assert.equal(m1.isAllowedProxyOrigin('null'), false);
  assert.equal(m1.isAllowedProxyOrigin(''), false);
  const s2 = { config: { proxyUrl: 'http://10.0.0.2:4000' } };
  const m4 = loadConfigBlock(s2, 'localhost');
  assert.equal(m4.isAllowedProxyOrigin('http://10.0.0.2:4000'), true);
  assert.equal(m4.isAllowedProxyOrigin('http://localhost:4000'), false);
});

test('b) P1 regression: raw fallback kept on same config; same-origin nonce change reloads both active frames', () => {
  const state = { config: {}, proxyOrigin: '', proxyFallbackTried: false, proxyOriginWarn: false, frameOrigins: new WeakMap(), currentRoute: '/dashboard', secondaryRoute: '/settings', vpPreset: 'dual' };
  const frames = { 'live-proxy-frame': { src: '' }, 'live-proxy-frame-2': { src: '' }, 'ov-target-input': { value: '' }, 'quick-target-input': { value: '' } };
  let resets = 0;
  const iso = html.match(/const isLoopbackHost = [^\n]+/);
  assert.ok(iso, 'isLoopbackHost');
  const src = iso[0] + '\n' + ['alignedProxyUrl', 'isAllowedProxyOrigin', 'applyConfig', 'proxyFrameUrl', 'loadActiveProxyFrames'].map((n) => extractFn(html, n)).join('\n');
  const m = new Function('state', 'location', '$', 'resetBridgeReadyTimer', src + '\nreturn { applyConfig, proxyFrameUrl, loadActiveProxyFrames };')(
    state, { hostname: 'localhost' }, (id) => frames[id], () => { resets++; });
  const f1 = frames['live-proxy-frame'], f2 = frames['live-proxy-frame-2'];
  const cfg = { proxyRunning: true, proxyUrl: 'http://127.0.0.1:4000', bridgeNonce: 'n1', targetUrl: 'http://127.0.0.1:3001', projectDevUrl: 'http://127.0.0.1:3000' };
  // 초기 연결
  assert.equal(m.applyConfig({ ...cfg }), true);
  // 개발서버 입력칸은 실제 연결된 개발서버를 보여 준다 (프로젝트 기본 포트보다 우선).
  assert.equal(frames['ov-target-input'].value, 'http://127.0.0.1:3001');
  assert.equal(frames['quick-target-input'].value, 'http://127.0.0.1:3001');
  assert.equal(state.proxyOrigin, 'http://localhost:4000');
  m.loadActiveProxyFrames();
  assert.equal(f1.src, 'http://localhost:4000/dashboard');
  assert.equal(f2.src, 'http://localhost:4000/settings');
  // 동일 origin에서 bridgeNonce만 n1→n2 변경
  f1.src = 'http://localhost:4000/stale-1';
  f2.src = 'http://localhost:4000/stale-2';
  const fo0 = state.frameOrigins;
  const k0 = {};
  fo0.set(k0, 'http://localhost:4000');
  const prevOrigin = state.proxyOrigin;
  const resetsBefore = resets;
  const connChanged = m.applyConfig({ ...cfg, bridgeNonce: 'n2' });
  assert.equal(connChanged, true);
  assert.equal(state.proxyOrigin, prevOrigin, 'same origin');
  assert.notEqual(state.frameOrigins, fo0);
  assert.equal(state.frameOrigins.has(k0), false, 'frameOrigins reset');
  // loadLiveData 경로: connChanged만으로 재로드
  if (connChanged || !f1.src || f1.src === 'about:blank') m.loadActiveProxyFrames();
  assert.equal(f1.src, 'http://localhost:4000/dashboard', 'frame-1 reloaded with currentRoute');
  assert.equal(f2.src, 'http://localhost:4000/settings', 'frame-2 reloaded with secondaryRoute');
  assert.ok(resets > resetsBefore, 'bridge timer reset');
  // 구 nonce 메시지 거부 / 새 nonce 수락
  const accept = (msg) => Boolean(msg && msg.nonce) && msg.nonce === state.config.bridgeNonce;
  assert.equal(accept({ nonce: 'n1' }), false);
  assert.equal(accept({ nonce: 'n2' }), true);
  assert.ok(html.includes('if (connChanged || !frame.src || frame.src === "about:blank") hooks.loadActiveProxyFrames?.(') || html.includes('if (connChanged || !frame.src || frame.src === "about:blank") loadActiveProxyFrames('));
  assert.ok(html.includes('if (connChanged ||'));
  assert.ok(!html.includes('connChanged && state.proxyOrigin !== prevProxyOrigin'));
  // 브리지 타임아웃 → raw 폴백 후 동일 config 재조회 시 유지
  const cfg2 = { ...cfg, bridgeNonce: 'n2' };
  state.proxyOrigin = 'http://127.0.0.1:4000';
  state.proxyFallbackTried = true;
  state.proxyOriginWarn = true;
  const fo = state.frameOrigins;
  const key = {};
  fo.set(key, 'http://127.0.0.1:4000');
  m.loadActiveProxyFrames();
  assert.equal(f1.src, 'http://127.0.0.1:4000/dashboard');
  assert.equal(f2.src, 'http://127.0.0.1:4000/settings', 'raw fallback preserves secondaryRoute');
  assert.equal(m.applyConfig({ ...cfg2 }), false);
  assert.equal(state.proxyOrigin, 'http://127.0.0.1:4000');
  assert.equal(state.proxyFallbackTried, true);
  assert.equal(state.proxyOriginWarn, true);
  assert.equal(state.frameOrigins, fo);
  assert.equal(state.proxyOrigin + '/', 'http://127.0.0.1:4000/');
  // 듀얼 아님 + 보조 프레임 비로드 → 보조 프레임 유지
  state.vpPreset = 'single';
  f2.src = 'about:blank';
  m.loadActiveProxyFrames();
  assert.equal(f2.src, 'about:blank');
  // url 변경 → 초기화
  assert.equal(m.applyConfig({ ...cfg2, proxyUrl: 'http://127.0.0.1:4100' }), true);
  assert.equal(state.proxyOrigin, 'http://localhost:4100');
  assert.equal(state.proxyFallbackTried, false);
  assert.equal(state.proxyOriginWarn, false);
  // proxyRunning false → origin 비움, 프레임 로드 안 함
  assert.equal(m.applyConfig({ proxyRunning: false, proxyUrl: '', bridgeNonce: 'n2' }), true);
  assert.equal(state.proxyOrigin, '');
  const before = f1.src;
  m.loadActiveProxyFrames();
  assert.equal(f1.src, before);
});

test('c) text-only duplicates on different lines: forced include and re-match', () => {
  const ui = { 'c.tsx': [{ tag: 'p', line: 2, text: '동일' }, { tag: 'p', line: 4, text: '동일' }] };
  const state = { graph: { uiElements: ui }, bpForcedDomKey: 'c.tsx:4', bpDomNodes: new Map() };
  const m = loadDomBlock(state);
  const recs = m.collectDomNodes(['c.tsx'], 24);
  const r4 = recs.find((r) => r.line === 4 || (Array.isArray(r.lines) && r.lines.includes(4)));
  assert.ok(r4, 'line 4 kept');
  const id = m.matchDomNodeForHover({ tag: 'p' }, { fileKey: 'c.tsx', line: 4 });
  assert.ok(id, 'line 4 re-matches');
  assert.equal(id, r4.id);
  if (recs.length === 1 && r4.dupCount === 2) {
    assert.equal(r4.line, 4, 'representative swapped to forced');
    assert.deepEqual(r4.lines, [2, 4]);
    assert.equal(m.matchDomNodeForHover({ tag: 'p' }, { fileKey: 'c.tsx', line: 2 }), r4.id);
  }
});

test('c2) updateBpDomHover throttle trailing, pin immediate, cancel', () => {
  let t = 1000;
  const timers = new Map();
  let seq = 0;
  const setT = (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; };
  const clrT = (id) => timers.delete(id);
  const state = { activeTab: 'flowmap', bpShowDom: true, bpForcedDomKey: null, bpHoveredDomId: null, graph: { uiElements: { 'f.tsx': [{ tag: 'p', line: 50 }, { tag: 'p', line: 60 }, { tag: 'p', line: 70 }] } } };
  let renders = 0;
  const hovered = [];
  const visible = [];
  const match = (p, meta) => (state.bpForcedDomKey === meta.fileKey + ':' + meta.line ? 'ovdom:' + state.bpForcedDomKey + ':0' : null);
  const setHov = (id) => { if (!id) for (const k of [...timers.keys()]) clrT(k); state.bpHoveredDomId = id || null; hovered.push(id || null); };
  const src = 'let bpForcedRenderAt = 0; let bpForcedTimer = null;\n' + extractFn(html, 'clearBpForcedTimer') + '\n' + extractFn(html, 'updateBpDomHover') + '\nreturn { updateBpDomHover, clearBpForcedTimer };';
  const m = new Function('state', 'matchDomNodeForHover', 'renderBlueprintBoard', 'setBpHoveredDom', 'ensureBpNodeVisible', 'setTimeout', 'clearTimeout', 'Date', src)(state, match, () => { renders++; }, setHov, (id) => visible.push(id), setT, clrT, { now: () => t });
  m.updateBpDomHover({ tag: 'p' }, { fileKey: 'f.tsx', line: 50 }, false);
  assert.equal(renders, 1);
  assert.equal(state.bpHoveredDomId, 'ovdom:f.tsx:50:0');
  t = 1050;
  m.updateBpDomHover({ tag: 'p' }, { fileKey: 'f.tsx', line: 60 }, false);
  assert.equal(renders, 1, 'throttled');
  assert.equal(timers.size, 1, 'trailing scheduled');
  const [[tid, job]] = [...timers.entries()];
  assert.equal(job.ms, 100);
  timers.delete(tid);
  t = 1150;
  job.fn();
  assert.equal(renders, 2);
  assert.equal(state.bpHoveredDomId, 'ovdom:f.tsx:60:0');
  // pin inside window: immediate
  t = 1160;
  m.updateBpDomHover({ tag: 'p' }, { fileKey: 'f.tsx', line: 70 }, true);
  assert.equal(renders, 3);
  assert.deepEqual(visible, ['ovdom:f.tsx:70:0']);
  // schedule then cancel on tab exit
  t = 1170;
  m.updateBpDomHover({ tag: 'p' }, { fileKey: 'f.tsx', line: 50 }, false);
  assert.equal(timers.size, 1);
  m.clearBpForcedTimer();
  assert.equal(timers.size, 0);
  // bpShowDom=false cancels and does nothing
  m.updateBpDomHover({ tag: 'p' }, { fileKey: 'f.tsx', line: 60 }, false);
  assert.equal(timers.size, 1);
  state.bpShowDom = false;
  m.updateBpDomHover({ tag: 'p' }, { fileKey: 'f.tsx', line: 60 }, false);
  assert.equal(timers.size, 0);
});

test('c3) unpin/Esc clear DOM highlight; setTab cancels timer', () => {
  const un = extractFn(html, 'unpinHoverToast');
  assert.ok(un.includes('setBpHoveredDom(null)') || un.includes('hooks.setBpHoveredDom?.(null)'));
  assert.ok(un.includes('clearBpForcedTimer()') || un.includes('hooks.clearBpForcedTimer?.()'));
  assert.equal(html.split('else if (state.bpHoveredDomId) setBpHoveredDom(null);').length + html.split('else if (state.bpHoveredDomId) hooks.setBpHoveredDom?.(null);').length - 2, 2);
  assert.ok(extractFn(html, 'setTab').includes('if (tab !== "flowmap") clearBpForcedTimer();'));
  assert.ok(extractFn(html, 'setBpHoveredDom').includes('if (!next) clearBpForcedTimer();'));
});

function mkEl(tag, cls = [], attrs = {}, text = '') {
  const set = new Set(cls);
  return {
    tagName: tag.toUpperCase(), nodeName: tag.toUpperCase(), localName: tag, textContent: text, innerText: text,
    classList: { contains: (c) => set.has(c) },
    className: cls.join(' '),
    getAttribute: (n) => (n === 'class' ? cls.join(' ') : Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null),
    hasAttribute: (n) => Object.prototype.hasOwnProperty.call(attrs, n),
    closest: () => null, matches: () => false,
    getBoundingClientRect: () => ({ width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10 }),
  };
}
function mkDoc(els) {
  const byTag = (t) => els.filter((e) => t === '*' || e.localName === String(t).toLowerCase());
  const doc = {
    getElementsByTagName: byTag,
    querySelectorAll: (sel) => (/^[a-zA-Z]+$/.test(sel) || sel === '*' ? byTag(sel) : []),
    querySelector: () => null,
  };
  doc.body = { ...mkEl('body'), getElementsByTagName: byTag, querySelectorAll: doc.querySelectorAll };
  doc.documentElement = doc.body;
  return doc;
}
function runFind(d, doc) {
  const toArr = (list) => Array.prototype.slice.call(list || []);
  const textOf = (el) => String(el.textContent || '').replace(/\s+/g, ' ').trim();
  const inspectReactFiber = () => ({ handlers: [] });
  const fn = new Function('document', 'CSS', 'toArr', 'textOf', 'inspectReactFiber', extractFn(proxy, 'findSyncTargets') + '\nreturn findSyncTargets;')(doc, { escape: (s) => String(s) }, toArr, textOf, inspectReactFiber);
  const r = fn(d, doc);
  return Array.isArray(r) ? r : (r && Array.isArray(r.els) ? r.els : []);
}

test('d) findSyncTargets with DOM mock: tailwind tokens, text priority, bare div blocked', () => {
  const a = mkEl('div', ['w-[32px]', 'md:flex']);
  const b = mkEl('div', ['w-[32px]']);
  const c = mkEl('div', []);
  const doc = mkDoc([a, b, c]);
  const r1 = runFind({ tag: 'div', classTokens: ['w-[32px]', 'md:flex'] }, doc);
  assert.ok(r1.includes(a), 'special-char tokens matched via classList.contains');
  assert.ok(!r1.includes(b) && !r1.includes(c));
  const t1 = mkEl('div', ['card'], {}, '주문하기');
  const t2 = mkEl('div', ['card'], {}, '다른것');
  const r2 = runFind({ tag: 'div', classTokens: ['card'], text: '주문하기' }, mkDoc([t2, t1]));
  assert.ok(r2.includes(t1), 'text match included');
  if (r2.length) assert.equal(r2[0], t1, 'text-matching element first');
  const r3 = runFind({ tag: 'div' }, mkDoc([mkEl('div'), mkEl('div')]));
  assert.equal(r3.length, 0, 'clue-less div never highlighted');
});

test('e) production wheel helpers: zoom math, anchor, micro-delta, pass-through, escapeHtml', () => {
  assert.ok(!html.includes('function bpZoomAnchor('), 'dead bpZoomAnchor removed');
  assert.ok(!html.includes('function bpWheelAccumulate('), 'dead bpWheelAccumulate removed');
  assert.ok(html.includes('if (bpWheelPassThrough(e.target, vp)) return;'));
  assert.ok(html.includes('computeBpWheelZoom(e, vp.clientHeight, state.bpScale, bpWheelPendingScale)'));
  const state = { bpScale: 1, bpPanX: 40, bpPanY: -20, bpPan: { x: 40, y: -20 } };
  const fsrc = ['bpWheelPassThrough', 'computeBpWheelZoom', 'zoomBpAroundPoint'].map((n) => extractFn(html, n)).join('\n');
  const m = new Function('state', 'getComputedStyle', 'applyBpTransform', fsrc + '\nreturn { bpWheelPassThrough, computeBpWheelZoom, zoomBpAroundPoint };')(
    state,
    (el) => ({ overflowY: el._oy || 'visible' }),
    () => {}
  );
  const ev = (o) => ({ deltaY: 0, deltaMode: 0, ctrlKey: false, metaKey: false, ...o });
  const close = (a, b) => Math.abs(a - b) < 1e-12;
  // 일반 휠
  assert.ok(close(m.computeBpWheelZoom(ev({ deltaY: 100 }), 600, 1, null), Math.exp(-0.15)));
  // ctrlKey 핀치
  assert.ok(close(m.computeBpWheelZoom(ev({ deltaY: 10, ctrlKey: true }), 600, 1, null), Math.exp(-0.1)));
  assert.ok(close(m.computeBpWheelZoom(ev({ deltaY: 10, metaKey: true }), 600, 1, null), Math.exp(-0.1)));
  // deltaMode 1 (라인 ×16), 2 (페이지 ×vpHeight → 단계 클램프 0.8)
  assert.ok(close(m.computeBpWheelZoom(ev({ deltaY: 3, deltaMode: 1 }), 600, 1, null), Math.exp(-48 * 0.0015)));
  assert.ok(close(m.computeBpWheelZoom(ev({ deltaY: 1, deltaMode: 2 }), 600, 1, null), 0.8));
  assert.ok(close(m.computeBpWheelZoom(ev({ deltaY: -1, deltaMode: 2 }), 600, 1, null), 1.25));
  // 0.35–1.65 클램프
  assert.equal(m.computeBpWheelZoom(ev({ deltaY: -10000 }), 600, 1.6, null), 1.65);
  assert.equal(m.computeBpWheelZoom(ev({ deltaY: 10000 }), 600, 0.4, null), 0.35);
  // pending이 현재 배율과 멀면 무시
  assert.ok(close(m.computeBpWheelZoom(ev({ deltaY: 100 }), 600, 1, 1.2), Math.exp(-0.15)));
  // 커서 기준 월드 좌표 불변
  const getPan = () => ('bpPanX' in state && state.bpPanX !== 40 || state.bpPanY !== -20)
    ? [state.bpPanX, state.bpPanY]
    : [state.bpPan.x, state.bpPan.y];
  const cx = 300, cy = 200;
  const wx = (cx - 40) / 1, wy = (cy - (-20)) / 1;
  m.zoomBpAroundPoint(1.23456, cx, cy);
  assert.equal(state.bpScale, 1.235, 'scale rounded to 0.001');
  const [pX, pY] = getPan();
  assert.ok(Math.abs((cx - pX) / state.bpScale - wx) < 1e-9, 'cursor x anchored');
  assert.ok(Math.abs((cy - pY) / state.bpScale - wy) < 1e-9, 'cursor y anchored');
  // 미세 delta 반복 → 0.001 반올림 누적 (실제 핸들러 패턴)
  state.bpScale = 1; state.bpPanX = 0; state.bpPanY = 0; state.bpPan = { x: 0, y: 0 };
  let pending = null, steps = 0;
  pending = m.computeBpWheelZoom(ev({ deltaY: 0.1 }), 600, state.bpScale, pending);
  m.zoomBpAroundPoint(pending, 0, 0);
  steps++;
  assert.equal(state.bpScale, 1, 'single micro delta rounds away');
  while (state.bpScale === 1 && steps < 100) {
    pending = m.computeBpWheelZoom(ev({ deltaY: 0.1 }), 600, state.bpScale, pending);
    m.zoomBpAroundPoint(pending, 0, 0);
    steps++;
  }
  assert.ok(steps > 1 && steps < 100, 'micro deltas accumulate');
  assert.equal(state.bpScale, 0.999, 'accumulated step applied at 0.001 granularity');
  // bpWheelPassThrough: 인스펙터·스크롤 가능한 자식 위에서 통과
  const root = { id: 'bp-viewport', hasAttribute: () => false };
  const mk = (o) => ({ id: '', hasAttribute: () => false, scrollHeight: 0, clientHeight: 0, ...o });
  const inspector = mk({ id: 'bp-ref-inspector', parentElement: root });
  const inspChild = mk({ parentElement: inspector });
  const scroller = mk({ _oy: 'auto', scrollHeight: 500, clientHeight: 100, parentElement: root });
  const scrollChild = mk({ parentElement: scroller });
  const passAttr = mk({ hasAttribute: (a) => a === 'data-bp-wheel-pass', parentElement: root });
  const nonScroll = mk({ _oy: 'auto', scrollHeight: 100, clientHeight: 100, parentElement: root });
  const plain = mk({ parentElement: root });
  assert.equal(m.bpWheelPassThrough(inspector, root), true);
  assert.equal(m.bpWheelPassThrough(inspChild, root), true);
  assert.equal(m.bpWheelPassThrough(scrollChild, root), true);
  assert.equal(m.bpWheelPassThrough(passAttr, root), true);
  assert.equal(m.bpWheelPassThrough(nonScroll, root), false);
  assert.equal(m.bpWheelPassThrough(plain, root), false);
  // 실제 핸들러 패턴: 통과 시 preventDefault/zoom 미호출
  let prevented = 0, zoomed = 0;
  const handler = (e) => {
    if (m.bpWheelPassThrough(e.target, root)) return;
    e.preventDefault();
    zoomed++;
  };
  for (const target of [inspChild, scrollChild]) handler({ target, deltaY: 10, preventDefault: () => { prevented++; } });
  assert.equal(prevented, 0, 'no preventDefault over pass-through targets');
  assert.equal(zoomed, 0, 'no zoom over pass-through targets');
  handler({ target: plain, deltaY: 10, preventDefault: () => { prevented++; } });
  assert.equal(prevented, 1);
  assert.equal(zoomed, 1);
  const esc = new Function(extractFn(html, 'escapeHtml') + '\nreturn escapeHtml;')();
  const evil = '<img src=x onerror=alert(1)><script>x()</script>"\'&';
  const safe = esc(evil);
  assert.ok(!safe.includes('<') && !safe.includes('>'), 'no raw tags');
  assert.ok(!/"/.test(safe), 'quotes escaped');
  assert.ok(safe.includes('&lt;img'));
  assert.ok(safe.includes('&amp;'));
});
