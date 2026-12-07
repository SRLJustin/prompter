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
  assert.deepStrictEqual(by.openai, [{ label: 'Last 7 days', spent: true, period: '7d', amount: 2.25, currency: 'USD', tokens: 1200, replies: 4 }]);
  assert.deepStrictEqual(by.gemini, [{ label: 'Last 7 days', spent: true, period: '7d', amount: 0, currency: 'USD', tokens: 3100, replies: 2 }]);
  // GET /api/limits answers for the provider asked about.
  const r2 = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
  await route({ method: 'GET', headers: {}, on() { return this; } }, r2, new URL('http://localhost/api/limits?provider=codex'));
  assert.strictEqual(JSON.parse(r2.body).rateLimit.windows[0].percent, 41);
});

// A stand-in for the services' admin APIs: answers by path, notes what was asked with which key.
async function adminApi(routes) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'), auth = req.headers.authorization || '', xkey = req.headers['x-api-key'] || '';
    seen.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), auth, xkey });
    const r = routes(u, { auth, xkey });
    res.writeHead(r ? r[0] : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r ? r[1] : { error: 'not found' }));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { srv, seen, base: `http://127.0.0.1:${srv.address().port}` };
}

test('admin keys: OpenAI spend this month and its monthly limit, xAI prepaid balance, Mistral spending limits', async () => {
  const { ADMIN } = require('../src/server/providers/compat');
  // OpenAI: two pages of daily costs, and a $50 limit.
  const oa = await adminApi(u => {
    if (u.pathname === '/v1/organization/costs') return [200, u.searchParams.get('page') ? { data: [{ results: [{ amount: { value: 2.5, currency: 'usd' } }] }], has_more: false, next_page: null } : { data: [{ results: [{ amount: { value: 10, currency: 'usd' } }, { amount: { value: 0.25, currency: 'usd' } }] }], has_more: true, next_page: 'p2' }];
    if (u.pathname === '/v1/organization/spend_limit') return [200, { object: 'organization.spend_limit', threshold_amount: 5000, currency: 'USD', interval: 'month' }];
  });
  try {
    const got = await ADMIN.openai.read('sk-admin-x', 'sk-x', oa.base + '/v1');
    assert.strictEqual(got[0].label, 'Monthly limit');
    assert.strictEqual(Math.round(got[0].percent * 100) / 100, 25.5); // $12.75 of $50
    assert.ok(got[0].resetsAt > Date.now());
    assert.deepStrictEqual(got[1], { label: 'This month', spent: true, period: 'month', amount: 12.75, currency: 'USD', account: true });
    const costs = oa.seen.filter(x => x.path === '/v1/organization/costs');
    assert.strictEqual(costs.length, 2);
    assert.ok(costs.every(x => x.auth === 'Bearer sk-admin-x'));
    const start = new Date(Number(costs[0].query.start_time) * 1000);
    assert.strictEqual(start.getUTCDate(), 1); assert.strictEqual(start.getUTCHours(), 0);
    assert.strictEqual(costs[1].query.page, 'p2');
  } finally { oa.srv.close(); }
  // xAI: the team from the ordinary key, the balance from the management key (negative: credit left).
  const xa = await adminApi((u, h) => {
    if (u.pathname === '/v1/api-key' && h.auth === 'Bearer xai-normal') return [200, { team_id: 'team-123', api_key_blocked: false }];
    if (u.pathname === '/auth/management-keys/validation') return [200, { scope: 'SCOPE_TEAM', scopeId: 'team-456' }];
    if (u.pathname === '/v1/billing/teams/team-123/prepaid/balance' || u.pathname === '/v1/billing/teams/team-456/prepaid/balance') return [200, { changes: [], total: { val: u.pathname.includes('123') ? '-1250' : '-99' } }];
  });
  try {
    assert.deepStrictEqual(await ADMIN.xai.read('mgmt', 'xai-normal', xa.base + '/v1', xa.base), [{ label: 'Prepaid', amount: 12.5, currency: 'USD' }]);
    // No ordinary key: the team the management key is for.
    assert.deepStrictEqual(await ADMIN.xai.read('mgmt', null, xa.base + '/v1', xa.base), [{ label: 'Prepaid', amount: 0.99, currency: 'USD' }]);
    assert.ok(xa.seen.filter(x => x.path.includes('/billing/')).every(x => x.auth === 'Bearer mgmt'));
  } finally { xa.srv.close(); }
  // Mistral: x-api-key first; a limit without an amount (an exemption) is left out.
  const mi = await adminApi((u, h) => {
    if (u.pathname !== '/v1/admin/spending-limits') return null;
    if (h.xkey !== 'adm') return [401, { message: 'no' }];
    return [200, { limits: [{ id: 'l1', amount: 200, used: 50, currency: 'EUR', period: 'month', scope: 'org', resets_at: '2027-01-01T00:00:00Z' }, { id: 'l2', amount: null, used: 3, currency: 'EUR', period: 'month', scope: 'user' }, { id: 'l3', amount: 20, used: 19, currency: 'EUR', period: 'day', scope: 'api_key' }], page: 1, page_size: 50, total: 3 }];
  });
  try {
    const got = await ADMIN.mistral.read('adm', null, mi.base + '/v1');
    assert.deepStrictEqual(got.map(w => [w.label, w.percent, w.currency]), [['Monthly limit', 25, 'EUR'], ['Daily limit (api key)', 95, 'EUR']]);
    assert.strictEqual(got[0].resetsAt, Date.parse('2027-01-01T00:00:00Z'));
  } finally { mi.srv.close(); }
});

