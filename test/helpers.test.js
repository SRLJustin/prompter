'use strict';
// Pure UI helpers (src/web/helpers.js): sidebar order merging and the conversation-cost chip.
const test = require('node:test');
const assert = require('node:assert');
const H = require('../src/web/helpers');

test('mergeOrder: saved order wins, new items go first by natural order, tail items last', () => {
  assert.deepStrictEqual(H.mergeOrder(null, ['a', 'b', 'c']), ['a', 'b', 'c']);
  assert.deepStrictEqual(H.mergeOrder(['c', 'a', 'b'], ['a', 'b', 'c']), ['c', 'a', 'b']);
  // 'n' is new (natural order = recency), 'gone' no longer exists
  assert.deepStrictEqual(H.mergeOrder(['c', 'gone', 'a', 'b'], ['n', 'a', 'b', 'c']), ['n', 'c', 'a', 'b']);
  assert.deepStrictEqual(H.mergeOrder(['b', 'a'], ['__pinned', 'a', 'b', '__archived'], ['__archived']), ['__pinned', 'b', 'a', '__archived']);
  // a saved place for a tail item is kept
  assert.deepStrictEqual(H.mergeOrder(['__archived', 'a'], ['a', '__archived'], ['__archived']), ['__archived', 'a']);
  assert.deepStrictEqual(H.mergeOrder(['a', 'a'], ['a']), ['a']);
});

test('moveTo and nextSaved', () => {
  assert.deepStrictEqual(H.moveTo(['a', 'b', 'c'], 'a', 2), ['b', 'c', 'a']);
  assert.deepStrictEqual(H.moveTo(['a', 'b', 'c'], 'c', 0), ['c', 'a', 'b']);
  assert.deepStrictEqual(H.moveTo(['a', 'b'], 'x', 1), ['a', 'x', 'b']);
  assert.deepStrictEqual(H.moveTo(['a', 'b'], 'x', 99), ['a', 'b', 'x']);
  assert.deepStrictEqual(H.nextSaved(['b', 'a'], ['a', 'hidden', 'b']), ['b', 'a', 'hidden']);
  assert.strictEqual(H.nextSaved(['a', 'b', 'c'], [], 2).length, 2);
});

const limits = [
  { label: 'Weekly (all models)', short: 'weekly', usdPerPercent: 10 },
  { label: 'Weekly Fable', short: 'weekly Fable', scopeMatch: 'fable', usdPerPercent: 2 },
  { label: 'Session', short: 'session', usdPerPercent: 0 }, // uncalibrated: ignored
];

test('planShare picks the window the usage moves most, counting only the models it applies to', () => {
  const opus = H.planShare(limits, { 'claude-opus-4-5': 5 });
  assert.strictEqual(opus.label, 'weekly');
  assert.strictEqual(opus.pct, 0.5);
  const mix = H.planShare(limits, { 'claude-opus-4-5': 5, 'claude-fable-5': 1 });
  assert.strictEqual(mix.label, 'weekly'); // all models: 6/10 = 0.6% beats Fable only: 1/2 = 0.5%
  assert.ok(Math.abs(mix.pct - 0.6) < 1e-9);
  assert.strictEqual(H.planShare(limits, { 'claude-fable-5': 1 }).label, 'weekly Fable');
  assert.strictEqual(H.planShare(limits, {}), null);
  assert.strictEqual(H.planShare([{ label: 'x', usdPerPercent: 0 }], { m: 1 }), null);
  assert.ok(H.countsAgainst(limits[1], 'claude-fable-5[1m]'));
  assert.ok(!H.countsAgainst(limits[1], 'claude-opus-4-5'));
});

test('fmtPct3 and usd2', () => {
  assert.strictEqual(H.fmtPct3(0.0342), '0.034%');
  assert.strictEqual(H.fmtPct3(0.0004), '<0.001%');
  assert.strictEqual(H.fmtPct3(0), '<0.001%');
  assert.strictEqual(H.fmtPct3(12.3454), '12.345%');
  assert.strictEqual(H.usd2(1.234), '$1.23');
  assert.strictEqual(H.usd2(123.456), '$123.46');
});

test('costChip: % first with $ in brackets by default, falls back to $ while calibrating or on API billing', () => {
  const share = { pct: 0.0342, label: 'weekly' };
  assert.strictEqual(H.costChip({ usd: 1.5, share }).text, '0.034% ($1.50)');
  assert.strictEqual(H.costChip({ mode: 'pct', usd: 1.5, share }).text, '0.034%');
  assert.strictEqual(H.costChip({ mode: 'usd', usd: 1.5, share }).text, '$1.50');
  assert.strictEqual(H.costChip({ mode: 'off', usd: 1.5, share }), null);
  assert.strictEqual(H.costChip({ usd: 0, share }), null);
  const cal = H.costChip({ usd: 1.5, share: null, billing: 'subscription' });
  assert.strictEqual(cal.text, '$1.50');
  assert.match(cal.title, /calibrating/);
  assert.doesNotMatch(H.costChip({ usd: 1.5, share: null, billing: 'api' }).title, /calibrating/);
});
