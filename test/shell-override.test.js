'use strict';
// PROMPTER_SHELL picks the terminal shell (CI's Windows smoke test runs cmd.exe through it).
const test = require('node:test');
const assert = require('node:assert');
const { defaultShell } = require('../src/server/shell');

test('PROMPTER_SHELL overrides the terminal shell when it is an existing absolute path', { skip: process.platform === 'win32' && 'POSIX paths' }, () => {
  const was = process.env.PROMPTER_SHELL;
  try {
    process.env.PROMPTER_SHELL = '/bin/sh';
    assert.deepStrictEqual(defaultShell(), { file: '/bin/sh', args: [], name: 'sh' });
    process.env.PROMPTER_SHELL = 'relative/shell';
    assert.notStrictEqual(defaultShell().file, 'relative/shell');
    process.env.PROMPTER_SHELL = '/no/such/shell';
    assert.notStrictEqual(defaultShell().file, '/no/such/shell');
  } finally { if (was == null) delete process.env.PROMPTER_SHELL; else process.env.PROMPTER_SHELL = was; }
});
