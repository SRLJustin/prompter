'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { createRouter } = require('../src/server/routes');

// The routers below use the temp folder itself as their data folder: what auto-compact saves
// there (the turns the tests leave running) must not stay behind for the next run.
test.after(() => { try { require('fs').unlinkSync(path.join(os.tmpdir(), 'autocompact.json')); } catch {} });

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
    ['GET', '/api/auth'], ['GET', '/api/prompts'],
    ['POST', '/api/models/probe', { id: 'x' }], ['POST', '/api/settings', { text: '{}' }],
    ['GET', '/api/session/abcdefgh-1/cost'], ['GET', '/api/session/abcdefgh-1/prompt'],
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
  // Compact at: 0 (the model's limit) or a size; the large-chat warning: 0 (never) or a size.
  assert.deepStrictEqual([(await call('POST', '/api/prefs', { compactAtTokens: 500 })).status, (await call('POST', '/api/prefs', { contextWarnTokens: -1 })).status], [400, 400]);
  const sizes = (await call('POST', '/api/prefs', { compactAtTokens: 600000, contextWarnTokens: 250000 })).json;
  assert.deepStrictEqual([sizes.compactAtTokens, sizes.contextWarnTokens], [600000, 250000]);
  assert.strictEqual((await call('POST', '/api/prefs', { compactAtTokens: 0 })).json.compactAtTokens, 0);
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

