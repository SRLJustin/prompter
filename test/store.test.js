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
