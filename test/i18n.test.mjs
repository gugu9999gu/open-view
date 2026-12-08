import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SUPPORTED_LOCALES,
  LOCALE_LABELS,
  MESSAGES,
  normalizeLocale,
  getLocale,
  setActiveLocaleValue,
  t,
  applyDomTranslations,
} from '../public/js/i18n.mjs';
import { buildExecPath, setExecPathContext } from '../public/js/exec-path.mjs';
import { renderWaterfallHtml, renderQueryDiagnosticsHtml } from '../public/js/waterfall.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function extractPlaceholders(str) {
  return [...String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
}

test('i18n dictionary: all 4 locales (ko, en, ja, zh) have identical keys, non-empty strings, and matching placeholders', () => {
  assert.deepEqual(SUPPORTED_LOCALES, ['ko', 'en', 'ja', 'zh']);
  for (const loc of SUPPORTED_LOCALES) {
    assert.ok(LOCALE_LABELS[loc], `missing label for ${loc}`);
    assert.ok(MESSAGES[loc], `missing dictionary for ${loc}`);
  }

  const baseKeys = Object.keys(MESSAGES.ko).sort();
  assert.ok(baseKeys.length >= 250, `expected rich dictionary, got ${baseKeys.length}`);

  for (const loc of SUPPORTED_LOCALES) {
    const keys = Object.keys(MESSAGES[loc]).sort();
    const missing = baseKeys.filter((k) => !(k in MESSAGES[loc]));
    const extra = keys.filter((k) => !(k in MESSAGES.ko));
    assert.deepEqual(missing, [], `missing keys in ${loc}: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `extra keys in ${loc}: ${extra.join(', ')}`);

    for (const k of baseKeys) {
      const val = MESSAGES[loc][k];
      assert.equal(typeof val, 'string', `${loc}.${k} must be string`);
      assert.ok(val.trim().length > 0, `${loc}.${k} must be non-empty`);
      assert.deepEqual(
        extractPlaceholders(val),
        extractPlaceholders(MESSAGES.ko[k]),
        `placeholder mismatch for ${loc}.${k}`
      );
    }
  }
});

test('normalizeLocale handles BCP-47 variants and defaults unknown values to ko', () => {
  assert.equal(normalizeLocale('ko'), 'ko');
  assert.equal(normalizeLocale('ko-KR'), 'ko');
  assert.equal(normalizeLocale('en'), 'en');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('ja'), 'ja');
  assert.equal(normalizeLocale('ja_JP'), 'ja');
  assert.equal(normalizeLocale('zh'), 'zh');
  assert.equal(normalizeLocale('zh-CN'), 'zh');
  assert.equal(normalizeLocale('zh-Hans'), 'zh');
  assert.equal(normalizeLocale('fr-FR'), 'ko');
  assert.equal(normalizeLocale(''), 'ko');
  assert.equal(normalizeLocale(null), 'ko');
});

test('t() interpolates placeholders across all 4 locales and falls back cleanly', () => {
  const prev = getLocale();
  try {
    setActiveLocaleValue('ko');
    assert.equal(t('tab.source'), '코드 원문');
    assert.equal(t('static.countItems', { count: 7 }), '7개');

    setActiveLocaleValue('en');
    assert.equal(t('tab.source'), 'Source');
    assert.equal(t('static.countItems', { count: 7 }), '7');

    setActiveLocaleValue('ja');
    assert.equal(t('tab.source'), 'ソースコード');
    assert.equal(t('static.countItems', { count: 7 }), '7件');

    setActiveLocaleValue('zh');
    assert.equal(t('tab.source'), '源码原文');
    assert.equal(t('static.countItems', { count: 7 }), '7 项');

    assert.equal(t('tab.source', null, 'en'), 'Source');
    assert.equal(t('nonexistent.key.test'), 'nonexistent.key.test');
    assert.ok(!t('static.countItems', {}).includes('undefined'));
  } finally {
    setActiveLocaleValue(prev);
  }
});

test('applyDomTranslations updates textContent, placeholder, title, aria-label, lang, and document title', () => {
  const prev = getLocale();
  try {
    const mkEl = (attr, key) => ({
      attrs: { [attr]: key },
      textContent: '',
      placeholder: '',
      title: '',
      getAttribute(name) { return this.attrs[name] ?? null; },
      setAttribute(name, val) { this.attrs[name] = val; },
    });
    const textEl = mkEl('data-i18n', 'btn.reset');
    const phEl = mkEl('data-i18n-placeholder', 'logs.searchPlaceholder');
    const titleEl = mkEl('data-i18n-title', 'vp.rotateTitle');
    const ariaEl = mkEl('data-i18n-aria', 'header.langAria');
    const mockDoc = {
      documentElement: { lang: 'ko' },
      title: '',
      querySelectorAll(sel) {
        if (sel === '[data-i18n]') return [textEl];
        if (sel === '[data-i18n-placeholder]') return [phEl];
        if (sel === '[data-i18n-title]') return [titleEl];
        if (sel === '[data-i18n-aria]') return [ariaEl];
        return [];
      },
    };

    setActiveLocaleValue('ja');
    applyDomTranslations(mockDoc);
    assert.equal(mockDoc.documentElement.lang, 'ja');
    assert.equal(mockDoc.title, MESSAGES.ja['page.title']);
    assert.equal(textEl.textContent, MESSAGES.ja['btn.reset']);
    assert.equal(phEl.placeholder, MESSAGES.ja['logs.searchPlaceholder']);
    assert.equal(titleEl.title, MESSAGES.ja['vp.rotateTitle']);
    assert.equal(ariaEl.attrs['aria-label'], MESSAGES.ja['header.langAria']);
  } finally {
    setActiveLocaleValue(prev);
  }
});

test('all data-i18n* attributes in public/index.html and static t(...) calls in public/js/*.mjs exist in MESSAGES', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

  // Verify header switcher and settings popover buttons exist for all 4 locales
  assert.match(html, /id="ov-locale-select"/);
  for (const loc of SUPPORTED_LOCALES) {
    assert.match(html, new RegExp(`<option value="${loc}">`), `missing select option for ${loc}`);
    assert.match(html, new RegExp(`data-ui-locale="${loc}"`), `missing settings button for ${loc}`);
  }

  const htmlKeyMatches = [...html.matchAll(/data-i18n(?:-(?:placeholder|title|aria))?="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(htmlKeyMatches.length > 80, `expected >80 data-i18n attributes, found ${htmlKeyMatches.length}`);
  const missingHtmlKeys = htmlKeyMatches.filter((k) => !(k in MESSAGES.ko));
  assert.deepEqual(missingHtmlKeys, [], `unknown data-i18n keys in public/index.html: ${missingHtmlKeys.join(', ')}`);

  const jsDir = path.join(ROOT, 'public', 'js');
  const jsFiles = fs.readdirSync(jsDir).filter((f) => f.endsWith('.mjs') && f !== 'i18n.mjs');
  const missingJsKeys = [];
  for (const file of jsFiles) {
    const src = fs.readFileSync(path.join(jsDir, file), 'utf8');
    for (const m of src.matchAll(/\bt\(\s*(['"])([a-zA-Z0-9_.-]+)\1/g)) {
      const key = m[2];
      if (!(key in MESSAGES.ko)) missingJsKeys.push(`${file}:${key}`);
    }
  }
  assert.deepEqual(missingJsKeys, [], `unknown t() keys in public/js/*.mjs: ${missingJsKeys.join(', ')}`);
});

test('runtime renderers (exec-path & waterfall) localize dynamically per active locale', () => {
  const prev = getLocale();
  try {
    const meta = { tag: 'button', handler: 'onClick → submit', fileKey: 'src/App.tsx', line: 10, handlers: [{ event: 'onClick', targetName: 'submit', line: 10 }] };
    const nodes = [
      { id: 'fn:1', kind: 'function', path: 'src/App.tsx', label: 'submit', line: 10 },
      { id: 'st:1', kind: 'state', path: 'src/App.tsx', label: 'items', line: 5 },
    ];
    const graph = {
      nodes,
      edges: [{ source: 'fn:1', target: 'st:1', kind: 'updates-state' }],
    };
    const allNodeById = new Map(nodes.map((n) => [n.id, n]));

    const wf = {
      method: 'GET',
      route: '/api/items',
      totalMs: 420,
      lanes: [{ kind: 'db', label: 'SELECT items', startMs: 10, durationMs: 390 }],
      diagnostics: [{ kind: 'slow-query', table: 'items', summary: '390ms', durationMs: 390 }],
    };

    for (const [loc, expectedState, expectedSlow] of [
      ['ko', '상태 items', '느린 쿼리'],
      ['en', 'State items', 'Slow Query'],
      ['ja', '状態 items', 'スロークエリ'],
      ['zh', '状态 items', '慢查询'],
    ]) {
      setActiveLocaleValue(loc);
      setExecPathContext({ graph, allNodeById, activeSourceFile: 'src/App.tsx', currentRoute: '/', traces: {}, locale: loc }, () => null);
      const pathSteps = buildExecPath(meta);
      assert.ok(pathSteps.some((s) => s.label === expectedState), `${loc} exec-path missing ${expectedState}; got ${JSON.stringify(pathSteps.map((s) => s.label))}`);
      assert.ok(renderWaterfallHtml(wf).includes(expectedSlow), `${loc} waterfall missing ${expectedSlow}`);
      assert.ok(renderQueryDiagnosticsHtml(wf.diagnostics).includes(expectedSlow), `${loc} diagnostics missing ${expectedSlow}`);
    }
  } finally {
    setExecPathContext(null, null);
    setActiveLocaleValue(prev);
  }
});
