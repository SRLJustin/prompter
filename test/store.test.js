'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../src/server/store');

test('state persists in the data dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-test-'));
  const s = createStore(dir);
  s.setListFlag('pins', 'abc', true);
  const again = createStore(dir);
  assert.deepStrictEqual(again.state.pins, ['abc']);
  assert.strictEqual(again.state.prefs.autoTrust, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a pre-themes theme pref (the mode) moves to prefs.mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-test-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ prefs: { theme: 'light' } }));
  const s = createStore(dir);
  assert.deepStrictEqual([s.state.prefs.theme, s.state.prefs.mode], ['roelite', 'light']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('old raw rate-limit payloads are dropped; prefs gain defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-test-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ rateLimit: { utilization: 0.31 }, prefs: { autoTrust: false } }));
  const s = createStore(dir);
  assert.strictEqual(s.state.rateLimit, null);
  assert.strictEqual(s.state.prefs.autoTrust, false);
  assert.strictEqual(s.state.prefs.cacheWarn, 'both');
  assert.strictEqual(s.state.prefs.confirmAboveTokens, 50000);
  assert.strictEqual(s.state.prefs.theme, 'roelite');
  assert.strictEqual(s.state.prefs.mode, 'system');
  fs.rmSync(dir, { recursive: true, force: true });
});
