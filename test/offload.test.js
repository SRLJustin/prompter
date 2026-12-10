'use strict';
// A whole session read in a worker thread (src/server/offload.js): the same answer as the
// provider gives on the main thread, as JSON text.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOffload } = require('../src/server/offload');
const { createProviders } = require('../src/server/providers');

function session(dir) {
  const file = path.join(dir, '11111111-2222-4333-8444-555555555555.jsonl');
  const recs = [
    { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', cwd: '/tmp/x', sessionId: '11111111-2222-4333-8444-555555555555', message: { role: 'user', content: 'hello there' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T00:00:02Z', message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 3, output_tokens: 1 } } },
  ];
  fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

test('offload: transcript and cost come back as the JSON the provider gives', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-offload-'));
  const store = { state: { prefs: {} }, save() {} };
  const off = createOffload({ dataDir: dir, store });
  try {
    const file = session(dir);
    const own = createProviders({ dataDir: dir, store }).get('claude');
    const text = await off.read('claude', 'transcript', file);
    assert.ok(text.startsWith('{"meta":'), 'the metadata comes first: the route adds its own fields after it');
    assert.deepStrictEqual(JSON.parse(text), JSON.parse(JSON.stringify(own.transcript(file))));
    assert.deepStrictEqual(JSON.parse(await off.read('claude', 'sessionCost', file)), JSON.parse(JSON.stringify(own.sessionCost(file))));
    // What it does not do is left to the caller: other methods, handles that are not a path, unknown providers.
    assert.strictEqual(await off.read('claude', 'listSessions', file), null);
    assert.strictEqual(await off.read('claude', 'transcript', { file }), null);
    assert.strictEqual(await off.read('nope', 'transcript', file), null);
    // A session that cannot be read is the provider's error.
    await assert.rejects(off.read('claude', 'transcript', path.join(dir, 'missing.jsonl')));
  } finally {
    off.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offload: a long chat is opened from its end, the rest comes in pieces, and a later read has what was added', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-offload-'));
  const store = { state: { prefs: {} }, save() {} };
  const off = createOffload({ dataDir: dir, store });
  try {
    const file = path.join(dir, '11111111-2222-4333-8444-666666666666.jsonl');
    const rec = (i, type) => ({ type, uuid: `${type[0]}${i}`, timestamp: '2026-01-01T00:00:00Z', cwd: '/tmp/x', sessionId: '11111111-2222-4333-8444-666666666666', message: type === 'user' ? { role: 'user', content: `question ${i}` } : { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'y'.repeat(4000) }] } });
    const lines = [];
    for (let t = 0; t < 30; t++) { lines.push(rec(t, 'user')); for (let i = 0; i < 20; i++) lines.push(rec(`${t}.${i}`, 'assistant')); }
    fs.writeFileSync(file, lines.map(r => JSON.stringify(r)).join('\n') + '\n');
    const own = createProviders({ dataDir: dir, store }).get('claude');
    const whole = () => JSON.parse(JSON.stringify(own.transcript(file))).messages.map(m => m.uuid);
    const all = async () => {
      const head = JSON.parse(await off.read('claude', 'transcript', file, { tail: true }));
      assert.ok(off.owns(head.older.token) && head.messages[0].type === 'user');
      const got = [];
      for (let from = 0; from != null;) { const part = JSON.parse(await off.older(head.older.token, from)); got.push(...part.messages); from = part.next; }
      assert.strictEqual(got.length, head.older.count);
      return got.concat(head.messages).map(m => m.uuid);
    };
    assert.deepStrictEqual(await all(), whole());
    // The worker keeps the parsed lines: what the session got since is in the next read.
    fs.appendFileSync(file, JSON.stringify(rec('new', 'user')) + '\n' + JSON.stringify(rec('new.0', 'assistant')) + '\n');
    const again = await all();
    assert.deepStrictEqual(again, whole());
    assert.strictEqual(again[again.length - 1], 'anew.0');
    assert.strictEqual(await off.older('w-none', 0), null);
  } finally {
    off.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offload: closed, it answers null and the caller reads the session itself', async () => {
  const off = createOffload({ dataDir: os.tmpdir(), store: { state: {}, save() {} } });
  off.close();
  assert.strictEqual(await off.read('claude', 'transcript', '/nowhere.jsonl'), null);
});

test('eachRecord: the records readRecords gives, read in pieces, and only the wanted lines', async () => {
  const { readRecords, eachRecord } = require('../src/server/providers/claude/transcripts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-each-'));
  try {
    const file = path.join(dir, 't.jsonl');
    // Longer than one read (1 MB), with a multi-byte character across lines and no final newline.
    const lines = [];
    for (let i = 0; i < 3000; i++) lines.push(JSON.stringify({ type: i % 3 ? 'user' : 'assistant', n: i, text: 'x'.repeat(500) + String.fromCodePoint(0x1F600) }));
    fs.writeFileSync(file, lines.join('\n') + '\nnot json\n' + JSON.stringify({ type: 'assistant', n: 'last' }));
    const all = []; await eachRecord(file, r => all.push(r));
    assert.deepStrictEqual(all, readRecords(file));
    const some = []; await eachRecord(file, r => some.push(r.n), { want: '"assistant"' });
    assert.deepStrictEqual(some, readRecords(file).filter(r => r.type === 'assistant').map(r => r.n));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
