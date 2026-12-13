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
const { CAPABILITIES, CLI_MODULES } = require('../src/server/providers');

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

test('before the first start has looked for CLIs the first listed provider is on; the window sees providers that are on', async () => {
  const { call } = setup();
  const app = (await call('GET', '/api/app')).json;
  assert.deepStrictEqual(app.providers.map(p => p.id), ['claude']);
  const all = (await call('GET', '/api/providers')).json.providers;
  for (const id of ['claude', 'codex', 'gemini', 'openai', 'deepseek', 'ollama', 'openrouter', 'venice']) assert.ok(all.some(p => p.id === id), id);
  assert.ok(all.filter(p => p.id !== 'claude').every(p => !p.enabled));
  assert.strictEqual((await call('GET', '/api/models?provider=deepseek')).status, 404); // off
});

test('progress updates are a validated Codex preference saved in Prompter', async () => {
  const { call, dataDir } = setup();
  const providers = (await call('GET', '/api/providers')).json.providers;
  const choices = p => p.fields.find(f => f.key === 'progressUpdates');
  const codex = providers.find(p => p.id === 'codex');
  assert.ok(providers.every(p => p === codex || !choices(p)));
  assert.strictEqual(codex.settings.progressUpdates, undefined);
  const field = choices(codex);
  assert.strictEqual(field.type, 'select');
  assert.deepStrictEqual(field.options.map(o => o.id), ['default', 'descriptive', 'detailed']);
  const save = progressUpdates => call('POST', '/api/providers/codex', { settings: { progressUpdates } });
  for (const mode of ['descriptive', 'detailed', 'default']) {
    assert.strictEqual((await save(mode)).json.provider.settings.progressUpdates, mode);
    assert.strictEqual(createStore(dataDir).state.providers.codex.progressUpdates, mode);
  }
  for (const bad of ['other', 'toString', ['detailed'], { id: 'detailed' }]) assert.strictEqual((await save(bad)).status, 400);
  assert.strictEqual((await save(null)).json.provider.settings.progressUpdates, undefined);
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

// ---------------------------------------------------------------- provider parity
// Prompter treats no provider as the default case: shared code reads capabilities and the data a
// provider supplies, and never asks which provider it has.

test('first start: every CLI provider whose CLI is installed is on, none of them by name', async () => {
  const fresh = installed => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-seed-'));
    const store = createStore(dataDir);
    const providers = createProviders({ dataDir, store });
    for (const p of providers.list.filter(x => (x.kind || 'cli') === 'cli')) p.detect = async () => ({ installed: installed.includes(p.id) });
    return { dataDir, store, providers };
  };
  let x = fresh(['codex', 'gemini']);
  assert.strictEqual(await x.providers.seedEnabled(), true);
  assert.deepStrictEqual(x.providers.enabled().map(p => p.id), ['codex', 'gemini']);
  assert.strictEqual(await x.providers.seedEnabled(), false); // decided once
  // Nothing installed: the first listed one stays on, so there is a provider to set up.
  x = fresh([]);
  await x.providers.seedEnabled();
  assert.deepStrictEqual(x.providers.enabled().map(p => p.id), [CLI_MODULES[0].id]);
  // An install from before keeps exactly what it had, whatever is installed now.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-seed-'));
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ providers: { deepseek: { enabled: true } } }));
  const store = createStore(dataDir), providers = createProviders({ dataDir, store });
  for (const p of providers.list.filter(y => (y.kind || 'cli') === 'cli')) p.detect = async () => ({ installed: true });
  assert.strictEqual(await providers.seedEnabled(), false);
  assert.deepStrictEqual(providers.enabled().map(p => p.id), [CLI_MODULES[0].id, 'deepseek']);
  // A CLI that does not answer in time decides nothing: the next start asks again.
  x = fresh([]);
  x.providers.list[0].detect = () => new Promise(() => {});
  const keep = setTimeout(() => {}, 5000); // the registry's own timer does not hold the process open
  assert.strictEqual(await x.providers.seedEnabled(20), false);
  clearTimeout(keep);
  assert.ok(!x.store.state.providersSeeded);
});

