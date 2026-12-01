'use strict';
// Colour themes: every theme block in themes.css is complete, theme.js agrees with it, and no
// other UI file carries its own colours (docs/THEMES.md).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { THEMES, MODES, themeVariants, resolveVariant } = require('../src/web/theme');

const WEB = path.join(__dirname, '..', 'src', 'web');
const css = fs.readFileSync(path.join(WEB, 'themes.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// The tokens each theme block must define (docs/THEMES.md lists them with their roles).
const REQUIRED = [
  'color-scheme', '--bg', '--bg2', '--bg-grad', '--side', '--surface', '--inset', '--raised', '--overlay',
  '--text', '--text2', '--muted', '--placeholder', '--border', '--border2',
  '--accent', '--accent2', '--onAccent', '--accentText', '--gold', '--gold2', '--goldText',
  '--code', '--codeText', '--codeBar', '--ok', '--warn', '--err', '--info', '--onErr', '--addFg', '--delFg',
  '--shadow-sm', '--shadow', '--shadow-lg', '--toastBg', '--toastFg', '--logoBg',
  ...['keyword', 'string', 'number', 'title', 'comment', 'type', 'attr', 'variable', 'meta', 'regexp', 'symbol'].map(s => '--syn-' + s),
  ...['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'].flatMap(c => ['--term-' + c, '--term-bright-' + c]),
  ...['system-prompt', 'system-tools', 'system-tools-deferred', 'custom-agents', 'memory-files', 'skills', 'messages', 'mcp-tools', 'autocompact-buffer'].map(c => '--cat-' + c),
];

function blocks() {
  const out = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const decls = {};
    for (const d of m[2].split(';')) { const i = d.indexOf(':'); if (i > 0) decls[d.slice(0, i).trim()] = d.slice(i + 1).trim(); }
    out.push({ selector: m[1].trim(), decls });
  }
  return out;
}
function blockFor(id, variant) {
  const single = themeVariants(id).length === 1;
  return blocks().find(b => b.selector.split(',').map(s => s.trim()).some(s =>
    single ? s === `[data-theme="${id}"]` : s === `[data-theme="${id}"][data-mode="${variant}"]`));
}

test('every theme variant has a complete token block', () => {
  for (const id of Object.keys(THEMES)) {
    for (const v of themeVariants(id)) {
      const b = blockFor(id, v);
      assert.ok(b, `themes.css has no block for ${id} (${v})`);
      const missing = REQUIRED.filter(t => !(t in b.decls));
      assert.deepStrictEqual(missing, [], `${id} (${v}) is missing tokens`);
      assert.strictEqual(b.decls['color-scheme'], v, `${id} (${v}) color-scheme`);
    }
  }
});

test('theme.js window colours match each block\'s --bg2', () => {
  for (const [id, t] of Object.entries(THEMES)) {
    for (const [v, { bg }] of Object.entries(t.variants)) assert.strictEqual(blockFor(id, v).decls['--bg2'].toLowerCase(), bg.toLowerCase(), `${id} (${v})`);
  }
});

test('modes resolve to a variant the theme has', () => {
  for (const id of Object.keys(THEMES)) {
    for (const mode of MODES) for (const sys of [true, false]) assert.ok(themeVariants(id).includes(resolveVariant(id, mode, sys)));
  }
  assert.strictEqual(resolveVariant('claude', 'light', true), 'light');
  assert.strictEqual(resolveVariant('claude', 'system', false), 'light');
  assert.strictEqual(resolveVariant('roelite', 'light', false), 'dark');
  assert.strictEqual(resolveVariant('paper', 'dark', true), 'light');
});

test('RoeLite uses no Claude orange', () => {
  const b = blockFor('roelite', 'dark');
  const vals = Object.values(b.decls).join(' ').toLowerCase();
  for (const c of ['#d97757', '#e8774a', '#c96442', '#e08a6c', '#b4552f']) assert.ok(!vals.includes(c), `RoeLite contains ${c}`);
});

test('only themes.css (and the app icon/manifest) contain colour literals', () => {
  const LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\((?!\$\{)/gi;
  // Named colours as a CSS value (not --gold or an ANSI name in a JS string).
  const NAMED = /(?:color|background|fill|stroke|border[\w-]*|outline|shadow)\s*:[^;"']*?(?<![-\w])(?:white|black|red|green|blue|orange|gold|grey|gray|yellow|purple|pink|brown|navy|silver)(?![-\w])/gi;
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else if (/\.(css|js|html)$/.test(e.name)) files.push(p);
    }
  })(WEB);
  files.push(...['main.js', 'browserPane.js', 'preload.js'].map(f => path.join(__dirname, '..', 'electron', f)));
  const bad = [];
  for (const f of files) {
    if (f.endsWith('themes.css')) continue;
    let s = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (f.endsWith('theme.js')) s = s.replace(/bg: '#[0-9a-f]{6}'/gi, ''); // the window colours, checked above
    for (const line of s.split('\n')) {
      // HTML entities (&#8230;) and URL fragments are not colours.
      const l = line.replace(/&#\d+;/g, '').replace(/href="#[^"]*"/g, '');
      const m = l.match(LITERAL) || l.match(NAMED);
      if (m) bad.push(`${path.relative(path.join(__dirname, '..'), f)}: ${m.join(', ')}`);
    }
  }
  assert.deepStrictEqual(bad, []);
});
