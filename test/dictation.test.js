'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createDictationStream } = require('../src/web/dictation-stream');
const { createDictation, MODELS } = require('../src/server/dictation');

function fixture(t, overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-dictation-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = { state: { prefs: { onDevice: { model: 'chat' } } }, save() {} };
  const downloads = [];
  const fetch = async ({ dest, url, size, sha256 }) => {
    assert.equal(new URL(url).host, 'huggingface.co');
    assert.match(sha256, /^[a-f0-9]{64}$/);
    downloads.push(path.basename(dest));
    fs.writeFileSync(dest, '');
    fs.truncateSync(dest, size); // sparse stand-in for a verified download
  };
  const options = { dataDir, store, available: true, fetch, ...overrides };
  return { ...createDictation(options), options, downloads, store };
}

test('dictation waits for a choice, remembers it and reuses installed models offline', async t => {
  const { request, options, downloads, store } = fixture(t);
  const initial = await request('status');
  assert.deepEqual(initial.models.map(m => m.id), ['tiny', 'base', 'small']);
  assert.equal(initial.model, null);
  assert.ok(initial.models.every(m => !m.installed && m.size > 0));
  await assert.rejects(request('select', '../tiny'), /Unknown/);
  await assert.rejects(request('transcribe', 'a', new ArrayBuffer(4)), /Choose/);
  assert.deepEqual(downloads, []);
  assert.equal((await request('select', 'base')).model, 'base');
  const restarted = createDictation(options);
  assert.equal((await restarted.request('status')).model, 'base');
  await restarted.request('select', 'tiny');
  await restarted.request('select', 'base');
  assert.deepEqual(downloads, ['ggml-base.bin', 'ggml-tiny.bin']);
  assert.equal((await request('remove', 'tiny')).model, 'base');
  assert.equal((await request('remove', 'base')).model, null);
  assert.deepEqual(store.state.prefs.onDevice, { model: 'chat' });
});

test('failed, cancelled and partial downloads cannot displace the working model', async t => {
  const { request, options } = fixture(t);
  await request('select', 'tiny');
  const service = createDictation({ ...options, fetch: async o => {
    fs.writeFileSync(o.dest + '.part', 'partial');
    if (o.size === MODELS[1].size) throw new Error('checksum mismatch');
    o.onProgress(7);
    return new Promise((resolve, reject) => o.signal.addEventListener('abort', () => reject(o.signal.reason)));
  } });
  await assert.rejects(service.request('select', 'base'), /checksum/);
  const switching = service.request('select', 'small');
  const s = await service.request('status');
  assert.deepEqual(s.download, { model: 'small', done: 7 });
  assert.equal(s.model, 'tiny');
  await assert.rejects(service.request('remove', 'tiny'), /busy/);
  await service.request('cancel', 'small');
  assert.equal((await switching).model, 'tiny');
  assert.equal(fs.existsSync(path.join(options.dataDir, 'dictation', 'ggml-small.bin.part')), false);
  fs.truncateSync(path.join(options.dataDir, 'dictation', 'ggml-tiny.bin'), 2);
  assert.equal((await request('status')).model, null);
});

test('only valid PCM reaches the selected model and only its own recording can cancel it', async t => {
  const pcm = new ArrayBuffer(32);
  let finish, closed = false;
  const { request } = fixture(t, { open(file) {
    assert.equal(path.basename(file), 'ggml-tiny.bin');
    return {
      run(data) { assert.equal(data, pcm); return new Promise(resolve => { finish = resolve; }); },
      close() { closed = true; finish('late'); },
    };
  } });
  await request('select', 'tiny');
  for (const bad of [null, 'audio', new ArrayBuffer(0), new ArrayBuffer(3), new ArrayBuffer(10000000)]) {
    await assert.rejects(request('transcribe', 'a', bad), /Invalid/);
  }
  const busy = request('preview', 'a', pcm);
  await assert.rejects(request('preview', 'a', pcm), /busy/);
  await assert.rejects(request('transcribe', 'b', pcm), /busy/);
  await request('cancel', 'b');
  assert.equal(closed, false);
  await request('cancel', 'a');
  assert.equal(await busy, '');
  assert.equal(closed, true);
});

test('live previews reuse one local model until the final result or cancellation', async t => {
  let opens = 0, closes = 0;
  const { request } = fixture(t, { open() {
    opens++;
    return { run: async audio => audio.byteLength, close: () => closes++ };
  } });
  await request('select', 'tiny');
  assert.equal(await request('preview', 'a', new ArrayBuffer(10)), 10);
  assert.equal(await request('preview', 'a', new ArrayBuffer(20)), 20);
  await assert.rejects(request('select', 'base'), /busy/);
  assert.equal(await request('transcribe', 'a', new ArrayBuffer(30)), 30);
  assert.deepEqual([opens, closes], [1, 1]);
  await request('preview', 'b', new ArrayBuffer(20));
  await request('cancel', 'b');
  assert.deepEqual([opens, closes], [2, 2]);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
function stream(recognize) {
  const previews = [], results = [], errors = [];
  const live = createDictationStream({
    recognize, preview: text => previews.push(text), complete: text => results.push(text), fail: e => errors.push(e),
  });
  function feed(n, sample = 3000) {
    for (let i = 0; i < n; i++) live.push(new Int16Array(1600).fill(sample));
  }
  return { ...live, feed, previews, results, errors };
}

test('live text revises the open phrase and preserves completed phrases across pauses', async () => {
  const s = stream(async pcm => {
    const audio = new Int16Array(pcm);
    if (audio.includes(5000)) return 'then run it';
    return audio.length <= 12 * 1600 ? 'right' : 'write a test';
  });
  s.feed(12);
  await tick();
  assert.deepEqual(s.previews, ['right']);
  assert.deepEqual(s.results, []);
  s.feed(10);
  await tick();
  s.feed(20, 0);
  s.feed(12, 5000);
  await tick();
  s.finish();
  assert.deepEqual(s.previews, ['right', 'write a test', 'write a test then run it']);
  assert.deepEqual(s.results, ['write a test then run it']);
  assert.deepEqual(s.errors, []);
});

test('Done drains the unsent audio once when an earlier preview is still pending', async () => {
  const calls = [];
  let reply;
  const s = stream((pcm, final) => {
    calls.push([pcm.byteLength / 3200, final]);
    return new Promise(resolve => { reply = resolve; });
  });
  s.feed(42);
  s.finish();
  assert.deepEqual(calls, [[12, false]]);
  reply('one');
  await tick();
  assert.deepEqual(calls, [[12, false], [42, true]]);
  reply('one two');
  await tick();
  assert.deepEqual(s.results, ['one two']);
});

test('silence skips recognition and cancellation discards late previews', async () => {
  let calls = 0;
  const s = stream(async () => { calls++; return 'late'; });
  s.feed(250, 0);
  assert.equal(calls, 0);
  s.feed(14);
  s.cancel();
  await tick();
  assert.equal(calls, 1);
  assert.deepEqual([s.results, s.previews, s.errors], [[], [], []]);
});

test('continuous speech uses bounded windows and includes each block once in the final text', async () => {
  const lengths = [];
  const s = stream(async pcm => {
    lengths.push(pcm.byteLength / 3200);
    return String(lengths.at(-1));
  });
  s.feed(400);
  s.finish();
  await tick();
  assert.deepEqual(lengths, [12, 180, 180, 40]);
  assert.deepEqual(s.results, ['180 180 40']);
});