test('every capability a provider lacks has a reason', () => {
  const { providers } = setup();
  // Reasons the provider agents still have to write (their `missing` maps): remove an entry here
  // when the provider has the capability or says why not. Nothing may be added.
  const PENDING = {
    codex: [],
    gemini: [],
    api: [],
  };
  const problems = [];
  for (const p of providers.list) {
    const caps = p.capabilities || {}, missing = p.missing || {}, pending = PENDING[(p.kind || 'cli') === 'api' ? 'api' : p.id] || [];
    for (const k of Object.keys(caps)) if (!Object.hasOwn(CAPABILITIES, k)) problems.push(`${p.id}: unknown capability "${k}" (add it to CAPABILITIES in src/server/providers/index.js)`);
    for (const k of Object.keys(CAPABILITIES)) {
      const why = missing[k];
      if (caps[k]) { if (why) problems.push(`${p.id}: has "${k}" and a reason for lacking it`); continue; }
      if (typeof why === 'string' && why.trim().length >= 10) continue;
      if (!pending.includes(k)) problems.push(`${p.id}: lacks "${k}" without a reason in its \`missing\` map`);
    }
    for (const k of Object.keys(missing)) if (!Object.hasOwn(CAPABILITIES, k)) problems.push(`${p.id}: reason for unknown capability "${k}"`);
  }
  assert.deepStrictEqual(problems, []);
  // The provider this file's owner wrote the map for has no gaps at all.
  const first = providers.list[0];
  assert.deepStrictEqual(Object.keys(CAPABILITIES).filter(k => !first.capabilities[k] && !first.missing[k]), []);
});

