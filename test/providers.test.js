'use strict';
// Several providers at once: the registry, Settings > Providers routes, and which provider a
// request goes to.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRouter } = require('../src/server/routes');
const { createStore } = require('../src/server/store');
const { createProviders } = require('../src/server/providers');
const { createProviderConfig, checkBaseUrl } = require('../src/server/providers/config');
const { createAgentTools } = require('../src/server/mcp/agentTools');

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-prov-'));
  const store = createStore(dataDir);
  const providers = createProviders({ dataDir, store });
  const route = createRouter({ providers, store, runs: {}, terms: {}, activeBySession: new Map(), dataDir, platformHooks: {}, app: { name: 'Prompter', version: 'test' } });
  async function call(method, url, body) {
    const req = { method, headers: {}, on(ev, fn) { if (ev === 'data' && body) fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    const res = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
    await route(req, res, new URL(url, 'http://localhost'));
    return { status: res.status, json: res.body ? JSON.parse(res.body) : null };
  }
  return { dataDir, store, providers, route, call };
}

test('base URLs are checked', () => {
  assert.strictEqual(checkBaseUrl('https://api.example.com/v1/'), 'https://api.example.com/v1');
  for (const bad of ['', 'ftp://x', 'api.example.com', 'https://user:pw@x.com/v1', 'javascript:alert(1)']) assert.throws(() => checkBaseUrl(bad));
});

test('API keys are stored apart from the settings, with the keychain when there is one', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-key-'));
  const store = { state: {}, save() {} };
  const plain = createProviderConfig({ store, dataDir });
  plain.setKey('openai', ' sk-abc ');
  assert.strictEqual(plain.getKey('openai'), 'sk-abc');
  assert.strictEqual(plain.keyStorage('openai'), 'file');
  assert.ok(!JSON.stringify(store.state).includes('sk-abc'));
  assert.throws(() => plain.setKey('openai', 'a\nb'));
  assert.throws(() => plain.setKey('../x', 'k'));
  const secrets = { available: () => true, encrypt: s => Buffer.from('enc:' + s).toString('base64'), decrypt: b => Buffer.from(b, 'base64').toString().slice(4) };
  const enc = createProviderConfig({ store, dataDir, secrets });
  enc.setKey('deepseek', 'sk-xyz');
  assert.strictEqual(enc.keyStorage('deepseek'), 'keychain');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'secrets.json'), 'utf8').includes('sk-xyz'));
  assert.strictEqual(enc.getKey('deepseek'), 'sk-xyz');
  enc.setKey('deepseek', null);
  assert.strictEqual(enc.getKey('deepseek'), null);
});

test('only Claude Code is on at first; the window sees providers that are on', async () => {
  const { call } = setup();
  const app = (await call('GET', '/api/app')).json;
  assert.deepStrictEqual(app.providers.map(p => p.id), ['claude']);
  const all = (await call('GET', '/api/providers')).json.providers;
  for (const id of ['claude', 'codex', 'gemini', 'openai', 'deepseek', 'ollama', 'openrouter', 'venice']) assert.ok(all.some(p => p.id === id), id);
  assert.ok(all.filter(p => p.id !== 'claude').every(p => !p.enabled));
  assert.strictEqual((await call('GET', '/api/models?provider=deepseek')).status, 404); // off
});

test('provider settings: validated, keys never come back, at least one stays on', async () => {
  const { call, dataDir } = setup();
  let r = await call('POST', '/api/providers/deepseek', { enabled: true, settings: { baseUrl: 'http://127.0.0.1:9/v1/', models: 'my-model\nother' }, apiKey: 'sk-secret-1' });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json.provider.settings, { baseUrl: 'http://127.0.0.1:9/v1', models: ['my-model', 'other'] });
  assert.deepStrictEqual([r.json.provider.enabled, r.json.provider.key.stored], [true, true]);
  assert.ok(!JSON.stringify(r.json).includes('sk-secret-1'));
  assert.ok(!JSON.stringify((await call('GET', '/api/providers')).json).includes('sk-secret-1'));
  assert.ok(fs.readFileSync(path.join(dataDir, 'secrets.json'), 'utf8').includes('sk-secret-1')); // no keychain in tests
  assert.deepStrictEqual((await call('GET', '/api/app')).json.providers.map(p => p.id), ['claude', 'deepseek']);

  assert.strictEqual((await call('POST', '/api/providers/deepseek', { settings: { baseUrl: 'file:///etc/passwd' } })).status, 400);
  assert.strictEqual((await call('POST', '/api/providers/deepseek', { settings: { nope: 1 } })).status, 400);
  assert.strictEqual((await call('POST', '/api/providers/deepseek', { settings: { keyEnv: 'bad name' } })).status, 400);
  assert.strictEqual((await call('POST', '/api/providers/deepseek', { settings: { models: '--flag' } })).status, 400);
  assert.strictEqual((await call('POST', '/api/providers/claude', { apiKey: 'x' })).status, 400); // CLIs sign in themselves
  assert.strictEqual((await call('POST', '/api/providers/nope', { enabled: true })).status, 404);

  // The default follows the user's choice, and falls back when that provider is turned off.
  assert.strictEqual((await call('POST', '/api/providers/ollama', { default: true })).status, 400); // off
  r = await call('POST', '/api/providers/deepseek', { default: true });
  assert.strictEqual(r.json.defaultProvider, 'deepseek');
  assert.strictEqual((await call('POST', '/api/providers/claude', { enabled: false })).status, 200);
  assert.match((await call('POST', '/api/providers/deepseek', { enabled: false })).json.error, /At least one/);
});