test('admin keys: kept apart from the API key, never sent back, offered only where a service has use for one', async () => {
  const dataDir = tmp('adminkey');
  const or = await adminApi((u, h) => (u.pathname === '/api/v1/credits' && h.auth === 'Bearer or-mgmt' ? [200, { data: { total_credits: 50, total_usage: 12 } }] : u.pathname === '/api/v1/key' ? [200, { data: { limit_remaining: 3 } }] : [403, { error: 'management keys only' }]));
  try {
    const store = { state: { modelStatus: {}, prefs: {}, pins: [], archived: [] }, save() {}, setListFlag() {}, expirePins() {} };
    const reg = createProviders({ dataDir, store });
    reg.config.set('openrouter', { enabled: true, baseUrl: or.base + '/api/v1' });
    reg.config.setKey('openrouter', 'or-normal');
    const p = reg.get('openrouter');
    assert.deepStrictEqual((await p.usage(true)).limits, [{ label: 'Key limit', amount: 3, currency: 'USD' }]);
    // Saved through Settings > Providers.
    const route = createRouter({ providers: reg, store, runs: {}, terms: {}, activeBySession: new Map(), dataDir, platformHooks: {}, webRoot: path.join(__dirname, '..', 'src', 'web'), app: { name: 'Prompter', version: 'test' } });
    async function call(method, url, body) {
      const req = { method, headers: {}, on(ev, fn) { if (ev === 'data' && body) fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
      const res = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
      await route(req, res, new URL(url, 'http://localhost'));
      return { status: res.status, json: res.body ? JSON.parse(res.body) : null };
    }
    const r = await call('POST', '/api/providers/openrouter', { adminKey: 'or-mgmt' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json.provider.adminKey, { stored: true, storage: 'file' });
    assert.ok(!JSON.stringify(r.json).includes('or-mgmt'));
    assert.strictEqual(reg.config.getKey('openrouter'), 'or-normal'); // the API key is untouched
    assert.strictEqual(reg.config.getKey('openrouter', 'admin'), 'or-mgmt');
    // The account's credits now, from the management key.
    assert.deepStrictEqual((await p.usage(true)).limits, [{ label: 'Credits', amount: 38, currency: 'USD' }]);
    assert.ok(or.seen.some(x => x.path === '/api/v1/credits' && x.auth === 'Bearer or-mgmt'));
    // Removed: back to the key's own limit.
    assert.strictEqual((await call('POST', '/api/providers/openrouter', { adminKey: null })).json.provider.adminKey.stored, false);
    assert.deepStrictEqual((await p.usage(true)).limits, [{ label: 'Key limit', amount: 3, currency: 'USD' }]);
    // Only where a service has use for one: not for Google, DeepSeek or a CLI provider.
    assert.match((await call('POST', '/api/providers/google', { adminKey: 'x' })).json.error, /takes no admin key/);
    assert.match((await call('POST', '/api/providers/deepseek', { adminKey: 'x' })).json.error, /takes no admin key/);
    assert.match((await call('POST', '/api/providers/claude', { adminKey: 'x' })).json.error, /takes no admin key/);
    const fields = id => reg.get(id).settingsFields.filter(f => f.type === 'adminSecret').map(f => f.label);
    assert.deepStrictEqual(['openai', 'xai', 'mistral', 'openrouter', 'google', 'deepseek'].map(fields), [['Admin key'], ['Management key'], ['Admin key'], ['Management key'], [], []]);
    // An endpoint the user removes takes its keys with it.
    const c = reg.config.addCustom({ name: 'Mine', baseUrl: 'https://example.com/v1' });
    reg.config.setKey(c.id, 'k'); assert.throws(() => reg.config.setKey(c.id, 'k', 'other'), /bad key slot/);
  } finally { or.srv.close(); }
});
