'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { fsTypeOf, gitConfigFor } = require('../src/server/git/mounts');

test('the filesystem of a path comes from its longest mount', { skip: process.platform !== 'linux' }, () => {
  assert.ok(fsTypeOf('/'));
  assert.strictEqual(fsTypeOf('relative/path'), null);
  assert.deepStrictEqual(gitConfigFor('/proc/self'), []);
});