test('endpoints the user adds become providers and can be removed', async () => {
  const { call, providers } = setup();
  assert.strictEqual((await call('POST', '/api/providers', { name: 'My Box', baseUrl: 'nope' })).status, 400);
  const r = await call('POST', '/api/providers', { name: 'My Box', baseUrl: 'http://10.0.0.5:8000/v1' });
  assert.strictEqual(r.json.id, 'custom-my-box');
  const p = providers.get('custom-my-box');
  assert.deepStrictEqual([p.displayName, p.kind, p.custom], ['My Box', 'api', true]);
  assert.ok((await call('GET', '/api/app')).json.providers.some(x => x.id === 'custom-my-box'));
  assert.strictEqual((await call('POST', '/api/providers/deepseek/remove', {})).status, 400); // built in
  assert.strictEqual((await call('POST', '/api/providers/custom-my-box/remove', {})).status, 200);
  assert.strictEqual(providers.get('custom-my-box'), null);
});

test('sessions of every enabled provider are listed and found by id', async () => {
  const { call, providers, dataDir } = setup();
  await call('POST', '/api/providers/ollama', { enabled: true });
  await call('POST', '/api/providers/claude', { enabled: false });
  const sessions = require('../src/server/agent/sessions');
  const dir = sessions.sessionsDir(dataDir, 'ollama');
  const id = sessions.create(dir, { provider: 'ollama', cwd: os.tmpdir() });
  sessions.append(sessions.fileFor(dir, id), sessions.msgRecord({ role: 'user', content: 'hello there' }));
  const list = (await call('GET', '/api/sessions')).json;
  assert.deepStrictEqual(list.map(s => [s.id, s.provider, s.title]), [[id, 'ollama', 'hello there']]);
  const s = (await call('GET', `/api/session/${id}`)).json;
  assert.strictEqual(s.provider, 'ollama');
  assert.strictEqual(s.messages[0].message.content, 'hello there');
  assert.strictEqual((await call('POST', `/api/session/${id}/rename`, { title: 'Renamed' })).status, 200);
  assert.strictEqual(providers.get('ollama').sessionMeta(providers.get('ollama').findSession(id)).title, 'Renamed');
  const tr = await call('POST', `/api/session/${id}/trash`, {});
  assert.strictEqual(tr.status, 200);
  assert.strictEqual((await call('GET', `/api/session/${id}`)).status, 404);
  // Undo finds the provider the session came from.
  assert.strictEqual((await call('POST', `/api/session/${id}/restore`, {})).status, 200);
  assert.strictEqual((await call('GET', `/api/session/${id}`)).status, 200);
});

test('agent_run: validated, kept inside the session folder, off when the user says so', async () => {
  const calls = [];
  let on = true;
  const agents = { enabled: () => on, list: async () => [{ id: 'claude', name: 'Claude Code', defaultModel: 'm', models: ['m'], moreModels: 0 }], run: async o => { calls.push(o); return { text: 'done', isError: false, sessionId: 's1', provider: o.provider, providerName: 'Codex CLI' }; } };
  const [list, run] = createAgentTools({ agents: () => agents });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-agents-'));
  fs.mkdirSync(path.join(base, 'sub'));
  const grant = { cwd: base, provider: 'claude', sessionId: 'parent-1', turn: 'run-9' };
  assert.match(await list.run({}, { grant }), /claude \(you\): Claude Code/);
  assert.match(await run.run({ provider: 'codex', prompt: 'review', mode: 'read', cwd: 'sub' }, { grant }), /done[\s\S]*Codex CLI, sessionId s1/);
  assert.deepStrictEqual([calls[0].provider, calls[0].readOnly, calls[0].cwd], ['codex', true, fs.realpathSync(path.join(base, 'sub'))]);
  assert.deepStrictEqual(calls[0].parent, { sessionId: 'parent-1', runId: 'run-9' }); // whose subchat the delegate's session is
  await assert.rejects(() => run.run({ provider: 'codex', prompt: 'x', cwd: os.tmpdir() }, { grant }), /session folder/);
  await assert.rejects(() => run.run({ provider: 'codex', prompt: 'x', cwd: '..' }, { grant }), /session folder/);
  await assert.rejects(() => run.run({ provider: '../x', prompt: 'x' }, { grant }), /provider id/);
  await assert.rejects(() => run.run({ provider: 'codex', prompt: ' ' }, { grant }), /prompt is required/);
  await assert.rejects(() => run.run({ provider: 'codex', prompt: 'x', mode: 'yolo' }, { grant }), /mode must be/);
  on = false;
  await assert.rejects(() => run.run({ provider: 'codex', prompt: 'x' }, { grant }), /turned off/);
});
