'use strict';
// Suggested next message (Claude Code's --prompt-suggestions) and sends to a session whose turn
// still runs (queued instead of "session busy").
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRuns } = require('../src/server/runs');
const { createRouter } = require('../src/server/routes');
const { createTurnParser } = require('../src/server/providers/claude/stream');

test('the CLI\'s prompt_suggestion line becomes a suggestion event', () => {
  const parse = createTurnParser();
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'prompt_suggestion', suggestion: '  run the tests ', uuid: 'u', session_id: 's' })).events, [{ type: 'suggestion', text: 'run the tests' }]);
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'prompt_suggestion', suggestion: '   ', session_id: 's' })).events, []);
});

// A stand-in CLI: answers its first message with a result, then (when SUGGEST is set) a
// suggestion a little later; exits when its input closes (on macOS 27 it may never see that,
// and runs.js ends it after eofExitMs: either way the turn ends).
function standIn(suggestAfterMs) {
  return `const o=(l,t)=>setTimeout(()=>console.log(l),t);let b='';process.stdin.on('data',d=>{b+=d;if(b.split('\\n').length===2){o('result:one',0);${suggestAfterMs != null ? `o('suggest:run the tests',${suggestAfterMs});` : ''}}}).on('end',()=>{console.log('eof');process.exit(0)})`;
}
const provider = { id: 'p', createTurnParser: () => line => {
  const [k, v] = line.split(/:(.*)/s);
  return { events: k === 'result' ? [{ type: 'result', result: v }] : k === 'suggest' ? [{ type: 'suggestion', text: v }] : [{ type: 'line', text: line }] };
} };
function runOnce({ suggestAfterMs, suggestWaitMs, sessionId = 'sid-sug', suggest = true, after }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-sug-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider, bgGraceMs: 100, eofExitMs: 1000, suggestWaitMs });
  const t0 = Date.now();
  const id = runs.start(provider, { sessionId, cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', standIn(suggestAfterMs)] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput: { line: t => JSON.stringify({ text: t }) + '\n', suggest } });
  const seen = [];
  return new Promise(resolve => runs.attach(id, { on() {} }, { writeHead() {}, write(d) { const ev = JSON.parse(d.slice(6)); seen.push(ev); if (after && ev.type === 'result') after(runs, id); }, end() { resolve(); } }))
    .then(() => { fs.rmSync(dataDir, { recursive: true, force: true }); return { seen, ms: Date.now() - t0, types: seen.filter(e => e.type !== 'replayed' && e.text !== 'eof').map(e => e.type === 'line' ? e.text : e.type) }; });
}

test('live input stays open after a reply until the suggestion arrives, then closes', async () => {
  const { types, seen, ms } = await runOnce({ suggestAfterMs: 150, suggestWaitMs: 4000 });
  assert.deepStrictEqual(types, ['result', 'suggestion', 'end']);
  assert.strictEqual(seen.find(e => e.type === 'suggestion').text, 'run the tests');
  assert.ok(ms < 3000, `closed at the suggestion, not at the time limit (${ms} ms)`);
});

test('no suggestion: the input closes after suggestWaitMs', async () => {
  const { types, ms } = await runOnce({ suggestAfterMs: null, suggestWaitMs: 300 });
  assert.deepStrictEqual(types, ['result', 'end']);
  assert.ok(ms >= 300, `waited for it (${ms} ms)`);
});

test('no wait when suggestions are off, or for a new chat (the CLI suggests nothing before its second reply)', async () => {
  for (const o of [{ suggest: false }, { sessionId: null }]) {
    const { types, ms } = await runOnce({ suggestAfterMs: null, suggestWaitMs: 5000, ...o });
    assert.deepStrictEqual(types, ['result', 'end']);
    assert.ok(ms < 3000, `${JSON.stringify(o)}: closed at once (${ms} ms)`);
  }
});

test('endSuggestWait (a message was queued) ends the wait at once', async () => {
  let ended = null;
  const { types, ms } = await runOnce({ suggestAfterMs: null, suggestWaitMs: 5000, after: (runs, id) => setTimeout(() => { ended = runs.endSuggestWait(id); }, 50) });
  assert.strictEqual(ended, true);
  assert.deepStrictEqual(types, ['result', 'end']);
  assert.ok(ms < 3000, `${ms} ms`);
});

test('suggestDue: true while the reply may still bring the provider\'s suggestion (the on-device model is not asked then)', async () => {
  let due = null, late = null;
  await runOnce({ suggestAfterMs: 150, suggestWaitMs: 4000, after: (runs) => { due = runs.suggestDue('sid-sug'); } });
  assert.strictEqual(due, true);
  await runOnce({ suggestAfterMs: null, suggestWaitMs: 5000, suggest: false, after: (runs) => { late = runs.suggestDue('sid-sug'); } });
  assert.strictEqual(late, false);
});

function router(activeBySession, runs) {
  const provider = {
    id: 'mini', displayName: 'Mini CLI', capabilities: {},
    isValidSessionId: id => /^[a-z0-9-]{8,64}$/.test(String(id || '')),
    findSession: id => ({ id }), sessionMeta: () => ({ cwd: os.tmpdir() }), listSessions: () => [], transcript: () => ({ messages: [] }),
  };
  const route = createRouter({
    providers: { default: () => provider, list: [provider] },
    store: { state: { pins: [], archived: [], prefs: {} }, setListFlag() {}, expirePins() {}, save() {} },
    runs, terms: {}, activeBySession, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-routes-')), platformHooks: {},
    webRoot: path.join(__dirname, '..', 'src', 'web'), app: { name: 'Prompter', version: 'test' },
  });
  return async (url, body) => {
    const req = { method: 'POST', headers: {}, on(ev, fn) { if (ev === 'data') fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    const res = { status: 200, body: '', writeHead(c) { this.status = c; }, end(s) { this.body = s || ''; } };
    await route(req, res, new URL(url, 'http://localhost'));
    return { status: res.status, json: JSON.parse(res.body) };
  };
}

test('a send to a session whose chat turn still runs is queued for it, not refused as busy', async () => {
  const sid = 'abcdefgh-1', log = [];
  let suggestOk = null;
  const runs = {
    forSession: () => 'run1', canPush: () => true, waiting: () => false, push: () => false,
    endSuggestWait: id => { log.push(`endSuggestWait:${id}`); return true; },
    onSuggestWait: fn => { suggestOk = fn; }, onIdle() {},
  };
  const post = router(new Map([[sid, 'run1']]), runs);
  assert.strictEqual(suggestOk({ runId: 'run1', sessionId: sid }), true, 'nothing queued: the turn may wait for its suggestion');
  const r = await post('/api/send', { text: 'hello', sessionId: sid });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.json.running, r.json.items.map(q => q.text), log], ['run1', ['hello'], ['endSuggestWait:run1']]);
  assert.strictEqual(suggestOk({ runId: 'run1', sessionId: sid }), false, 'a queued message goes out without waiting for a suggestion');
  // A slash command is a turn's whole input: still refused while the turn runs.
  const slash = await post('/api/send', { text: '/compact', sessionId: sid });
  assert.strictEqual(slash.status, 409);
  assert.match(slash.json.error, /reply is still running/);
});

test('a send to a session open in the Terminal view says so', async () => {
  const sid = 'abcdefgh-2';
  const post = router(new Map([[sid, 'term:t1']]), { onIdle() {}, onSuggestWait() {} });
  const r = await post('/api/send', { text: 'hello', sessionId: sid });
  assert.strictEqual(r.status, 409);
  assert.match(r.json.error, /Terminal view/);
});

test('no wait after a reply whose last request missed the prompt cache (the CLI suggests nothing then)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-sug-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  const p = { id: 'p', createTurnParser: () => line => line === 'cold' ? { events: [{ type: 'assistant', message: { content: [], usage: { input_tokens: 3, output_tokens: 40, cache_creation_input_tokens: 25000 } } }] } : line.startsWith('result') ? { events: [{ type: 'result' }] } : { events: [] } };
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => p, eofExitMs: 500, suggestWaitMs: 5000 });
  const script = "process.stdin.once('data',()=>{console.log('cold');console.log('result:')});setInterval(()=>{},1000)";
  const t0 = Date.now();
  const id = runs.start(p, { sessionId: 'sid-cold', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'x', liveInput: { line: t => t + '\n', suggest: true } });
  await new Promise(resolve => runs.attach(id, { on() {} }, { writeHead() {}, write() {}, end() { resolve(); } }));
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  fs.rmSync(dataDir, { recursive: true, force: true });
});
