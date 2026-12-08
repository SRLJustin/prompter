'use strict';
// The on-device model (src/server/ondevice): the checks on what the model answers, the download
// (size and checksum, carrying on a broken one), turning it on and off, the process that is
// started on demand and stopped when idle, and how providers and routes use it. No test here
// downloads anything or runs a real model: the runtime is a small stand-in script.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const tasks = require('../src/server/ondevice/tasks');
const { download } = require('../src/server/ondevice/fetch');
const { createServer } = require('../src/server/ondevice/server');
const { createOnDevice } = require('../src/server/ondevice');
const { RUNTIME, MODEL, MODELS, runtimeFor } = require('../src/server/ondevice/catalog');
const { lastExchange } = require('../src/server/routes');

const tmp = n => fs.mkdtempSync(path.join(os.tmpdir(), `prompter-od-${n}-`));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

test('the catalog: https addresses, a size and a SHA-256 for every download, within the size limit', () => {
  assert.strictEqual(MODELS[0], MODEL); // the smallest is the one used until another is chosen
  assert.strictEqual(new Set(MODELS.map(m => m.id)).size, MODELS.length);
  assert.ok(MODEL.code !== false && MODELS.some(m => m.code === false)); // the default completes code; the general ones do not
  for (const m of MODELS) { assert.ok(m.memory >= m.size); assert.ok(m.name && m.file.endsWith('.gguf')); }
  const all = [...MODELS, ...Object.keys(RUNTIME.assets).map(k => runtimeFor(...k.split('-')))];
  for (const a of all) { assert.match(a.url, /^https:\/\/(github\.com|huggingface\.co)\//); assert.match(a.sha256, /^[0-9a-f]{64}$/); assert.ok(a.size > 1e6); }
  assert.strictEqual(runtimeFor('sunos', 'x64'), null);
  // "Under 1 GB on disk": the model and the largest runtime archive together stay far below.
  assert.ok(MODEL.size + Math.max(...Object.values(RUNTIME.assets).map(a => a.size)) < 500e6);
});

test('a name is a short label; an answer to the message is not a name', () => {
  assert.strictEqual(tasks.titleFrom('CSV export button'), 'CSV export button');
  // A name about messages is a name; a word of the message in another form ("editing" for "edit") is the message's.
  assert.strictEqual(tasks.titleFrom('Sending message editing', 'when something is marked as sending now and its queued there is no way to undo, cancel or edit the message'), 'Sending message editing');
  assert.strictEqual(tasks.titleFrom('Queued message', 'cancel it just like any other queued message'), 'Queued message');
  assert.strictEqual(tasks.titleFrom('**Title: "Nightly Postgres backup."**\nmore'), 'Nightly Postgres backup');
  assert.strictEqual(tasks.titleFrom('What can I help you with today?'), null);
  assert.strictEqual(tasks.titleFrom('Sure, here is a script that renames all of them'), null);
  // Cut to five words, and not in the middle of a phrase.
  assert.strictEqual(tasks.titleFrom('Z:/ network drive slow over Wireguard'), 'Z:/ network drive slow');
  assert.strictEqual(tasks.titleFrom('Yes'), null);
  // Not a list, not a word twice, and about the message it names.
  assert.strictEqual(tasks.titleFrom('Grey Cat, fluffy, fluffy'), null);
  assert.strictEqual(tasks.titleFrom('Grey cat names: Purr, Whiskers, P'), 'Grey cat names');
  assert.strictEqual(tasks.titleFrom('Snowdrops fall,', 'write a haiku about autumn'), null);
  assert.strictEqual(tasks.titleFrom('Autumn haiku', 'write a haiku about autumn'), 'Autumn haiku');
  // Made up from the examples, not from the message: more words of its own than of the message's.
  assert.strictEqual(tasks.titleFrom('Robotic billing analytics', 'user reports this issue with the roelite billing/paypal'), null);
  // Words that say nothing are left out, and a name is no wider than the sidebar shows.
  assert.strictEqual(tasks.titleFrom('BoostPotion boost issue', 'BoostPotion does not boost while a weapon is equipped'), 'BoostPotion boost');
  assert.strictEqual(tasks.titleFrom('Payment issue', 'the payment page is broken'), null);
  assert.ok(tasks.titleFrom('Latest roelite update broke install today', 'the latest roelite update broke my install today').length <= 28);
  // The model is shown the message's own words: no pasted blocks, a path as the thing it names.
  assert.strictEqual(tasks.titleInput('fix @plugins/osrs/autocombat/src/main/java/handlers/BoostPotionHandler.java <pasted_content id="a1">\nlots of log\n</pasted_content> see https://example.com/a/b?c=1'), 'fix BoostPotionHandler see example.com');
  assert.strictEqual(tasks.titleInput('users report that @community-plugins/ocsalvage/ drops bottles'), 'users report that ocsalvage drops bottles');
  // The first usable answer is the name; the later tries show only how the message begins.
  assert.strictEqual(tasks.bestTitle(['Agent response', 'Agent screenshot examples'], 'after selecting an option i cant see any response from the agent, i just screenshot an example'), 'Agent response');
  const long = 'investigate this native guard alert and tell me if its a false positive, and fix the managers if required because users are complaining';
  assert.ok(tasks.titleRequest(long, 0).messages.at(-1).content.includes('complaining'));
  assert.ok(!tasks.titleRequest(long, 2).messages.at(-1).content.includes('complaining'));
  // A message too short to have a topic is not named from itself.
  assert.strictEqual(tasks.nameable('fix it'), false);
  assert.strictEqual(tasks.nameable('merge the pr on prompter'), true);
  assert.strictEqual(tasks.titleFrom(''), null);
  const req = tasks.titleRequest('x'.repeat(5000));
  assert.ok(req.messages.at(-1).content.length < 600 && req.max_tokens <= 16);
});

test('a suggested message is one short line in the user\'s voice', () => {
  assert.strictEqual(tasks.suggestionFrom('"run the tests."'), 'run the tests');
  assert.strictEqual(tasks.suggestionFrom('**Pewter**'), 'Pewter');
  assert.strictEqual(tasks.suggestionFrom('implementing a mutex and semaphore'), null);
  // Not words lifted from the reply, and not asking again for what was just done.
  const done = { user: 'release it', assistant: 'It is tagged, published and marked Latest on GitHub. Committed and pushed to main.' };
  assert.strictEqual(tasks.suggestionFrom('tagged, published and marked Latest on GitHub', done), null);
  assert.strictEqual(tasks.suggestionFrom('push it', done), null);
  assert.strictEqual(tasks.suggestionFrom('push it', { user: 'fix it', assistant: 'Fixed and committed. It is not pushed yet.' }), 'push it');
  assert.strictEqual(tasks.suggestionFrom('what should we work on next', done), 'what should we work on next');
  assert.strictEqual(tasks.suggestionFrom('pin node-pty to 1.0.0\nand more'), 'pin node-pty to 1.0.0');
  assert.strictEqual(tasks.suggestionFrom('I can add a rebuild step to CI'), null);
  assert.strictEqual(tasks.suggestionFrom('CUBIC and BBR are congestion control algorithms.'), null);
  assert.strictEqual(tasks.suggestionFrom('word '.repeat(30)), null);
  assert.strictEqual(tasks.suggestionFrom(null), null);
  // The end of a long reply is what the model sees: that is where the open question is.
  const req = tasks.suggestRequest({ user: 'u', assistant: 'start ' + 'x'.repeat(3000) + ' Which one do you want?' });
  assert.ok(req.messages.at(-1).content.endsWith('Which one do you want?') && !req.messages.at(-1).content.includes('start '));
});

test('a completion stops at a blank line, drops a stray code fence and what the file already has', () => {
  assert.strictEqual(tasks.completionFrom('return a + b;\n}\n```\nmore'), 'return a + b;\n}');
  assert.strictEqual(tasks.completionFrom('x = 1\n\ny = 2'), 'x = 1');
  assert.strictEqual(tasks.completionFrom('if (x) {\n    return 1;\n  }\n}', { suffix: '\n}\n\nmodule.exports' }), 'if (x) {\n    return 1;\n  }');
  assert.strictEqual(tasks.completionFrom('return 1;', { suffix: '  return 1;\n}' }), null);
  assert.strictEqual(tasks.completionFrom('  \n'), null);
  const req = tasks.infillRequest({ prefix: 'p'.repeat(20000), suffix: 's'.repeat(20000) });
  assert.ok(req.input_prefix.length <= 4000 && req.input_suffix.length <= 1000);
});

test('the last exchange of a chat: the final reply and the message it answered', () => {
  const u = t => ({ type: 'user', message: { content: t } }), a = c => ({ type: 'assistant', message: { content: c } });
  assert.deepStrictEqual(lastExchange([u('one'), a('r1'), u('two'), a([{ type: 'text', text: 'looking' }, { type: 'tool_use' }]), u([{ type: 'tool_result' }]), a([{ type: 'text', text: 'done' }])]), { user: 'two', assistant: 'done' });
  assert.strictEqual(lastExchange([u('one'), a('r1'), u('two')]), null);
  assert.strictEqual(lastExchange([]), null);
});

// A download server in memory: answers a Range request with the rest of the body when `ranges`.
function fakeRequest(body, { ranges = true, calls = [] } = {}) {
  return async (url, headers) => {
    calls.push(headers.Range || null);
    const m = /bytes=(\d+)-/.exec(headers.Range || '');
    const from = m && ranges ? Number(m[1]) : 0;
    const res = Readable.from([body.subarray(from)]);
    res.statusCode = m && ranges ? 206 : 200;
    return res;
  };
}

test('a download is kept only when its size and checksum match; a broken one is carried on', async () => {
  const dir = tmp('dl'), body = crypto.randomBytes(50000), dest = path.join(dir, 'f.bin');
  const seen = [];
  await download({ url: 'https://x/f', dest, size: body.length, sha256: sha(body), request: fakeRequest(body), onProgress: n => seen.push(n) });
  assert.ok(fs.readFileSync(dest).equals(body)); assert.strictEqual(seen.at(-1), body.length);
  // A wrong sum: nothing is left behind.
  const bad = path.join(dir, 'bad.bin');
  await assert.rejects(download({ url: 'https://x/f', dest: bad, size: body.length, sha256: sha(Buffer.from('other')), request: fakeRequest(body) }), /checksum/);
  assert.ok(!fs.existsSync(bad) && !fs.existsSync(bad + '.part'));
  // A larger file than the catalog says is refused.
  await assert.rejects(download({ url: 'https://x/f', dest: bad, size: 100, sha256: sha(body), request: fakeRequest(body) }), /larger|checksum/);
  // The first 20000 bytes are there from an earlier try: only the rest is asked for.
  const part = path.join(dir, 'p.bin'), calls = [];
  fs.writeFileSync(part + '.part', body.subarray(0, 20000));
  await download({ url: 'https://x/f', dest: part, size: body.length, sha256: sha(body), request: fakeRequest(body, { calls }) });
  assert.deepStrictEqual(calls, ['bytes=20000-']); assert.ok(fs.readFileSync(part).equals(body));
  // A server without partial answers: from the start.
  const whole = path.join(dir, 'w.bin'), calls2 = [];
  fs.writeFileSync(whole + '.part', body.subarray(0, 20000));
  await download({ url: 'https://x/f', dest: whole, size: body.length, sha256: sha(body), request: fakeRequest(body, { ranges: false, calls: calls2 }) });
  assert.deepStrictEqual(calls2, ['bytes=20000-', null]); assert.ok(fs.readFileSync(whole).equals(body));
  // Only https.
  await assert.rejects(download({ url: 'http://x/f', dest: path.join(dir, 'h.bin'), size: 1, sha256: sha(body) }), /https/);
});

// A stand-in for the model server: one request at a time, a fixed answer per path.
function fakeServer(log = []) {
  let up = false;
  return {
    log, loaded: () => up, stop() { up = false; }, close() { up = false; },
    async request(p, body) {
      up = true; log.push(p);
      if (p === '/infill') return { content: 'return 1;\n```' };
      const sys = body.messages[0].content;
      return { choices: [{ message: { content: /label/.test(sys) ? 'Flaky login test' : 'run the tests' } }] };
    },
  };
}
const fakeCatalog = dir => {
  const model = Buffer.from('model-bytes'), archive = Buffer.from('archive-bytes');
  return {
    catalog: { runtime: { id: 't1', file: 'rt.tar.gz', url: 'https://x/rt', size: archive.length, sha256: sha(archive) }, model: { ...MODEL, file: 'm.gguf', url: 'https://x/m', size: model.length, sha256: sha(model) } },
    fetch: {
      download: o => download({ ...o, request: fakeRequest(o.url.endsWith('/rt') ? archive : model) }),
      async extract(_a, to) { fs.mkdirSync(path.join(to, 'llama'), { recursive: true }); fs.writeFileSync(path.join(to, 'llama', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'), ''); },
    },
  };
};

test('off until turned on; turning it on installs it, and each job can be switched off', async () => {
  const dataDir = tmp('on'), prefs = {}, server = fakeServer();
  let saves = 0;
  const od = createOnDevice({ dataDir, prefs: () => prefs, save: () => { saves++; }, server, ...fakeCatalog(dataDir) });
  assert.deepStrictEqual([od.status().state, od.status().enabled, od.status().asked, od.ready('names')], ['off', false, false, false]);
  assert.strictEqual(await od.title('fix the flaky login test'), null); // off: nothing is asked
  assert.deepStrictEqual(server.log, []);
  // "Not now" on the offer: remembered, still off.
  assert.strictEqual(od.set({ asked: true }).asked, true);
  assert.strictEqual(od.set({ enabled: true }).state, 'installing');
  assert.strictEqual(od.ready(), false);
  await od._job().promise;
  const st = od.status();
  assert.deepStrictEqual([st.state, st.installed, st.error, prefs.onDevice.enabled], ['ready', true, null, true]);
  assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'ondevice')).sort(), ['m.gguf', 'runtime-t1']); // the archive is gone
  assert.ok(saves > 0);
  assert.strictEqual(await od.title('fix the flaky login test'), 'Flaky login test');
  assert.strictEqual(await od.suggest({ user: 'fix it', assistant: 'Fixed. I did not run the tests.' }), 'run the tests');
  assert.strictEqual(await od.complete({ prefix: 'function f() {\n  ', suffix: '\n}' }), 'return 1;');
  assert.strictEqual(await od.suggest({ user: 'x', assistant: '' }), null);
  od.set({ names: false });
  assert.strictEqual(await od.title('another'), null);
  assert.strictEqual(od.ready('replies'), true);
  // Off: the model is stopped, the files stay; on again needs no download.
  assert.strictEqual(server.loaded(), true);
  assert.deepStrictEqual([od.set({ enabled: false }).state, server.loaded()], ['off', false]);
  assert.strictEqual(od.set({ enabled: true }).state, 'ready');
  // Delete files.
  const gone = await od.remove();
  assert.deepStrictEqual([gone.state, gone.installed, gone.enabled, fs.existsSync(path.join(dataDir, 'ondevice'))], ['off', false, false, false]);
});

test('another model can be chosen: it is downloaded in place of the one before, and says what it takes', async () => {
  const dataDir = tmp('pick'), prefs = {}, c = fakeCatalog(dataDir), server = fakeServer();
  const big = Buffer.from('a-bigger-model');
  const models = [c.catalog.model, { ...MODEL, id: 'big', name: 'Big', note: 'Better', code: false, file: 'big.gguf', url: 'https://x/big', size: big.length, sha256: sha(big), memory: 99 }, { ...MODEL, id: 'huge', name: 'Huge', file: 'huge.gguf', gpuOnly: true }];
  const net = { ...c.fetch, download: o => (o.url.endsWith('/big') ? download({ ...o, request: fakeRequest(big) }) : c.fetch.download(o)) };
  const od = createOnDevice({ dataDir, prefs: () => prefs, save() {}, server, catalog: { runtime: c.catalog.runtime, models }, fetch: net });
  // The one that needs a graphics processor is not offered on a runtime without one.
  assert.deepStrictEqual(od.status().models.map(m => [m.id, m.selected]), [[MODEL.id, true], ['big', false]]);
  // What it takes: the download (with the runtime, not here yet), what stays on disk, and the memory (on the processor here: no graphics build).
  { const m = od.status().models[1], rt = c.catalog.runtime; assert.deepStrictEqual([m.downloadBytes, m.unpackedBytes, m.memoryBytes, m.note, od.status().gpu], [big.length + rt.size, big.length + rt.size * 2, 99, 'Better', false]); }
  // Chosen while it is off: nothing is downloaded yet.
  assert.strictEqual(od.set({ model: 'big' }).model.id, 'big');
  assert.strictEqual(od._job(), null);
  assert.strictEqual(od.status().downloadBytes, c.catalog.runtime.size + big.length);
  od.set({ enabled: true }); await od._job().promise;
  assert.deepStrictEqual([od.status().state, fs.readdirSync(path.join(dataDir, 'ondevice')).sort()], ['ready', ['big.gguf', 'runtime-t1']]);
  // A general model: names and replies, no code completion.
  assert.deepStrictEqual([od.ready('names'), od.ready('code'), od.status().model.code, await od.complete({ prefix: 'function f() {\n  ', suffix: '\n}' })], [true, false, false, null]);
  // Back to the first while it is on: that one is downloaded, and the other file goes.
  od.set({ model: MODEL.id });
  assert.strictEqual(od.status().state, 'installing');
  await od._job().promise;
  assert.deepStrictEqual([od.status().state, od.status().model.id, fs.readdirSync(path.join(dataDir, 'ondevice')).sort()], ['ready', MODEL.id, ['m.gguf', 'runtime-t1']]);
  assert.throws(() => od.set({ model: 'huge' }), /not one of the choices/);
  assert.throws(() => od.set({ model: 'nope' }), /not one of the choices/);
  // The choice is kept for the next start.
  od.set({ model: 'big' }); await od._job().promise;
  const next = createOnDevice({ dataDir, prefs: () => prefs, save() {}, server: fakeServer(), catalog: { runtime: c.catalog.runtime, models }, fetch: net });
  assert.deepStrictEqual([next.status().model.id, next.status().state], ['big', 'ready']);
});

test('a failed download is reported and can be retried; an unfinished one is carried on at the next start', async () => {
  const dataDir = tmp('fail'), prefs = {}, c = fakeCatalog(dataDir);
  let fail = true;
  const net = { ...c.fetch, download: o => (fail ? Promise.reject(new Error('the download stalled')) : c.fetch.download(o)) };
  const od = createOnDevice({ dataDir, prefs: () => prefs, save() {}, server: fakeServer(), catalog: c.catalog, fetch: net });
  od.set({ enabled: true }); await od._job().promise;
  assert.deepStrictEqual([od.status().state, od.status().error], ['error', 'the download stalled']);
  assert.strictEqual(await od.title('x y z'), null);
  // The next Prompter finds it turned on and not installed: it installs without being asked.
  fail = false;
  const next = createOnDevice({ dataDir, prefs: () => prefs, save() {}, server: fakeServer(), catalog: c.catalog, fetch: net });
  assert.strictEqual(next.status().state, 'installing');
  await next._job().promise;
  assert.strictEqual(next.status().state, 'ready');
  // No runtime for this kind of computer: it cannot be turned on.
  const none = createOnDevice({ dataDir: tmp('none'), prefs: () => ({}), save() {}, server: fakeServer(), catalog: { runtime: null, model: c.catalog.model } });
  assert.strictEqual(none.status().state, 'unsupported');
  assert.throws(() => none.set({ enabled: true }), /no on-device model/i);
});

// The process: a script that behaves like llama-server as far as Prompter uses it.
const FAKE = `#!/usr/bin/env node
const http = require('http'), fs = require('fs');
const a = process.argv.slice(2), host = a[a.indexOf('--host') + 1], port = a.includes('--port') ? Number(a[a.indexOf('--port') + 1]) : null;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: a, tools: process.env.LLAMA_ARG_TOOLS || null, key: !!process.env.LLAMA_API_KEY }) + '\\n');
const s = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.headers.authorization !== 'Bearer ' + process.env.LLAMA_API_KEY) { res.statusCode = 401; return res.end('{}'); }
  let b = ''; req.on('data', c => { b += c; }); req.on('end', () => res.end(JSON.stringify({ echo: JSON.parse(b), pid: process.pid })));
});
if (port) s.listen(port, host); else s.listen(host);
`;

test('the model process: started by the first request, reused, stopped when idle, reachable only with its key', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('srv'), bin = path.join(dir, 'llama-server'), log = path.join(dir, 'log');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  process.env.FAKE_LOG = log; process.env.LLAMA_ARG_TOOLS = 'all';
  const sv = createServer({ dir, bin: () => bin, model: () => '/m.gguf', context: 2048, gpu: false, idleMs: 150 });
  try {
    assert.strictEqual(sv.loaded(), false);
    const [r1, r2] = await Promise.all([sv.request('/v1/chat/completions', { n: 1 }), sv.request('/infill', { n: 2 })]);
    assert.deepStrictEqual([r1.echo, r2.echo], [{ n: 1 }, { n: 2 }]);
    assert.strictEqual(r1.pid, r2.pid); assert.strictEqual(sv.loaded(), true);
    const started = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.strictEqual(started.length, 1);
    // No tools, no chat page, this computer only; none of the user's LLAMA_* settings reach it.
    assert.deepStrictEqual([started[0].tools, started[0].key], [null, true]);
    const args = started[0].args;
    assert.ok(args.includes('--no-ui') && !args.includes('--tools') && !args.some(x => /^0\.0\.0\.0$|^::$/.test(x)));
    // Small: a 2048-token context, none of the server's own caches, a few threads, and a server
    // nobody talks to any more unloads the model by itself.
    const val = k => args[args.indexOf(k) + 1];
    assert.deepStrictEqual([val('-c'), val('-b'), val('--cache-ram'), val('--ctx-checkpoints'), val('--parallel')], ['2048', '512', '0', '0', '1']);
    assert.ok(Number(val('-t')) >= 1 && Number(val('-t')) <= 4 && args.includes('--sleep-idle-seconds'));
    assert.ok(args[args.indexOf('--host') + 1].endsWith('.sock') || args[args.indexOf('--host') + 1] === '127.0.0.1');
    assert.ok(!args.join(' ').includes('Bearer') && !args.includes('--api-key')); // the key is not on the command line
    assert.strictEqual(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8'), String(r1.pid));
    // Idle: it stops by itself, and the next request starts a new one.
    await new Promise(r => setTimeout(r, 400));
    assert.strictEqual(sv.loaded(), false);
    assert.throws(() => process.kill(r1.pid, 0));
    assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f === 'server.pid' || f === 'llm.sock'), []); // nothing left lying around
    // A request given up before its turn does not start the model.
    const gone = new AbortController(); gone.abort();
    await assert.rejects(sv.request('/infill', {}, { signal: gone.signal }), /aborted/);
    assert.strictEqual(sv.loaded(), false);
    const r3 = await sv.request('/infill', { n: 3 });
    assert.notStrictEqual(r3.pid, r1.pid);
    sv.close();
    await new Promise(r => setTimeout(r, 100));
    assert.throws(() => process.kill(r3.pid, 0));
    await assert.rejects(sv.request('/infill', {}), /closed/);
  } finally { sv.close(); delete process.env.FAKE_LOG; delete process.env.LLAMA_ARG_TOOLS; }
});

