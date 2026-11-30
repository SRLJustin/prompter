'use strict';
// Regression tests for the security audit fixes.
const test = require('node:test');
const assert = require('node:assert');
const { setPath } = require('../src/server/providers/claude/settings');
const { settingArgs, envAllowed, MODEL_RE, NAME_RE } = require('../src/server/providers/claude/args');
const { escapeCmdArg, unsafeForCmd } = require('../src/server/providers/claude/bin');

test('settings key paths cannot reach Object.prototype', () => {
  const obj = {};
  for (const k of ['__proto__.polluted', 'constructor.prototype.polluted', 'a.__proto__.polluted', 'prototype', 'a..b']) {
    assert.throws(() => setPath(obj, k, 'yes'), /bad key/);
  }
  assert.strictEqual(({}).polluted, undefined);
  setPath(obj, 'permissions.defaultMode', 'plan');
  assert.deepStrictEqual(obj, { permissions: { defaultMode: 'plan' } });
  setPath(obj, 'permissions.defaultMode', '');
  assert.deepStrictEqual(obj, { permissions: {} });
});

test('loader and runtime injection variables are refused for CLI runs', async () => {
  for (const k of ['NODE_OPTIONS', 'node_options', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BUN_OPTIONS', 'PROMPTER_TOKEN', 'CLAUDE_CONFIG_DIR']) {
    assert.strictEqual(envAllowed(k), false, k);
    await assert.rejects(settingArgs({ env: { [k]: 'x' } }), /can't be set/);
  }
  for (const k of ['ANTHROPIC_BASE_URL', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS']) assert.strictEqual(envAllowed(k), true, k);
  const ok = await settingArgs({ env: { HTTPS_PROXY: 'http://proxy:8080' } });
  assert.deepStrictEqual(ok.env, { HTTPS_PROXY: 'http://proxy:8080' });
});

test('model and name values cannot look like flags', async () => {
  for (const bad of ['--dangerously-skip-permissions', '-x', '__proto__']) assert.strictEqual(MODEL_RE.test(bad), false, bad);
  for (const good of ['opus', 'claude-opus-4-1', 'sonnet[1m]']) assert.strictEqual(MODEL_RE.test(good), true, good);
  assert.strictEqual(NAME_RE.test('--teleport'), false);
  await assert.rejects(settingArgs({ model: '--cloud' }), /bad model/);
  await assert.rejects(settingArgs({ agent: '-x' }), /bad agent/);
  await assert.rejects(settingArgs({ fallbackModel: 'opus,--cloud' }), /bad fallback/);
});

test('cmd.exe fallback double-escapes for .cmd targets and refuses % and line breaks', () => {
  // One caret level is consumed by cmd /c, the second by the batch file's %* re-parse.
  assert.strictEqual(escapeCmdArg('x&y', true), '^^^"x^^^&y^^^"');
  assert.strictEqual(escapeCmdArg('a b', true), '^^^"a^^^ b^^^"');
  assert.strictEqual(unsafeForCmd('100%'), true);
  assert.strictEqual(unsafeForCmd('%PATH%'), true);
  assert.strictEqual(unsafeForCmd('two\nlines'), true);
  assert.strictEqual(unsafeForCmd('plain & simple "quotes"'), false);
});
