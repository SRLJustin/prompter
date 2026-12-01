'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { createRouter } = require('../src/server/routes');

// A provider with only the required members, as a new contributor's first draft would be.
function minimalProvider() {
  const found = [];
  return {
    found,
    id: 'mini', displayName: 'Mini CLI', capabilities: {},
    isValidSessionId: id => /^[a-z0-9-]{8,64}$/.test(String(id || '')),
    findSession: id => { found.push(id); return id === 'abcdefgh-1' ? { id } : null; },
    sessionMeta: () => ({ cwd: os.tmpdir() }),
    listSessions: () => [],
    transcript: () => ({ messages: [] }),
  };
}

function setup() {
  const provider = minimalProvider();
  const route = createRouter({
    providers: { default: () => provider, list: [provider] },
    store: { state: { pins: [], archived: [], prefs: {} }, setListFlag() {}, expirePins() {}, save() {} },
    runs: {}, terms: {}, activeBySession: new Map(), dataDir: os.tmpdir(), platformHooks: {},
    webRoot: path.join(__dirname, '..', 'src', 'web'), app: { name: 'Prompter', version: 'test' },
  });
  async function call(method, url, body) {
    const req = { method, headers: {}, on(ev, fn) { if (ev === 'data' && body) fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    const res = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
    await route(req, res, new URL(url, 'http://localhost'));
    return { status: res.status, json: res.body ? JSON.parse(res.body) : null };
  }
  return { provider, call };
}

test('optional provider members that are missing answer 501, not 500', async () => {
  const { call } = setup();
  for (const [method, url, body] of [
    ['GET', '/api/catalog'], ['GET', '/api/flags'], ['GET', '/api/models'], ['GET', '/api/settings'],
    ['GET', '/api/auth'], ['GET', '/api/prompts'], ['POST', '/api/models/mark', { id: 'x' }],
    ['POST', '/api/models/probe', { id: 'x' }], ['POST', '/api/settings', { text: '{}' }],
    ['GET', '/api/session/abcdefgh-1/cost'], ['GET', '/api/session/abcdefgh-1/prompt'],
    ['GET', '/api/session/abcdefgh-1/usage'], ['POST', '/api/session/abcdefgh-1/rename', { title: 't' }],
    ['POST', '/api/session/abcdefgh-1/trash'], ['POST', '/api/term', { kind: 'agent' }], ['GET', '/api/plan'],
  ]) {
    const r = await call(method, url, body);
    assert.strictEqual(r.status, 501, `${method} ${url} -> ${r.status}`);
    assert.match(r.json.error, /Mini CLI/);
  }
});

test('session ids from the URL are validated before the provider looks them up', async () => {
  const { provider, call } = setup();
  assert.strictEqual((await call('GET', '/api/session/..%2F..%2Fetc')).status, 400);
  assert.strictEqual((await call('GET', '/api/session/--help')).status, 400);
  assert.deepStrictEqual(provider.found, []);
  assert.strictEqual((await call('GET', '/api/session/abcdefgh-2')).status, 404);
  assert.strictEqual((await call('GET', '/api/session/abcdefgh-1')).status, 200);
  assert.strictEqual((await call('POST', '/api/send', { text: 'hi', sessionId: '--help' })).status, 400);
});

test('prefs validate theme, cache warning and token threshold', async () => {
  const { call } = setup();
  assert.strictEqual((await call('POST', '/api/prefs', { theme: 'neon' })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { theme: 'constructor' })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { mode: 'dim' })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { cacheWarn: 'loud' })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { confirmAboveTokens: -5 })).status, 400);
  const r = await call('POST', '/api/prefs', { theme: 'claude', mode: 'light', cacheWarn: 'pct', confirmAboveTokens: 0 });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.json.theme, r.json.mode, r.json.cacheWarn, r.json.confirmAboveTokens], ['claude', 'light', 'pct', 0]);
});

test('prefs validate and merge the cost chip mode and sidebar order', async () => {
  const { call } = setup();
  assert.strictEqual((await call('POST', '/api/prefs', { costShow: 'loud' })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { groupOrder: 'abc' })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { groupOrder: [1, 2] })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { sessionOrder: ['a'] })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { sessionOrder: { '/p': [3] } })).status, 400);
  let r = await call('POST', '/api/prefs', { costShow: 'pct', groupOrder: ['__pinned', '/p', '/p'], sessionOrder: { '/p': ['a', 'b'], '__pinned': ['c'] } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.costShow, 'pct');
  assert.deepStrictEqual(r.json.groupOrder, ['__pinned', '/p']);
  // Only the groups sent are replaced; null clears one.
  r = await call('POST', '/api/prefs', { sessionOrder: { '/p': ['b', 'a'], '__pinned': null } });
  assert.deepStrictEqual(r.json.sessionOrder, { '/p': ['b', 'a'] });
});

test('prefs validate and clear sidebar widths and the right sidebar state', async () => {
  const { call } = setup();
  assert.strictEqual((await call('POST', '/api/prefs', { sideWidth: 20 })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { rightWidth: 'wide' })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { rightSidebar: 'maybe' })).status, 400);
  let r = await call('POST', '/api/prefs', { sideWidth: 333.4, rightWidth: 500, rightOpen: 1, rightSidebar: 'hide' });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.json.sideWidth, r.json.rightWidth, r.json.rightOpen, r.json.rightSidebar], [333, 500, true, 'hide']);
  r = await call('POST', '/api/prefs', { sideWidth: null });
  assert.ok(!('sideWidth' in r.json));
  assert.strictEqual(r.json.rightWidth, 500);
});
