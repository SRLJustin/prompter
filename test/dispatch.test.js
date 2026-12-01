'use strict';
// The in-process dispatcher that replaced the HTTP server: transport validation, JSON and text
// answers, and the former Server-Sent Events streams. Also the app:// asset resolver.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const { createDispatcher, validate } = require('../src/server/dispatch');
const { createRouter } = require('../src/server/routes');
const { resolveAsset, CSP } = require('../src/server/assets');

function realRouter() {
  const provider = {
    id: 'mini', displayName: 'Mini CLI', capabilities: {},
    isValidSessionId: id => /^[a-z0-9-]{8,64}$/.test(String(id || '')),
    findSession: id => (id === 'abcdefgh-1' ? { id } : null),
    sessionMeta: () => ({ cwd: os.tmpdir() }), listSessions: () => [], transcript: () => ({ messages: [] }),
    exportSession: (_h, format) => ({ ext: format, type: 'text/markdown', text: '# hello' }),
  };
  return createRouter({
    providers: { default: () => provider, list: [provider] },
    store: { state: { pins: [], archived: [], prefs: {} }, setListFlag() {}, expirePins() {}, save() {} },
    runs: {}, terms: { get: () => null }, activeBySession: new Map(), dataDir: os.tmpdir(), platformHooks: {},
    app: { name: 'Prompter', version: 'test' },
  });
}

test('transport validation: method, path and body', async () => {
  const { request } = createDispatcher(realRouter());
  const status = async (...a) => (await request(...a)).status;
  assert.strictEqual(await status('DELETE', '/api/prefs'), 405);
  assert.strictEqual(await status('get', '/api/prefs'), 405, 'methods are exact');
  for (const p of ['/', '/index.html', 'api/prefs', '/apix', '//evil.example/api/x', '/api/../etc/passwd', '/api/prefs\n', '/api/a\\b', '/api/x#frag', 'x'.repeat(9000), 42, null]) {
    assert.strictEqual(await status('GET', p), 400, JSON.stringify(p));
  }
  assert.strictEqual(await status('GET', '/api/prefs', { a: 1 }), 400, 'GET takes no body');
  assert.strictEqual(await status('POST', '/api/prefs', [1, 2]), 400);
  assert.strictEqual(await status('POST', '/api/prefs', 'text'), 400);
  const cyclic = {}; cyclic.self = cyclic;
  assert.strictEqual(await status('POST', '/api/prefs', cyclic), 400);
  assert.strictEqual(await status('POST', '/api/prefs', { big: 'x'.repeat(5e6 + 1) }), 413);
  assert.throws(() => validate('GET', '/api/../x'), /\/api\//);
  assert.strictEqual(validate('GET', '/api/catalog?refresh').url.search, '?refresh');
});

test('routes answer through the dispatcher with their own validation and status codes', async () => {
  const { request } = createDispatcher(realRouter());
  let r = await request('GET', '/api/prefs');
  assert.strictEqual(r.status, 200);
  assert.match(r.type, /^application\/json/);
  r = await request('POST', '/api/prefs', { theme: 'neon' });
  assert.strictEqual(r.status, 400);
  assert.match(JSON.parse(r.body).error, /theme must be one of/);
  r = await request('POST', '/api/prefs', { mode: 'light' });
  assert.strictEqual(JSON.parse(r.body).mode, 'light');
  assert.strictEqual((await request('GET', '/api/session/--help')).status, 400);
  assert.strictEqual((await request('GET', '/api/session/abcdefgh-2')).status, 404);
  assert.strictEqual((await request('GET', '/api/nope')).status, 404);
  assert.strictEqual((await request('POST', '/api/send', {})).status, 400);
  r = await request('GET', '/api/session/abcdefgh-1/export?format=md');
  assert.strictEqual(r.status, 200);
  assert.match(r.type, /^text\/markdown/);
  assert.strictEqual(r.body, '# hello');
});

test('a throwing route becomes a 500 with its message', async () => {
  const { request } = createDispatcher(async () => { throw new Error('kaput'); });
  const r = await request('GET', '/api/x');
  assert.strictEqual(r.status, 500);
  assert.strictEqual(JSON.parse(r.body).error, 'kaput');
});

test('streams: SSE frames become messages, close() detaches, failures end the stream', async () => {
  const clients = new Set();
  const route = async (req, res, url) => {
    if (url.pathname === '/api/live') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': comment\n\n');
      res.write('data: {"n":1}\n\ndata: {"n"');
      res.write(':2}\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (url.pathname === '/api/done') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: last\n\n'); res.end(); return; }
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'no such run' }));
  };
  const { stream, request } = createDispatcher(route);
  const got = [];
  let ended = 'no';
  const close = stream('/api/live', d => got.push(JSON.parse(d)), e => { ended = e; });
  await new Promise(r => setTimeout(r, 20));
  assert.deepStrictEqual(got, [{ n: 1 }, { n: 2 }]);
  assert.strictEqual(clients.size, 1);
  for (const res of clients) res.write('data: {"n":3}\n\n');
  assert.deepStrictEqual(got.at(-1), { n: 3 });
  close();
  assert.strictEqual(clients.size, 0, 'the route sees the client go away');
  assert.strictEqual(ended, 'no', 'closing by the caller is not reported back');

  const done = await new Promise(resolve => { const d = []; stream('/api/done', x => d.push(x), e => resolve({ d, e })); });
  assert.deepStrictEqual(done, { d: ['last'], e: null });

  const missing = await new Promise(resolve => stream('/api/run/zzz', () => {}, e => resolve(e)));
  assert.deepStrictEqual(missing, { status: 404, error: 'no such run' });
  const bad = await new Promise(resolve => stream('/etc/passwd', () => {}, e => resolve(e)));
  assert.strictEqual(bad.status, 400);

  // A stream path asked for as a plain request is refused, and the route's client is dropped.
  const r = await request('GET', '/api/live');
  assert.strictEqual(r.status, 400);
  assert.strictEqual(clients.size, 0);
});

test('app:// assets: only UI files and vendored libraries, with the CSP on the page', () => {
  const page = resolveAsset('/');
  assert.ok(page && /index\.html$/.test(page.file));
  assert.strictEqual(page.headers['Content-Security-Policy'], CSP);
  assert.match(CSP, /connect-src 'none'/);
  assert.match(CSP, /script-src 'self'(;|$)/);
  assert.ok(resolveAsset('/app.js'));
  assert.ok(resolveAsset('/transport.js'));
  assert.ok(resolveAsset('/contextmenu/menu.js'));
  assert.ok(resolveAsset('/vendor/marked/marked.min.js'));
  assert.ok(!resolveAsset('/app.js').headers['Content-Security-Policy']);
  for (const p of ['/../package.json', '/%2e%2e/package.json', '/contextmenu/../../server/index.js', '/.hidden.js', '/app.js%00.css', '/vendor/node-pty/package.json', '/vendor/marked/../../package.json', '/nope.js', '/README.md', 'app.js']) {
    assert.strictEqual(resolveAsset(p), null, p);
  }
});