test('a provider asked for a name asks the on-device model first, and its own model only when that gives nothing', async () => {
  const { createProviders } = require('../src/server/providers');
  const sessions = require('../src/server/agent/sessions');
  const dataDir = tmp('prov');
  const store = { state: { modelStatus: {}, prefs: {}, pins: [], providers: { ollama: { enabled: true } } }, save() {}, setListFlag() {} };
  const p = createProviders({ dataDir, store }).get('ollama');
  const dir = sessions.sessionsDir(dataDir, 'ollama');
  const id = sessions.create(dir, { provider: 'ollama', cwd: '/w' }), f = sessions.fileFor(dir, id);
  sessions.append(f, sessions.msgRecord({ role: 'user', content: 'please fix the flaky login test' }));
  sessions.append(f, sessions.msgRecord({ role: 'assistant', content: 'Fixed.' }, { model: 'm1' }));
  const asked = [];
  await p.autoTitle(f, id, { name: async q => { asked.push(q); return 'Flaky login test'; } });
  assert.deepStrictEqual(asked, ['please fix the flaky login test']);
  assert.strictEqual(p.sessionMeta(f).title, 'Flaky login test');
  // Named now: not asked again.
  await p.autoTitle(f, id, { name: async q => { asked.push(q); return 'Other'; } });
  assert.strictEqual(asked.length, 1);
});

