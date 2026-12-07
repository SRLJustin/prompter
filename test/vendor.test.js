'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { resolveVendor } = require('../src/server/vendor');
const { defaultShell, shellEnv, shellCwd } = require('../src/server/shell');
const os = require('os');

test('vendor serves allowlisted library files', () => {
  for (const p of ['/vendor/marked/marked.min.js', '/vendor/@xterm/xterm/lib/xterm.js', '/vendor/@xterm/addon-fit/lib/addon-fit.js',
    '/vendor/dompurify/dist/purify.min.js', '/vendor/@highlightjs/cdn-assets/highlight.min.js', '/vendor/@fontsource/inter/400.css',
    '/vendor/monaco-editor/min/vs/loader.js', '/vendor/monaco-editor/min/vs/editor/editor.main.js', '/vendor/monaco-editor/min/vs/editor/editor.main.css']) {
    const v = resolveVendor(p);
    assert.ok(v, p);
  }
});

test('vendor refuses traversal, other packages and other file types', () => {
  for (const p of ['/vendor/marked/../node-pty/package.json', '/vendor/marked/%2e%2e/%2e%2e/package.json', '/vendor/node-pty/lib/index.js',
    '/vendor/marked/package.json', '/vendor/marked', '/vendor/monaco-editor/esm/vs/editor/editor.main.js', '/vendor/monaco-editor/dev/vs/loader.js', '/vendor/monaco-editor/min/../esm/vs/nls.js', '/vendor/@xterm/xterm/../../electron/index.js', '/vendor/marked/..%5c..%5cpackage.json', '/vendor/' + ['%E0', '%A4', '%A'].join('')]) {
    assert.strictEqual(resolveVendor(p), null, p);
  }
});

test('shell terminals get a real shell and a clean environment', () => {
  const sh = defaultShell();
  assert.ok(sh.file && Array.isArray(sh.args) && sh.name);
  process.env.PROMPTER_TOKEN_TEST = 'secret';
  try {
    const env = shellEnv(e => { const o = { ...e }; delete o.HOME_TEST_DROP; return o; });
    assert.strictEqual(env.PROMPTER_TOKEN_TEST, undefined);
    assert.strictEqual(env.TERM, 'xterm-256color');
  } finally { delete process.env.PROMPTER_TOKEN_TEST; }
  assert.strictEqual(shellCwd('/definitely/not/here'), os.homedir());
});
