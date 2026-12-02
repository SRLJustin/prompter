'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createQueue } = require('../src/server/queue');
const { createRuns } = require('../src/server/runs');

test('queue sends in order, one per drain, and keeps busy items', async () => {
  const started = [];
  let busy = false;
  const q = createQueue({ startTurn: async b => { if (busy) throw Object.assign(new Error('busy'), { status: 409 }); started.push(b.text); return { runId: 'r' + started.length }; } });
  const a = q.add('s', { text: 'one' }); q.add('s', { text: 'two' }); const c = q.add('s', { text: 'three' });
  assert.deepStrictEqual(q.list('s').map(x => x.text), ['one', 'two', 'three']);
  assert.ok(q.front('s', c.id));
  assert.deepStrictEqual((await q.drain('s')), { runId: 'r1', text: 'three', id: c.id });
  busy = true;
  assert.strictEqual(await q.drain('s'), null);
  assert.deepStrictEqual(q.list('s').map(x => x.text), ['one', 'two'], 'a busy session keeps its next message');
  busy = false;
  assert.strictEqual(q.take('s', a.id).body.text, 'one');
  assert.strictEqual((await q.drain('s')).text, 'two');
  assert.strictEqual(await q.drain('s'), null);
  assert.deepStrictEqual(q.list('s'), []);
});

test('a finished run starts the next queued turn and reports it in its end event', async () => {
  const active = new Map();
  const runs = createRuns({ store: { state: { pins: [] }, setListFlag() {}, save() {} }, activeBySession: active });
  const seen = [];
  runs.onEnd(async info => { seen.push(info); assert.strictEqual(active.has('sid'), false, 'session is free before the next turn starts'); return { runId: 'next', text: 'queued' }; });
  const node = { file: process.execPath, args: ['-e', ''] };
  const id = runs.start({ id: 't', createTurnParser: () => () => ({ events: [] }) }, { sessionId: 'sid', cwd: process.cwd() }, { command: node, cwd: process.cwd(), env: process.env, input: '' });
  const events = await new Promise(resolve => {
    const out = [];
    const res = { writeHead() {}, write(d) { out.push(JSON.parse(d.slice(6))); }, end() { resolve(out); } };
    runs.attach(id, { on() {} }, res);
  });
  const end = events.find(e => e.type === 'end');
  assert.deepStrictEqual(end.next, { runId: 'next', text: 'queued' });
  assert.strictEqual(seen[0].stopped, false);
});

test('detached runs survive a restart: a new instance recovers, replays and finishes them', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-runs-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  const provider = { id: 'p', createTurnParser: () => line => ({ events: [{ type: 'line', text: line }] }) };
  // Prints its stdin, then two lines 300 ms apart.
  const script = "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log('in:'+s);setTimeout(()=>console.log('later'),300)})";
  const a = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider });
  const id = a.start(provider, { sessionId: 'sid', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'hello' });
  await new Promise(r => setTimeout(r, 120));
  a.detachAll(); // Prompter quits; the CLI keeps going
  const active = new Map();
  const b = createRuns({ store, activeBySession: active, dataDir, providerFor: () => provider });
  assert.deepStrictEqual(b.recover(), [id]);
  assert.strictEqual(active.get('sid'), id);
  const events = await new Promise(resolve => {
    const out = [];
    b.attach(id, { on() {} }, { writeHead() {}, write(d) { out.push(JSON.parse(d.slice(6))); }, end() { resolve(out); } });
  });
  assert.deepStrictEqual(events.filter(e => e.type === 'line').map(e => e.text), ['in:hello', 'later']);
  assert.ok(events.some(e => e.type === 'end'));
  await new Promise(r => setTimeout(r, 50));
  assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'runs')), [], 'files are removed once finished');
});

test('queue survives a restart', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-q-')), 'queue.json');
  const a = createQueue({ startTurn: async () => ({ runId: 'x' }), file });
  a.add('s', { text: 'one' }); const two = a.add('s', { text: 'two' });
  assert.ok(a.edit('s', two.id, 'two!'));
  const b = createQueue({ startTurn: async () => ({ runId: 'x' }), file });
  assert.deepStrictEqual(b.list('s').map(x => x.text), ['one', 'two!']);
  assert.ok(b.add('s', { text: 'three' }).id > two.id);
});

test('runs remember each model\'s context window from the CLI\'s result report', async () => {
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  const provider = { id: 'p', createTurnParser: () => line => ({ events: [JSON.parse(line)] }) };
  const runs = createRuns({ store, activeBySession: new Map() });
  const out = JSON.stringify({ type: 'result', modelUsage: { 'claude-opus-5-5[1m]': { contextWindow: 1000000, maxOutputTokens: 128000 }, 'claude-haiku-5-5': { contextWindow: 200000 } } });
  const id = runs.start(provider, { sessionId: 's2', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', `console.log(${JSON.stringify(out)})`] }, cwd: process.cwd(), env: process.env, input: '' });
  await new Promise(resolve => runs.attach(id, { on() {} }, { writeHead() {}, write() {}, end: resolve }));
  // A 1M ("[1m]") run is kept apart from the model's standard window.
  assert.deepStrictEqual(Object.keys(store.state.modelLimits).sort(), ['claude-haiku-5-5', 'claude-opus-5-5[1m]']);
  assert.strictEqual(store.state.modelLimits['claude-opus-5-5[1m]'].contextWindow, 1000000);
  assert.strictEqual(store.state.modelLimits['claude-opus-5-5[1m]'].maxOutputTokens, 128000);
});