test('the model process ends with Prompter, also when Prompter is killed', { skip: process.platform === 'win32' }, async () => {
  const { spawn } = require('child_process');
  const dir = tmp('orphan'), bin = path.join(dir, 'llama-server'), log = path.join(dir, 'log');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  // A stand-in for Prompter: starts the model, says its pid, then hangs.
  const parent = spawn(process.execPath, ['-e', `
    const { createServer } = require(${JSON.stringify(path.join(__dirname, '../src/server/ondevice/server'))});
    const sv = createServer({ dir: ${JSON.stringify(dir)}, bin: () => ${JSON.stringify(bin)}, model: () => '/m.gguf', idleMs: 600000 });
    sv.request('/infill', {}).then(r => { console.log(r.pid); setInterval(() => {}, 1000); });
  `], { env: { ...process.env, FAKE_LOG: log }, stdio: ['ignore', 'pipe', 'inherit'] });
  const pid = await new Promise((resolve, reject) => { let out = ''; parent.stdout.on('data', c => { out += c; if (out.includes('\n')) resolve(Number(out)); }); parent.on('exit', () => reject(new Error('the stand-in ended early'))); });
  assert.doesNotThrow(() => process.kill(pid, 0));
  parent.removeAllListeners('exit');
  parent.kill('SIGKILL'); // no chance to clean up
  let alive = true;
  for (let i = 0; i < 100 && alive; i++) { await new Promise(r => setTimeout(r, 50)); try { process.kill(pid, 0); } catch { alive = false; } }
  assert.strictEqual(alive, false, 'the model server outlived a killed Prompter');
  // What it left behind (a pid file) is cleared by the next start, and no other program is touched.
  fs.writeFileSync(path.join(dir, 'server.pid'), String(process.pid));
  createServer({ dir, bin: () => bin, model: () => '/m.gguf' }).close();
  assert.ok(!fs.existsSync(path.join(dir, 'server.pid')));
});

