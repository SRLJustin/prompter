'use strict';
// What is left with each provider (GET /api/usage): plan windows per provider, API balances, and
// what a provider without either used over the last week.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { BALANCES, balanceFor } = require('../src/server/providers/compat');
const { createProviders } = require('../src/server/providers');
const { createStats } = require('../src/server/stats');
const { createRouter } = require('../src/server/routes');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), `prompter-limits-${p}-`));

test('balances: each service\'s answer read, and the service found by host for an endpoint the user added', () => {
  assert.deepStrictEqual(BALANCES.moonshot.read({ data: { available_balance: 49.58, voucher_balance: 1, cash_balance: 48.58 } }, 'https://api.moonshot.ai/v1/users/me/balance'), [{ label: 'Balance', amount: 49.58, currency: 'USD' }]);
  assert.strictEqual(BALANCES.moonshot.read({ data: { available_balance: 3 } }, 'https://api.moonshot.cn/v1/users/me/balance')[0].currency, 'CNY');
  assert.deepStrictEqual(BALANCES.novita.read({ availableBalance: '123400' }), [{ label: 'Balance', amount: 12.34, currency: 'USD' }]);
  assert.deepStrictEqual(BALANCES.siliconflow.read({ data: { totalBalance: '88.5' } }, 'https://api.siliconflow.cn/v1/user/info'), [{ label: 'Balance', amount: 88.5, currency: 'CNY' }]);
  assert.deepStrictEqual(BALANCES.openrouter.read({ data: { limit_remaining: null } }, 'x/key'), [{ label: 'Key limit', amount: null, currency: 'USD' }]); // no limit: dropped by usage()
  assert.deepStrictEqual(BALANCES.novita.urls('https://api.novita.ai/v3/openai'), ['https://api.novita.ai/openapi/v1/billing/balance/detail']);
  assert.deepStrictEqual(BALANCES.moonshot.urls('https://api.moonshot.ai/v1'), ['https://api.moonshot.ai/v1/users/me/balance']);
  assert.strictEqual(balanceFor({ custom: true }, 'https://api.moonshot.ai/v1'), BALANCES.moonshot);
  assert.strictEqual(balanceFor({ custom: true }, 'https://api.siliconflow.com/v1'), BALANCES.siliconflow);
  assert.strictEqual(balanceFor({ custom: true }, 'https://evil.moonshot.ai.example.com/v1'), null);
  assert.strictEqual(balanceFor({ balance: 'deepseek' }, 'http://127.0.0.1:1/v1'), BALANCES.deepseek); // a preset pointed elsewhere keeps its reader
  assert.strictEqual(balanceFor({ id: 'openai' }, 'https://api.openai.com/v1'), null);
});

test('balances: OpenRouter falls back to the key\'s own limit when /credits wants a management key', async () => {
  let credits = 403;
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/v1/credits') { res.writeHead(credits, { 'content-type': 'application/json' }); return res.end(credits === 200 ? JSON.stringify({ data: { total_credits: 20, total_usage: 7.5 } }) : '{"error":{"message":"Only management keys can perform this operation"}}'); }
    if (req.url === '/api/v1/key') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: { limit: 10, limit_remaining: 4.2, usage: 5.8 } })); }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const reg = createProviders({ dataDir: tmp('or'), store: { state: { modelStatus: {}, prefs: {}, pins: [] }, save() {}, setListFlag() {} } });
    reg.config.set('openrouter', { enabled: true, baseUrl: `http://127.0.0.1:${srv.address().port}/api/v1` });
    reg.config.setKey('openrouter', 'sk-or-test');
    const p = reg.get('openrouter');
    assert.deepStrictEqual((await p.usage(true)).limits, [{ label: 'Key limit', amount: 4.2, currency: 'USD' }]);
    credits = 200;
    assert.deepStrictEqual((await p.usage(true)).limits, [{ label: 'Credits', amount: 12.5, currency: 'USD' }]);
  } finally { srv.close(); }
});

