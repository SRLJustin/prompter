'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createViews, recentStart, addKeys, fallbackScan } = require('../src/server/sessionView');
const { cachedRecords, forgetRecords } = require('../src/server/providers/recordCache');

const user = (i, text = `question ${i}`) => ({ type: 'user', uuid: `u${i}`, message: { role: 'user', content: text } });
const reply = (i, model = 'm1') => ({ type: 'assistant', uuid: `a${i}`, message: { role: 'assistant', model, content: [{ type: 'text', text: 'x'.repeat(3000) }] } });
/** `turns` exchanges of a question and `per` replies each. */
function chat(turns, per) {
  const out = [];
  for (let t = 0; t < turns; t++) { out.push(user(t)); for (let i = 0; i < per; i++) out.push(reply(`${t}.${i}`)); }
  return out;
}

test('a short chat is given whole', () => {
  const msgs = chat(10, 5);
  assert.strictEqual(recentStart(msgs), 0);
  const v = createViews('t').open({ meta: { id: 'x' }, messages: msgs, cost: null });
  assert.strictEqual(v.messages.length, msgs.length);
  assert.strictEqual(v.older, undefined);
});

test('a long chat is opened at a message of the user, a few exchanges from its end', () => {
  const msgs = chat(40, 30);
  const k = recentStart(msgs);
  assert.ok(k > 0 && msgs[k].type === 'user');
  assert.strictEqual(msgs.slice(k).filter(m => m.type === 'user').length, 6);
  // Text the CLI put in is no message of the user's: the cut is never made there.
  const noisy = chat(40, 30); noisy[k] = user('n', '<system-reminder>x</system-reminder>');
  assert.notStrictEqual(recentStart(noisy), k);
});

test('the older part comes in pieces, oldest first, and adds up to the whole chat', () => {
  const msgs = chat(40, 30), views = createViews('t');
  const v = views.open({ meta: { id: 'x' }, messages: msgs, cost: { total: 1 } });
  assert.deepStrictEqual(Object.keys(v).slice(0, 1), ['meta']); // routes.js puts its fields into the text after "meta"
  assert.ok(views.owns(v.older.token) && !createViews('z').owns(v.older.token));
  const got = [];
  let from = 0, pieces = 0;
  while (from != null) {
    const text = views.older(v.older.token, from);
    const part = JSON.parse(text);
    assert.ok(text.length < 3 << 20 && part.messages.length > 0);
    got.push(...part.messages); from = part.next; pieces++;
  }
  assert.ok(pieces > 1);
  assert.strictEqual(got.length, v.older.count);
  assert.deepStrictEqual(got.concat(v.messages).map(m => m.uuid), msgs.map(m => m.uuid));
  assert.strictEqual(views.older('t-none', 0), null);
});

test('only the last few views keep their older part', () => {
  const views = createViews('t');
  const first = views.open({ meta: {}, messages: chat(40, 30) }).older.token;
  for (let i = 0; i < 4; i++) views.open({ meta: {}, messages: chat(40, 30) });
  assert.strictEqual(views.older(first, 0), null);
});

test('messages without a uuid get a key by kind and owner', () => {
  const msgs = addKeys([{ type: 'sub', parent: 'p1' }, { type: 'sub', parent: 'p1' }, { type: 'sub', parent: 'p2' }, { type: 'user', uuid: 'u' }, { type: 'note' }]);
  assert.deepStrictEqual(msgs.map(m => m.k), ['sub:p1:1', 'sub:p1:2', 'sub:p2:1', undefined, 'note::1']);
});

test('the scan of the older part keeps refusal notes and each run of replies by model', () => {
  const scan = fallbackScan([reply(1, 'a'), reply(2, 'a'), { type: 'note', kind: 'refusal', from: 'a', to: 'b' }, reply(3, 'b'), reply(4, 'b'), user(1), reply(5, 'a'), { type: 'note', kind: 'other' }]);
  assert.deepStrictEqual(scan.map(m => (m.type === 'note' ? `note>${m.to}` : m.message.model)), ['a', 'note>b', 'b', 'a']);
});

test('kept records: a file that grew is read from where it ended, a rewritten one whole', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-rec-')), f = path.join(dir, 's.jsonl');
  try {
    const line = (i, pad = 80) => JSON.stringify({ i, pad: 'p'.repeat(pad) }) + '\n';
    fs.writeFileSync(f, line(1) + line(2));
    const a = cachedRecords(f);
    assert.deepStrictEqual(a.map(r => r.i), [1, 2]);
    assert.strictEqual(cachedRecords(f), a); // unchanged: the same array
    // A line still being written is left for the next read; the array given before is not changed.
    fs.appendFileSync(f, line(3) + '{"i":4,"pad":"');
    const b = cachedRecords(f);
    assert.deepStrictEqual(b.map(r => r.i), [1, 2, 3]);
    assert.strictEqual(b[0], a[0]); // the lines read before are not parsed again
    assert.strictEqual(a.length, 2);
    fs.appendFileSync(f, 'x"}\n' + line(5));
    assert.deepStrictEqual(cachedRecords(f).map(r => r.i), [1, 2, 3, 4, 5]);
    // Rewritten with other content, and longer: read whole.
    fs.writeFileSync(f, line(7, 81) + line(8) + line(9) + line(10) + line(11) + line(12));
    assert.deepStrictEqual(cachedRecords(f).map(r => r.i), [7, 8, 9, 10, 11, 12]);
    // Cut short.
    fs.writeFileSync(f, line(20));
    assert.deepStrictEqual(cachedRecords(f).map(r => r.i), [20]);
    // A last line without its line end counts once it is whole; `keep` filters.
    fs.writeFileSync(f, line(1) + JSON.stringify({ i: 2 }));
    assert.deepStrictEqual(cachedRecords(f).map(r => r.i), [1, 2]);
    fs.appendFileSync(f, '\n' + line(3));
    assert.deepStrictEqual(cachedRecords(f).map(r => r.i), [1, 2, 3]);
    forgetRecords(f);
    assert.deepStrictEqual(cachedRecords(f, r => r.i !== 2).map(r => r.i), [1, 3]);
  } finally { forgetRecords(f); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the recent part stops early when its turns are big', () => {
  const { recentStart } = require('../src/server/sessionView');
  const big = 'x'.repeat(300000), msgs = [];
  for (let t = 0; t < 60; t++) {
    msgs.push({ type: 'user', message: { content: 'question ' + t } });
    for (let j = 0; j < 4; j++) msgs.push({ type: 'assistant', message: { content: [{ type: 'text', text: t >= 50 ? big : 'ok' }] } });
  }
  const k = recentStart(msgs);
  assert.ok(msgs.length - k < 6 * 5, 'fewer than six turns');
  assert.strictEqual(msgs[k].type, 'user');
  assert.ok(msgs.length - k >= 5, 'one turn at least');
});