test('light on disk: only the server and its libraries are kept, and a download turned off midway is deleted', async () => {
  const dataDir = tmp('lean'), prefs = {}, c = fakeCatalog(dataDir);
  const extract = async (_a, to) => {
    const d = path.join(to, 'llama'); fs.mkdirSync(d, { recursive: true });
    for (const f of ['llama-server', 'llama-server.exe', 'libllama.dylib', 'libggml.so.1', 'ggml.dll', 'LICENSE', 'llama-cli', 'llama-bench', 'llama-connect']) fs.writeFileSync(path.join(d, f), 'x');
  };
  const od = createOnDevice({ dataDir, prefs: () => prefs, save() {}, server: fakeServer(), catalog: c.catalog, fetch: { ...c.fetch, extract } });
  od.set({ enabled: true }); await od._job().promise;
  assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'ondevice', 'runtime-t1', 'llama')).sort(), ['LICENSE', 'ggml.dll', 'libggml.so.1', 'libllama.dylib', 'llama-server', 'llama-server.exe']);
  // Another computer: the model download hangs, and the user turns the feature off again.
  const dir2 = tmp('half'), prefs2 = {};
  const hang = { ...c.fetch, download: o => (o.url.endsWith('/m') ? new Promise((_r, reject) => { fs.writeFileSync(o.dest + '.part', 'half'); o.signal.addEventListener('abort', () => reject(new Error('aborted'))); }) : c.fetch.download(o)) };
  const od2 = createOnDevice({ dataDir: dir2, prefs: () => prefs2, save() {}, server: fakeServer(), catalog: c.catalog, fetch: hang });
  od2.set({ enabled: true });
  for (let i = 0; i < 100 && od2.status().step !== 'model'; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(fs.existsSync(path.join(dir2, 'ondevice', 'm.gguf.part')));
  const j = od2._job().promise;
  assert.strictEqual(od2.set({ enabled: false }).enabled, false);
  await j; await new Promise(r => setTimeout(r, 20));
  assert.deepStrictEqual(fs.readdirSync(path.join(dir2, 'ondevice')), ['runtime-t1']); // the half file is gone, nothing is running
  assert.deepStrictEqual([od2.status().state, od2.status().error], ['off', null]);
});

test('code completion: a newer request cancels the one before it', async () => {
  const dataDir = tmp('code'), prefs = {}, c = fakeCatalog(dataDir);
  const seen = [];
  const server = { loaded: () => true, stop() {}, close() {}, request: (p, body, o = {}) => new Promise((resolve, reject) => {
    if (p !== '/infill') return resolve({ choices: [{ message: { content: 'x' } }] });
    seen.push(body.input_prefix);
    const t = setTimeout(() => resolve({ content: 'done(' + body.input_prefix + ');' }), 60);
    if (o.signal) o.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); });
  }) };
  const od = createOnDevice({ dataDir, prefs: () => prefs, save() {}, server, catalog: c.catalog, fetch: c.fetch });
  od.set({ enabled: true }); await od._job().promise;
  const [a, b, d] = await Promise.all([od.complete({ prefix: 'a', suffix: '' }), od.complete({ prefix: 'ab', suffix: '' }), od.complete({ prefix: 'abc', suffix: '' })]);
  assert.deepStrictEqual([a, b, d], [null, null, 'done(abc);']);
});