test('queued messages go into a reply that only waits for background work, and only Stop and send stops it', async () => {
  const fs = require('fs');
  const provider = minimalProvider(), sid = 'abcdefgh-1', log = [];
  // A stand-in for runs.js: one live turn whose state the test sets.
  const run = { waiting: false, live: true, pending: [] };
  let idle = null;
  const runs = {
    forSession: () => 'run1', canPush: () => run.live, waiting: () => run.live && run.waiting && !run.pending.length,
    push(id, text, now) { if (!run.live) return false; run.pending.push(text); log.push(`push:${text}${now ? ':now' : ''}`); return true; },
    stop: id => log.push('stop'), resumeAfterStop: id => log.push('resume'), onIdle: fn => { idle = fn; },
  };
  const route = createRouter({
    providers: { default: () => provider, list: [provider] },
    store: { state: { pins: [], archived: [], prefs: {} }, setListFlag() {}, expirePins() {}, save() {} },
    runs, terms: {}, activeBySession: new Map([[sid, 'run1']]), dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-routes-')), platformHooks: {},
    webRoot: path.join(__dirname, '..', 'src', 'web'), app: { name: 'Prompter', version: 'test' },
  });
  const post = async (url, body) => {
    const req = { method: 'POST', headers: {}, on(ev, fn) { if (ev === 'data') fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    const res = { body: '', writeHead() {}, end(s) { this.body = s || ''; } };
    await route(req, res, new URL(url, 'http://localhost'));
    return JSON.parse(res.body);
  };
  const texts = r => r.items.map(q => q.text);

  // The agent is at work: the message waits in the queue.
  let r = await post(`/api/queue/${sid}`, { text: 'one' });
  assert.deepStrictEqual([texts(r), log], [['one'], []]);
  const slash = (await post(`/api/queue/${sid}`, { text: '/compact' })).queued;
  const two = (await post(`/api/queue/${sid}`, { text: 'two' })).queued;
  // Its reply ends, background work goes on: the first one goes in, one per reply.
  run.waiting = true; idle({ runId: 'run1', sessionId: sid });
  assert.deepStrictEqual(log, ['push:one']);
  idle({ runId: 'run1', sessionId: sid });
  assert.deepStrictEqual(log, ['push:one'], 'not while one is on its way');
  // A slash command is a turn of its own: it and what is behind it wait for the turn to end.
  run.pending = []; idle({ runId: 'run1', sessionId: sid });
  assert.deepStrictEqual(log, ['push:one']);
  r = await post(`/api/queue/${sid}/remove`, { id: slash });
  assert.deepStrictEqual(texts(r), ['two']);
  await post(`/api/queue/${sid}/remove`, { id: two });
  // Typed during the wait: sent at once, and no longer in the queue to send ahead.
  r = await post(`/api/queue/${sid}`, { text: 'three' });
  assert.deepStrictEqual([texts(r), r.queued, log], [[], null, ['push:one', 'push:three']]);

  // Send faster and Send now go into the reply and never stop it, however long it takes.
  run.waiting = false; run.pending = [];
  r = await post(`/api/queue/${sid}`, { text: 'four' });
  r = await post(`/api/queue/${sid}/now`, { id: r.queued, mode: 'faster' });
  assert.strictEqual(r.pushed, true);
  r = await post(`/api/queue/${sid}`, { text: 'five' });
  r = await post(`/api/queue/${sid}/now`, { id: r.queued, mode: 'now' });
  assert.deepStrictEqual(log.slice(2), ['push:four', 'push:five:now']);
  // Stop and send, for the messages on their way.
  r = await post(`/api/queue/${sid}/now`, { mode: 'stop' });
  assert.deepStrictEqual([r.stopping, log.slice(4)], ['run1', ['stop', 'resume']]);

  // A reply that cannot take messages: Send faster and Send now keep it queued, never stop the reply.
  run.live = false; log.length = 0;
  r = await post(`/api/queue/${sid}`, { text: 'six' });
  const id = r.queued;
  r = await post(`/api/queue/${sid}/now`, { id, mode: 'faster' });
  assert.deepStrictEqual([r.kept, texts(r), log], [true, ['six'], []]);
  r = await post(`/api/queue/${sid}/now`, { id, mode: 'now' });
  assert.deepStrictEqual([r.kept, r.stopping, texts(r), log], [true, undefined, ['six'], []]);
  // Only Stop and send stops it to send.
  r = await post(`/api/queue/${sid}/now`, { id, mode: 'stop' });
  assert.deepStrictEqual([r.stopping, texts(r), log], ['run1', ['six'], ['stop', 'resume']]);
});

test('keep-awake counts the chats still to compact, also those saved before a restart', () => {
  const fs = require('fs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-warm-'));
  fs.writeFileSync(path.join(dataDir, 'autocompact.json'), JSON.stringify({ runs: {}, sessions: { 'abcdefgh-1': { providerId: 'mini', opts: { model: 'm' }, cwd: os.tmpdir() } } }));
  const provider = { ...minimalProvider(), capabilities: { compact: true } };
  const prefs = {};
  const route = createRouter({
    providers: { default: () => provider, list: [provider] },
    store: { state: { pins: [], archived: [], prefs }, setListFlag() {}, expirePins() {}, save() {} },
    runs: {}, terms: {}, activeBySession: new Map(), dataDir, platformHooks: {},
    webRoot: path.join(__dirname, '..', 'src', 'web'), app: { name: 'Prompter', version: 'test' },
  });
  assert.strictEqual(route.warmSessions(), 1);
  prefs.autoCompact = false; // nothing will be compacted, so nothing to stay awake for
  assert.strictEqual(route.warmSessions(), 0);
  // What the MCP tools get as the wake-up service has every kind of wake-up (terminal_run found none for a terminal).
  for (const k of ['addTimer', 'addCommand', 'addTerminal']) assert.strictEqual(typeof route.wakes[k], 'function', k);
  route.wakes.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('every provider answers the context, model-mark and command routes; the detailed ones are its own', async () => {
  const { provider, call } = setup();
  // Context: from the session's metadata when the provider has no breakdown of its own.
  assert.deepStrictEqual((await call('GET', '/api/session/abcdefgh-1/usage')).json, { context: null, usage: null });
  provider.sessionMeta = () => ({ cwd: os.tmpdir(), contextTokens: 50000, contextWindow: 200000 });
  assert.deepStrictEqual((await call('GET', '/api/session/abcdefgh-1/usage')).json.context, { totalTokens: 50000, maxTokens: 200000, percentage: 25, categories: [], source: 'session' });
  provider.sessionMeta = () => ({ cwd: os.tmpdir(), contextTokens: 50000 });
  assert.deepStrictEqual((await call('GET', '/api/session/abcdefgh-1/usage')).json.context, { totalTokens: 50000, maxTokens: null, percentage: null, categories: [], source: 'session' });
  provider.sessionUsage = async () => ({ data: { context: { percentage: 7 }, usage: null } });
  assert.strictEqual((await call('GET', '/api/session/abcdefgh-1/usage')).json.context.percentage, 7);

  // "Not available to this account": kept by Prompter for a provider that keeps no such record.
  provider.listModels = async () => ({ models: [{ id: 'm-1', label: 'One' }, { id: 'm-2', label: 'Two' }] });
  assert.strictEqual((await call('POST', '/api/models/mark', { id: '--flag' })).status, 400);
  assert.strictEqual((await call('POST', '/api/models/mark', { id: 'm-2', error: 'model not found' })).status, 200);
  const models = (await call('GET', '/api/models')).json.models;
  assert.deepStrictEqual([models[0].status, models[1].status.ok, models[1].status.error], [undefined, false, 'model not found']);
  const { withMarks, KEEP_MS } = require('../src/server/modelMarks');
  const st = { state: { modelMarks: { mini: { 'm-2': { ok: false, at: 1000, error: 'x' } } } } };
  assert.strictEqual(withMarks(st, 'mini', { models: [{ id: 'm-2' }] }, 1000 + KEEP_MS + 1).models[0].status, undefined); // a mark lapses
  let marked = null; provider.isValidModel = id => id === 'm-1'; provider.markModelUnavailable = id => { marked = id; };
  assert.strictEqual((await call('POST', '/api/models/mark', { id: 'm-2' })).status, 400);
  assert.strictEqual((await call('POST', '/api/models/mark', { id: 'm-1' })).status, 200);
  assert.strictEqual(marked, 'm-1');

  // The command preview is what the provider's buildTurn reports; nothing runs.
  let built = null, cleaned = 0;
  provider.buildTurn = async (opts, extras) => { built = { opts, extras }; return { displayArgs: ['exec', '--model', opts.model], cleanup() { cleaned++; } }; };
  provider.cliName = 'mini'; provider.runOptions = ['env'];
  let r = await call('POST', '/api/preview', { model: 'm-1', env: { A: '1' }, extraFlags: [{ flag: '--x' }], instructions: { mode: 'custom', text: 'x' } });
  assert.deepStrictEqual(r.json, { cli: 'mini', args: ['exec', '--model', 'm-1'], env: ['A'] });
  assert.deepStrictEqual([built.extras, built.opts.extraFlags, built.opts.instructions, cleaned], [{ preview: true }, undefined, undefined, 1]);
  provider.purePreview = true;
  await call('POST', '/api/preview', { instructions: { mode: 'custom', text: 'x' } });
  assert.deepStrictEqual(built.opts.instructions, { mode: 'custom', text: 'x' });
  r = await call('POST', '/api/preview', { env: { NODE_OPTIONS: 'x' } });
  assert.match(r.json.error, /NODE_OPTIONS/);
});

test('a turn starts after the chat folder is synced; what moved is told to the agent and returned', async () => {
  const sent = [];
  const provider = { ...minimalProvider(), buildTurn: async body => { sent.push(body.text); return { args: [], displayArgs: [] }; } };
  let synced = null, list = [{ repo: '/x/app', name: 'app', branch: 'main', ahead: 0, behind: 2, result: 'pulled' }];
  const prefs = {};
  const route = createRouter({
    providers: { default: () => provider, list: [provider] },
    store: { state: { pins: [], archived: [], prefs }, setListFlag() {}, expirePins() {}, save() {} },
    runs: { start: () => 'run-1' }, terms: {}, activeBySession: new Map(), dataDir: os.tmpdir(), platformHooks: {},
    git: { syncUpstream: async cwd => { synced = cwd; return list; } },
    webRoot: path.join(__dirname, '..', 'src', 'web'), app: { name: 'Prompter', version: 'test' },
  });
  const call = async body => {
    const req = { method: 'POST', headers: {}, on(ev, fn) { if (ev === 'data') fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    const res = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
    await route(req, res, new URL('/api/send', 'http://localhost'));
    return { status: res.status, json: JSON.parse(res.body) };
  };
  const r = await call({ text: 'fix it', cwd: os.tmpdir() });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(synced, os.tmpdir());
  assert.match(sent[0], /^<prompter-sync>\napp \(main\): pulled 2 new commit\(s\) from upstream\.\n<\/prompter-sync>\n\nfix it$/);
  assert.strictEqual(r.json.sync + 'fix it', sent[0]);
  // A repository that could not be updated comes first, under an instruction to deal with it before the request.
  list = [{ repo: '/x/app', name: 'app', branch: 'main', ahead: 0, behind: 2, result: 'pulled' }, { repo: '/x/srv', name: 'srv', branch: 'main', ahead: 0, behind: 46, result: 'blocked', files: ['a.js', 'b.js'] }];
  const stale = (await call({ text: 'go on', cwd: os.tmpdir() })).json.sync.split('\n');
  assert.match(stale[1], /^Before the request below, bring srv up to date with upstream: .*wip\/ branch.*Only then do the request/);
  assert.strictEqual(stale[2], 'srv (main): 46 commit(s) behind upstream and NOT updated (uncommitted edits in the way: a.js, b.js). In /x/srv.');
  assert.match(stale[3], /^app \(main\): pulled 2/);
  sent.length = 1;
  // Nothing moved: the message goes as typed. Slash commands and a setting that is off: no sync.
  list = [];
  assert.strictEqual((await call({ text: 'again', cwd: os.tmpdir() })).json.sync, undefined);
  assert.strictEqual(sent[1], 'again');
  synced = null; await call({ text: '/compact', cwd: os.tmpdir() }); assert.strictEqual(synced, null);
  prefs.syncUpstream = false; await call({ text: 'off', cwd: os.tmpdir() }); assert.strictEqual(synced, null);
});

test('a sync started while the message is typed is what the send reports, and the send does not repeat it', async () => {
  const sent = [];
  const provider = { ...minimalProvider(), buildTurn: async body => { sent.push(body.text); return { args: [], displayArgs: [] }; } };
  let calls = 0;
  const pulled = [{ repo: '/x/app', name: 'app', branch: 'main', ahead: 0, behind: 1, result: 'pulled' }];
  const route = createRouter({
    providers: { default: () => provider, list: [provider] },
    store: { state: { pins: [], archived: [], prefs: {} }, setListFlag() {}, expirePins() {}, save() {} },
    runs: { start: () => 'run-1' }, terms: {}, activeBySession: new Map(), dataDir: os.tmpdir(), platformHooks: {},
    // The first call (the warm-up) does the work; later ones are throttled and find nothing new.
    git: { syncUpstream: async () => (++calls === 1 ? pulled : []) },
    webRoot: path.join(__dirname, '..', 'src', 'web'), app: { name: 'Prompter', version: 'test' },
  });
  const call = async (p, body) => {
    const req = { method: 'POST', headers: {}, on(ev, fn) { if (ev === 'data') fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    const res = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
    await route(req, res, new URL(p, 'http://localhost'));
    return { status: res.status, json: JSON.parse(res.body) };
  };
  assert.deepStrictEqual((await call('/api/sync/warm', { cwd: os.tmpdir() })).json, { ok: true });
  await call('/api/sync/warm', { cwd: os.tmpdir() }); // typing on: not started twice
  assert.strictEqual(calls, 1);
  const r = await call('/api/send', { text: 'go', cwd: os.tmpdir() });
  assert.match(sent[0], /^<prompter-sync>\napp \(main\): pulled 1 new commit\(s\) from upstream\.\n<\/prompter-sync>\n\ngo$/);
  assert.strictEqual(r.json.sync + 'go', sent[0]);
  // Used once: the next send reports only what is new.
  await call('/api/send', { text: 'again', cwd: os.tmpdir() });
  assert.strictEqual(sent[1], 'again');
});