test('shared code never asks which provider it has, and requires no provider\'s private module', () => {
  const root = path.join(__dirname, '..');
  const provDir = path.join(root, 'src', 'server', 'providers');
  const ids = fs.readdirSync(provDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  const cliIds = CLI_MODULES.map(m => m.id);
  for (const id of cliIds) assert.ok(ids.includes(id), id);
  const walk = (d, out = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'vendor') walk(f, out); } else if (/\.(js|html)$/.test(e.name)) out.push(f); } return out; };
  // Everything outside a provider's own folder: the server, the window, the desktop shell.
  const files = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'electron'))].filter(f => !ids.some(id => f.startsWith(path.join(provDir, id) + path.sep)));
  // A provider id as a string literal ('claude' === ..., case 'codex':, ['gemini', ...]) ...
  const literal = new RegExp(`(['"\`])(${cliIds.join('|')})\\1`);
  // ... and a file inside a provider's folder (its index.js, required as './<id>', is its public face).
  const priv = new RegExp(`require\\((['"\`])[^'"\`]*providers/(${ids.join('|')})/[^'"\`]+\\1\\)`);
  // The few places that may: each with the text of the line and why.
  const ALLOWED = [
    // The turn process loads the bridge of the one provider its turn names; a provider registers its bridge here.
    { file: 'src/server/agent/bridge.js', has: 'const BRIDGES = {' },
    // The install catalog: fixed commands from each vendor's documentation, with the command name to look for.
    { file: 'src/server/install.js', has: "bin: 'claude'" },
    { file: 'src/server/install.js', has: "bin: 'codex'" },
    { file: 'src/server/install.js', has: "brew('codex'" },
    { file: 'src/server/install.js', has: "bin: 'gemini'" },
    // Migration: a state file from before there were several providers has one slot, written by the one provider there was.
    { file: 'src/server/limitsStore.js', has: 'const LEGACY_OWNER =' },
  ];
  const used = new Set(), found = [];
  for (const f of files) {
    const rel = path.relative(root, f).split(path.sep).join('/');
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return; // comments may name providers
      if (!literal.test(line) && !priv.test(line)) return;
      const ok = ALLOWED.findIndex(a => a.file === rel && line.includes(a.has));
      if (ok >= 0) used.add(ok); else found.push(`${rel}:${i + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
  assert.deepStrictEqual(found, [], 'use a capability or data the provider supplies (docs/PROVIDERS.md, "Provider parity")');
  assert.deepStrictEqual(ALLOWED.filter((a, i) => !used.has(i)).map(a => `${a.file}: ${a.has}`), [], 'allowlist entries that no longer match anything');
});

test('the window gets a provider\'s own modes, commands, links and resume command as data', async () => {
  const { call, providers } = setup();
  await call('POST', '/api/providers/codex', { enabled: true });
  await call('POST', '/api/providers/ollama', { enabled: true });
  const app = (await call('GET', '/api/app')).json;
  for (const p of app.providers) {
    assert.ok(Array.isArray(p.permissionModes) && p.permissionModes.length, `${p.id} lists its permission modes`);
    assert.ok(Array.isArray(p.links) && Array.isArray(p.runOptions) && typeof p.missing === 'object', p.id);
    assert.strictEqual(p.resumeCommand != null, p.kind === 'cli', `${p.id}: a CLI names its resume command`);
    if (p.resumeCommand) assert.ok(p.resumeCommand.startsWith(p.cliName + ' ') && p.resumeCommand.includes('{id}'), p.resumeCommand);
    for (const l of p.links) assert.match(l.url, /^https:\/\//);
  }
  const by = id => app.providers.find(p => p.id === id);
  assert.strictEqual(by('codex').authCommands.login, 'codex login');
  assert.deepStrictEqual(by(CLI_MODULES[0].id).permissionModes[0], { id: '', label: 'Settings default', tiny: 'Default', description: "Your settings' mode (Auto where supported)", settings: true });
  // Built-in commands of a CLI are its provider's data, with what needs the terminal UI.
  const { commandList } = require('../src/server/providers/claude/info');
  const cmds = commandList([{ name: 'my-skill', description: 'Mine' }, { name: 'compact', description: 'Compact it' }]);
  const cmd = n => cmds.find(c => c.name === n);
  assert.deepStrictEqual([cmd('my-skill').terminal, cmd('rewind').terminal, cmd('rewind').conversation, cmd('context').terminal, cmd('compact').conversation, cmd('compact').description], [undefined, true, true, undefined, true, 'Compact it']);
  assert.strictEqual(cmds.filter(c => c.name === 'compact').length, 1);
  // The MCP line that registers Prompter's server comes from the CLIs that have such a command.
  assert.match(providers.get(CLI_MODULES[0].id).mcpAddCommand('prompter', '/x --mcp'), / mcp add .*prompter -- \/x --mcp$/);
});

test('slash commands a CLI lists in a turn are kept per provider', async () => {
  const { createBridgeParser } = require('../src/server/agent/bridge');
  const { createRuns } = require('../src/server/runs');
  const parse = createBridgeParser(() => () => ({ events: [] }));
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'bridge', name: 'x' })), { events: [] });
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'commands', commands: ['compact', { name: 'review', description: 'Review changes' }] })), { events: [], commands: ['compact', { name: 'review', description: 'Review changes' }] });
  const lines = [{ type: 'bridge' }, { type: 'commands', commands: ['compact', { name: 'review', description: 'Review changes' }, { name: '../x' }, 7] }, { type: 'init', sessionId: 's1' }, { type: 'result', isError: false, result: 'ok' }];
  const provider = { id: 'pa', createTurnParser: () => createBridgeParser(() => () => ({ events: [] })) };
  const runs = createRuns({ store: { state: { prefs: {} }, save() {} }, activeBySession: new Map() });
  const runId = runs.start(provider, { cwd: os.tmpdir() }, { command: { file: process.execPath, args: ['-e', `for (const l of ${JSON.stringify(lines)}) console.log(JSON.stringify(l))`] }, env: process.env, cwd: os.tmpdir(), input: '' });
  await runs.wait(runId);
  assert.deepStrictEqual(runs.commands('pa'), { names: ['compact', 'review'], commands: [{ name: 'review', description: 'Review changes', argumentHint: '' }] });
  assert.deepStrictEqual(runs.commands('other'), { names: [], commands: [] }); // another provider's list is its own
});

test('a new session is named from its first message as soon as it has an id, and the provider records that name at the end', async () => {
  const { createRuns } = require('../src/server/runs');
  const store = { state: { prefs: {}, pins: [] }, save() {}, setListFlag() {} };
  const recorded = [];
  const provider = {
    id: 'fake', capabilities: {},
    createTurnParser: () => line => { const j = JSON.parse(line); return { sessionId: j.sid || null, events: j.sid ? [] : [{ type: 'result', isError: false, result: 'ok' }] }; },
    findSession: id => id, renameSession() {},
    async autoTitle(h, id, { name } = {}) { recorded.push(await name('ignored')); },
  };
  const asked = [];
  const runs = createRuns({ store, activeBySession: new Map(), providerFor: () => provider, namer: () => async text => { asked.push(text); return 'Slow dashboard'; } });
  const script = 'console.log(JSON.stringify({sid:"s-new"}));setTimeout(()=>console.log(JSON.stringify({done:1})),400)';
  const runId = runs.start(provider, { cwd: process.cwd(), firstText: 'the dashboard is slow for big accounts' }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env });
  const events = [];
  await new Promise(resolve => {
    const res = { writeHead() {}, write(d) { for (const part of String(d).split('\n\n').filter(Boolean)) { const ev = JSON.parse(part.slice(6)); events.push(ev); if (ev.type === 'end') resolve(); } }, end() { resolve(); } };
    runs.attach(runId, { on() {} }, res);
  });
  await new Promise(r => setTimeout(r, 50));
  assert.deepStrictEqual(asked, ['the dashboard is slow for big accounts']); // asked once, at the start
  const types = events.map(e => e.type);
  assert.ok(types.indexOf('title') >= 0 && types.indexOf('title') < types.indexOf('result'), String(types));
  assert.strictEqual(events.find(e => e.type === 'title').title, 'Slow dashboard');
  assert.deepStrictEqual(recorded, ['Slow dashboard']);       // the same name, not a second request
  assert.ok(!store.state.titles['s-new']);                    // the provider has it now
});

test('session names: Prompter keeps them for a provider without a rename record', async () => {
  const { createTitles } = require('../src/server/titles');
  const store = { state: {}, save() {} };
  const titles = createTitles(store);
  assert.strictEqual(titles.generated('s1', '  Fix   login '), true);
  assert.deepStrictEqual(titles.apply({ id: 's1', title: 'first message' }).title, 'Fix login');
  assert.strictEqual(titles.rename('s1', 'Mine'), true);
  assert.strictEqual(titles.generated('s1', 'Generated again'), false); // a user's name wins
  assert.strictEqual(titles.apply({ id: 's1', title: 'x' }).title, 'Mine');
  assert.strictEqual(titles.apply({ id: 's2', title: 'x' }).title, 'x');
  assert.strictEqual(titles.rename('s3', '   '), false);

  // An early name (a session that has just started) shows for every provider, never replaces
  // a name, and goes when the provider has recorded it.
  assert.strictEqual(titles.early('e1', 'Slow dashboard'), true);
  assert.strictEqual(titles.early('s1', 'Other'), false);
  assert.strictEqual(titles.apply({ id: 'e1', title: 'first message' }, false).title, 'Slow dashboard');
  assert.strictEqual(titles.apply({ id: 's1', title: 'theirs' }, false).title, 'theirs'); // not an early one: the provider's own stands
  assert.strictEqual(titles.dropEarly('e1'), true);
  assert.strictEqual(titles.dropEarly('s1'), false);
  assert.strictEqual(titles.apply({ id: 'e1', title: 'first message' }, false).title, 'first message');

  // Through the routes: Rename works whether or not the provider has renameSession.
  const state = { pins: [], archived: [], prefs: {} };
  const provider = {
    id: 'mini', displayName: 'Mini CLI', capabilities: {}, isValidSessionId: id => /^[a-z0-9-]{8,64}$/.test(id), findSession: id => (id === 'abcdefgh-1' ? { id } : null),
    sessionMeta: () => ({ id: 'abcdefgh-1', title: 'first words', cwd: os.tmpdir() }), listSessions: () => [{ id: 'abcdefgh-1', title: 'first words', mtime: 1 }], transcript: () => ({ meta: { id: 'abcdefgh-1', title: 'first words' }, messages: [] }),
  };
  const route = createRouter({ providers: { default: () => provider, list: [provider] }, store: { state, setListFlag() {}, expirePins() {}, save() {} }, runs: {}, terms: {}, activeBySession: new Map(), dataDir: os.tmpdir(), platformHooks: {}, app: { name: 'Prompter', version: 'test' } });
  const call = async (method, url, body) => { const req = { method, headers: {}, on(ev, fn) { if (ev === 'data' && body) fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } }; const res = { status: 0, body: '', writeHead(c) { this.status = c; }, end(s) { this.body = s || ''; } }; await route(req, res, new URL(url, 'http://localhost')); return { status: res.status, json: res.body ? JSON.parse(res.body) : null }; };
  assert.strictEqual((await call('POST', '/api/session/abcdefgh-1/rename', { title: 'Renamed here' })).status, 200);
  assert.strictEqual((await call('GET', '/api/sessions')).json[0].title, 'Renamed here');
  assert.strictEqual((await call('GET', '/api/session/abcdefgh-1')).json.meta.title, 'Renamed here');
  assert.strictEqual((await call('GET', '/api/app')).json.providers[0].titles, 'prompter');
  // A provider with its own record is asked instead, and nothing is stored for it.
  let asked = null; provider.renameSession = (h, id, title) => { asked = title; };
  assert.strictEqual((await call('POST', '/api/session/abcdefgh-1/rename', { title: 'In the CLI' })).status, 200);
  assert.deepStrictEqual([asked, state.titles['abcdefgh-1'].title, (await call('GET', '/api/sessions')).json[0].title], ['In the CLI', 'Renamed here', 'first words']);

  // A generated name a provider returns (autoTitle) is kept the same way, when it has no record of its own.
  const { createRuns } = require('../src/server/runs');
  const st = { state: { prefs: {} }, save() {} };
  const auto = { id: 'pa', createTurnParser: () => line => { const ev = JSON.parse(line); return { events: [ev], sessionId: ev.sessionId }; }, findSession: id => ({ id }), autoTitle: async () => 'Short name' };
  const runs = createRuns({ store: st, activeBySession: new Map(), providerFor: () => auto });
  const out = JSON.stringify({ type: 'init', sessionId: 'sess-1' });
  await runs.wait(runs.start(auto, { cwd: os.tmpdir() }, { command: { file: process.execPath, args: ['-e', `console.log(${JSON.stringify(out)})`] }, env: process.env, cwd: os.tmpdir(), input: '' }));
  await new Promise(r => setTimeout(r, 20));
  assert.deepStrictEqual([st.state.titles['sess-1'].title, st.state.titles['sess-1'].auto], ['Short name', true]);
});

test('free-form run options are checked for the provider that takes them and dropped for the others', () => {
  const { checkRunOptions, envAllowed, parseFlagLines } = require('../src/server/providers/runOptions');
  const body = { text: 'hi', env: { FOO: 'bar' }, extraFlags: [{ flag: '--search', value: '' }] };
  assert.deepStrictEqual(checkRunOptions({ runOptions: [] }, body), { text: 'hi' });
  assert.deepStrictEqual(checkRunOptions({ runOptions: ['env', 'extraFlags'] }, body), body);
  assert.deepStrictEqual(body.env, { FOO: 'bar' }); // the caller's object is left as it is
  const takes = { runOptions: ['env', 'extraFlags'], blockedEnv: ['MY_BIN'] };
  for (const env of [{ 'BAD NAME': '1' }, { NODE_OPTIONS: '--require x' }, { DYLD_INSERT_LIBRARIES: 'x' }, { PROMPTER_MCP_TOKEN: 'x' }, { my_bin: '/tmp/x' }, { A: 'two\nlines' }, ['x']]) assert.throws(() => checkRunOptions(takes, { env }), JSON.stringify(env));
  for (const extraFlags of [[{ flag: 'search' }], [{ flag: '--ok; rm -rf /' }], [{ flag: '--x', value: 'a\0b' }], 'x', [null]]) assert.throws(() => checkRunOptions(takes, { extraFlags }), JSON.stringify(extraFlags));
  assert.strictEqual(envAllowed('HTTPS_PROXY'), true);
  assert.deepStrictEqual(parseFlagLines('--search\n -c model="o3"\n--add-dir=/tmp/x\n\n'), [{ flag: '--search', value: '' }, { flag: '-c', value: 'model="o3"' }, { flag: '--add-dir', value: '/tmp/x' }]);
  assert.throws(() => parseFlagLines('rm -rf /'));
});