test('stats: what a provider used over its last days', () => {
  const dataDir = tmp('stats'), day = 86400e3, at = Date.parse('2026-12-08T12:00:00');
  const st = createStats({ dataDir, now: () => at });
  const m = (usd, replies, inp) => ({ 'm-1': { usd, replies, inp, out: 10, cr: 0, cw: 0 } });
  st.record('openai', 's1', m(1.5, 3, 100), { at });
  st.record('openai', 's2', m(2, 1, 50), { at: at - 6 * day });
  st.record('openai', 's3', m(9, 9, 900), { at: at - 7 * day }); // a day too old
  st.record('groq', 's4', m(0, 2, 40), { at });
  assert.deepStrictEqual(st.recent('openai', 7), { usd: 3.5, tokens: 170, replies: 4 });
  assert.deepStrictEqual(st.recent('groq', 7), { usd: 0, tokens: 50, replies: 2 });
  assert.deepStrictEqual(st.recent('mistral', 7), { usd: 0, tokens: 0, replies: 0 });
});

test('GET /api/usage: every provider by itself: plan windows, credits, balances, last week\'s use', async () => {
  const dataDir = tmp('route');
  const st = createStats({ dataDir });
  st.record('openai', 's1', { 'gpt-5': { usd: 2.25, replies: 4, inp: 1000, out: 200, cr: 0, cw: 0 } }, { at: Date.now() });
  st.record('gemini', 's2', { 'gemini-2.5-pro': { usd: 0, replies: 2, inp: 3000, out: 100, cr: 0, cw: 0 } }, { at: Date.now() });
  st.record('codex', 's3', { 'gpt-5.5': { usd: 1, replies: 1, inp: 10, out: 1, cr: 0, cw: 0 } }, { at: Date.now() });
  st.flush();
  const weekly = p => ({ key: 'w', group: 'weekly', label: 'Weekly', short: 'weekly', percent: p, resetsAt: Date.now() + 86400e3 });
  const prov = (id, extra) => ({ id, displayName: id, capabilities: {}, isValidSessionId: () => true, findSession: () => null, listSessions: () => [], ...extra });
  const list = [
    // Codex: its credits from usage(), its windows from its last reply (newer).
    prov('codex', { capabilities: { rateLimits: true }, usage: async () => ({ limits: [weekly(30), { label: 'Credits', amount: 7.5, currency: 'credits' }], at: Date.now() - 60000 }) }),
    prov('claude', { capabilities: { rateLimits: true } }),
    prov('openai', { usage: async () => null }),
    prov('deepseek', { usage: async () => ({ limits: [{ label: 'Balance', amount: 12.5, currency: 'USD' }], at: Date.now() }) }),
    prov('gemini', {}),
  ];
  const store = { state: { pins: [], archived: [], prefs: {}, rateLimit: { windows: [weekly(55)], at: Date.now() }, rateLimits: { codex: { windows: [weekly(41)], source: 'codex', at: Date.now() } } }, setListFlag() {}, expirePins() {}, save() {} };
  const route = createRouter({ providers: { default: () => list[0], list }, store, runs: {}, terms: {}, activeBySession: new Map(), dataDir, platformHooks: {}, webRoot: path.join(__dirname, '..', 'src', 'web'), app: { name: 'Prompter', version: 'test' } });
  const res = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
  await route({ method: 'GET', headers: {}, on() { return this; } }, res, new URL('http://localhost/api/usage?refresh'));
  const by = Object.fromEntries(JSON.parse(res.body).providers.map(p => [p.id, p.limits]));
  // Codex: its own windows (not Claude's 55%), its credits kept.
  assert.deepStrictEqual(by.codex.map(w => [w.label, w.percent ?? w.amount]), [['Weekly', 41], ['Credits', 7.5]]);
  assert.deepStrictEqual(by.claude.map(w => w.percent), [55]);
  assert.deepStrictEqual(by.deepseek, [{ label: 'Balance', amount: 12.5, currency: 'USD' }]); // nothing used this week: no line for it
  assert.deepStrictEqual(by.openai, [{ label: 'Last 7 days', spent: true, amount: 2.25, currency: 'USD', tokens: 1200, replies: 4 }]);
  assert.deepStrictEqual(by.gemini, [{ label: 'Last 7 days', spent: true, amount: 0, currency: 'USD', tokens: 3100, replies: 2 }]);
  // GET /api/limits answers for the provider asked about.
  const r2 = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
  await route({ method: 'GET', headers: {}, on() { return this; } }, r2, new URL('http://localhost/api/limits?provider=codex'));
  assert.strictEqual(JSON.parse(r2.body).rateLimit.windows[0].percent, 41);
});
