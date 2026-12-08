import test from 'node:test';
import assert from 'node:assert/strict';

import { mapPointToDevice, scaleBounds } from '../public/js/panel-mobile.mjs';
import { MOBILE_ERROR_CODES } from '../lib/mobile-devices.mjs';
import { MESSAGES, SUPPORTED_LOCALES } from '../public/js/i18n.mjs';

test('Phase M2: mapPointToDevice & scaleBounds compute accurate screen pixel and overlay coordinates', () => {
  const rect = { left: 100, top: 50, width: 270, height: 600 };
  const screen = { w: 1080, h: 2400 };

  // Center of image maps to center of 1080x2400 screen
  assert.deepEqual(mapPointToDevice(rect, 235, 350, screen), { x: 540, y: 1200 });
  // Outside image returns null
  assert.equal(mapPointToDevice(rect, 50, 350, screen), null);
  assert.equal(mapPointToDevice(rect, 235, 700, screen), null);

  // Android bounds [200, 400, 600, 800] at 0.25 scale -> left:50, top:100, width:100, height:100
  assert.deepEqual(scaleBounds([200, 400, 600, 800], rect, screen), {
    left: 50,
    top: 100,
    width: 100,
    height: 100,
  });
});

test('Phase M2: every server MOBILE_ERROR_CODES entry has translations in all 4 locales (ko, en, ja, zh)', () => {
  for (const code of MOBILE_ERROR_CODES) {
    const key = `mobile.err.${code}`;
    for (const loc of SUPPORTED_LOCALES) {
      assert.ok(MESSAGES[loc][key], `missing ${loc}.${key}`);
    }
  }
});
