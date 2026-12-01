'use strict';
// Sidebar sizing helpers (src/web/resize.js): width clamping, arrow-key steps and saved state.
const test = require('node:test');
const assert = require('node:assert');
const R = require('../src/web/resize');

test('clampWidth keeps widths in range and falls back on junk', () => {
  assert.strictEqual(R.clampWidth(150, 200, 600, 292), 200);
  assert.strictEqual(R.clampWidth(900, 200, 600, 292), 600);
  assert.strictEqual(R.clampWidth(321.6, 200, 600, 292), 322);
  assert.strictEqual(R.clampWidth('abc', 200, 600, 292), 292);
  assert.strictEqual(R.clampWidth(null, 200, 600, 292), 292);
  // a window too small for the range: min wins
  assert.strictEqual(R.clampWidth(400, 200, 120, 292), 200);
});

test('clampSide: left at most half the window, both sidebars leave room for the chat', () => {
  assert.strictEqual(R.clampSide('left', 2000, 1600, 0), 800);
  assert.strictEqual(R.clampSide('left', 100, 1600, 0), 200);
  assert.strictEqual(R.clampSide('left', undefined, 1600, 0), 292);
  assert.strictEqual(R.clampSide('right', 1200, 1600, 0), 1120);
  // left 800 open: right gets at most 1600 - 800 - MAIN_MIN
  assert.strictEqual(R.clampSide('right', 1200, 1600, 800), 1600 - 800 - R.MAIN_MIN);
});

test('keyWidth moves the divider with the arrow keys', () => {
  assert.strictEqual(R.keyWidth('left', 300, 'ArrowRight', false), 316);
  assert.strictEqual(R.keyWidth('left', 300, 'ArrowLeft', true), 236);
  assert.strictEqual(R.keyWidth('right', 400, 'ArrowLeft', false), 416);
  assert.strictEqual(R.keyWidth('right', 400, 'ArrowRight', false), 384);
  assert.strictEqual(R.keyWidth('left', 300, 'Enter', false), null);
});

test('saved state: default setting wins over the last state; default widths clear the pref', () => {
  assert.strictEqual(R.initialRightOpen({ rightOpen: true }), true);
  assert.strictEqual(R.initialRightOpen({ rightOpen: true, rightSidebar: 'hide' }), false);
  assert.strictEqual(R.initialRightOpen({ rightOpen: false, rightSidebar: 'show' }), true);
  assert.strictEqual(R.initialRightOpen(null), false);
  assert.deepStrictEqual(R.widthPatch('left', 350.2), { sideWidth: 350 });
  assert.deepStrictEqual(R.widthPatch('left', R.LEFT.def), { sideWidth: null });
  assert.deepStrictEqual(R.widthPatch('right', 500), { rightWidth: 500 });
});
