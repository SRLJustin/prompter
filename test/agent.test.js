'use strict';
// The built-in agent behind the API providers: its tools, transcripts, and a whole turn against a
// local stand-in for an OpenAI-compatible API.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createTools, globToRegExp } = require('../src/server/agent/tools');
const sessions = require('../src/server/agent/sessions');
const { fitContext } = require('../src/server/agent/turn');
const { normalizeUsage } = require('../src/server/agent/chat');
const { createProviders } = require('../src/server/providers');
const { createRuns } = require('../src/server/runs');

const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), `prompter-${name}-`));

test('glob patterns', () => {
  assert.ok(globToRegExp('src/**/*.js').test('src/a/b/c.js'));
  assert.ok(globToRegExp('src/**/*.js').test('src/c.js'));
  assert.ok(!globToRegExp('src/*.js').test('src/a/c.js'));
  assert.ok(globToRegExp('*.{js,ts}').test('x.ts'));
  assert.ok(!globToRegExp('*.js').test('x.jsx'));
});

test('tools: read, search and edit; permission modes decide what is refused', async () => {
  const cwd = tmp('tools'), outside = tmp('outside');
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, 'src', 'a.js'), 'const a = 1;\nconst b = 2;\n');
  fs.mkdirSync(path.join(cwd, 'node_modules'));
  fs.writeFileSync(path.join(cwd, 'node_modules', 'x.js'), 'const a = 1;');

  const plan = createTools({ cwd, mode: 'plan' });
  assert.match((await plan.run('Read', { file_path: 'src/a.js' })).text, /1\tconst a = 1;/);
  assert.strictEqual((await plan.run('Glob', { pattern: '**/*.js' })).text, 'src/a.js'); // node_modules skipped
  assert.match((await plan.run('Grep', { pattern: 'const b' })).text, /a\.js:2:const b = 2;/);
  assert.match((await plan.run('LS', {})).text, /src\//);
  let r = await plan.run('Write', { file_path: 'new.txt', content: 'x' });
  assert.ok(r.isError); assert.match(r.text, /Read only/);
  assert.ok(!fs.existsSync(path.join(cwd, 'new.txt')));

  const edit = createTools({ cwd, mode: 'acceptEdits' });
  r = await edit.run('Edit', { file_path: 'src/a.js', old_string: 'const a = 1;', new_string: 'const a = 10;' });
  assert.ok(!r.isError, r.text);
  assert.match(fs.readFileSync(path.join(cwd, 'src', 'a.js'), 'utf8'), /const a = 10;/);
  r = await edit.run('Edit', { file_path: 'src/a.js', old_string: 'const', new_string: 'let' });
  assert.match(r.text, /appears 2 times/);
  r = await edit.run('Edit', { file_path: 'src/a.js', old_string: 'nope', new_string: 'x' });
  assert.match(r.text, /not found/);
  r = await edit.run('Write', { file_path: path.join(outside, 'evil.txt'), content: 'x' });
  assert.ok(r.isError); assert.match(r.text, /outside the session folder/);
  r = await edit.run('Write', { file_path: '../escape.txt', content: 'x' });
  assert.ok(r.isError);
  // A symlink inside the folder must not lead a write out of it.
  if (process.platform !== 'win32') {
    fs.symlinkSync(outside, path.join(cwd, 'link'));
    r = await edit.run('Write', { file_path: 'link/evil.txt', content: 'x' });
    assert.ok(r.isError); assert.ok(!fs.existsSync(path.join(outside, 'evil.txt')));
  }
  // A link to a file that doesn't exist yet would be created outside the folder.
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(outside, 'later.txt'), path.join(cwd, 'dangling'));
    r = await edit.run('Write', { file_path: 'dangling', content: 'x' });
    assert.ok(r.isError); assert.ok(!fs.existsSync(path.join(outside, 'later.txt')));
  }
  fs.mkdirSync(path.join(cwd, '.git', 'hooks'), { recursive: true });
  r = await edit.run('Write', { file_path: '.git/hooks/pre-commit', content: '#!/bin/sh' });
  assert.ok(r.isError); assert.match(r.text, /\.git/);
  // Prompter's own data (API keys) is closed to every tool, in every mode.
  const secret = path.join(outside, 'secrets.json');
  fs.writeFileSync(secret, 'sk-leak');
  const fenced = createTools({ cwd, mode: 'bypassPermissions', deny: [outside] });
  r = await fenced.run('Read', { file_path: secret });
  assert.ok(r.isError); assert.ok(!r.text.includes('sk-leak'));
  assert.ok((await plan.run('Read', { file_path: '/proc/self/environ' })).isError);
  r = await edit.run('Bash', { command: 'echo hi' });
  assert.ok(r.isError); assert.match(r.text, /Full access/);
  assert.ok((await edit.run('constructor', {})).isError); // not an inherited key

  const full = createTools({ cwd, mode: 'bypassPermissions' });
  r = await full.run('Bash', { command: 'echo hi && exit 3' });
  assert.match(r.text, /hi/); assert.match(r.text, /Exit code 3/); assert.ok(r.isError);
  r = await full.run('Write', { file_path: path.join(outside, 'ok.txt'), content: 'x' });
  assert.ok(!r.isError);
  if (process.platform !== 'win32') {
    // A process left in the background must not hold the command open; long output keeps its end.
    const t0 = Date.now();
    r = await full.run('Bash', { command: 'setsid sleep 6 & echo started' });
    assert.match(r.text, /started/); assert.ok(Date.now() - t0 < 4000);
    r = await full.run('Bash', { command: 'seq 1 40000; echo THE_END' });
    assert.match(r.text, /THE_END$/); assert.match(r.text, /not shown/);
  }
});

test('transcripts: records map to API messages and to the chat view', () => {
  const dir = tmp('sess');
  const id = sessions.create(dir, { provider: 'x', cwd: '/w' });
  const f = sessions.fileFor(dir, id);
  sessions.append(f, sessions.msgRecord({ role: 'user', content: 'do it' }));
  sessions.append(f, sessions.msgRecord({ role: 'assistant', content: null, reasoning: 'hmm', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a"}' } }] }, { model: 'm1', usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0 } }));
  sessions.append(f, sessions.msgRecord({ role: 'tool', tool_call_id: 'c1', content: 'nope' }, { err: true }));
  const recs = sessions.readRecords(f);
  const api = sessions.apiMessages(recs);
  assert.deepStrictEqual(api.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.strictEqual(api[1].reasoning, undefined); // display only, never sent back
  const view = sessions.transcript(recs);
  assert.deepStrictEqual(view[1].message.content.map(b => b.type), ['thinking', 'tool_use']);
  assert.deepStrictEqual(view[1].message.content[1].input, { file_path: 'a' });
  assert.strictEqual(view[2].message.content[0].is_error, true);
  const meta = sessions.sessionMeta(f);
  assert.deepStrictEqual([meta.id, meta.cwd, meta.title, meta.model, meta.contextTokens], [id, '/w', 'do it', 'm1', 7]);
  assert.strictEqual(sessions.findSession(dir, '../' + id), null);
  // A fork that would end on unanswered tool calls drops them.
  // Calls a killed turn never answered are answered for the API, so the session stays usable.
  assert.deepStrictEqual(sessions.apiMessages(recs.slice(0, 3)).map(m => [m.role, m.tool_call_id || null]), [['user', null], ['assistant', null], ['tool', 'c1']]);
  const forked = sessions.fork(dir, f, { atUuid: recs[2].uuid });
  assert.strictEqual(sessions.readRecords(sessions.fileFor(dir, forked.sessionId)).filter(r => r.t === 'msg').length, 1);
  sessions.append(f, { t: 'title', title: 'Renamed' });
  assert.strictEqual(sessions.sessionMeta(f).title, 'Renamed');
});

test('old tool output is dropped first when the context is over budget', () => {
  const big = 'x'.repeat(5000);
  const msgs = [{ role: 'system', content: 's' }, { role: 'tool', tool_call_id: 'a', content: big }, ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'tool', tool_call_id: 't' + i, content: big }))];
  const out = fitContext(msgs.slice(), 30000);
  assert.match(out[1].content, /dropped/);
  assert.strictEqual(out[out.length - 1].content, big); // the newest stay
  assert.deepStrictEqual(normalizeUsage({ prompt_tokens: 30, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 10 } }), { input_tokens: 20, cache_read_input_tokens: 10, output_tokens: 3 });
});

// A stand-in API: the first request of a turn asks for tools, the next one answers in text.
function fakeApi(seen) {
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
      if (req.url.endsWith('/models')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'fake-1', context_length: 8000 }, { id: 'text-embedding-x' }] })); }
      const j = JSON.parse(b);
      // The request for a session name (providers/title.js): answered the untidy way some models do.
      if (/^Name this conversation/.test(j.messages[0].content)) {
        seen.titleAsk = j.messages[1].content;
        res.setHeader('content-type', 'text/event-stream');
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '<think>a name</think>\n**Title: "Edit a.txt greeting."**\n\nIt fits.' } }] }) + '\n\ndata: [DONE]\n\n');
        return res.end();
      }
      seen.push({ auth: req.headers.authorization, roles: j.messages.map(m => m.role), tools: (j.tools || []).length, system: j.messages[0].content });
      if (j.stream_options) { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'unknown field stream_options' } })); }
      res.setHeader('content-type', 'text/event-stream');
      const send = o => res.write('data: ' + JSON.stringify(o) + '\n\n');
      if (j.messages.at(-1).role === 'user') {
        send({ model: 'fake-1', choices: [{ delta: { reasoning_content: 'thinking' } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'Read', arguments: '{"file_' } }] } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'path":"a.txt"}' } }, { index: 1, id: 'c2', function: { name: 'Bash', arguments: '{"command":"echo hi"}' } }, { index: 2, id: 'c3', function: { name: 'Edit', arguments: JSON.stringify({ file_path: 'a.txt', old_string: 'world', new_string: 'there' }) } }] } }] });
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
      } else {
        send({ choices: [{ delta: { content: 'Done: ' } }] }); send({ choices: [{ delta: { content: 'edited.' } }] });
        send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 3 } });
      }
      res.write('data: [DONE]\n\n'); res.end();
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

test('a whole turn: stream, tool calls, transcript, resume; the key stays out of files and arguments', async () => {
  const dataDir = tmp('data'), work = tmp('work'), seen = [];
  fs.writeFileSync(path.join(work, 'a.txt'), 'hello\nworld\n');
  fs.writeFileSync(path.join(work, 'AGENTS.md'), 'Always be brief.');
  const srv = await fakeApi(seen);
  try {
    const store = { state: { modelStatus: {}, prefs: {}, pins: [] }, save() {}, setListFlag() {} };
    const reg = createProviders({ dataDir, store });
    assert.deepStrictEqual(reg.enabled().map(p => p.id), ['claude']); // everything else is off until turned on
    reg.config.set('deepseek', { enabled: true, baseUrl: `http://127.0.0.1:${srv.address().port}/v1` });
    reg.config.setKey('deepseek', 'sk-test-secret');
    assert.strictEqual(fs.statSync(path.join(dataDir, 'secrets.json')).mode & 0o777, process.platform === 'win32' ? fs.statSync(path.join(dataDir, 'secrets.json')).mode & 0o777 : 0o600);
    const p = reg.get('deepseek');
    assert.deepStrictEqual((await p.listModels()).models.map(m => m.id), ['fake-1']); // embeddings are not chat models
    assert.strictEqual((await p.status(true)).ok, true);

    const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: id => reg.get(id) });
    await assert.rejects(() => p.buildTurn({ text: 'x', cwd: work, model: '--evil' }), /bad model/);
    await assert.rejects(() => p.buildTurn({ text: 'x', cwd: work, model: 'fake-1', permissionMode: 'dontAsk' }), /permission mode/);
    const spec = await p.buildTurn({ text: 'edit a.txt', cwd: work, model: 'fake-1', appendSystemPrompt: 'Sign off with OK.' }, {});
    // The key goes to the turn process on stdin only: not in its arguments, its environment or the preview.
    assert.ok(!spec.command.args.join(' ').includes('sk-test-secret') && !spec.displayArgs.join(' ').includes('sk-test-secret') && !JSON.stringify(spec.env).includes('sk-test-secret'));
    assert.strictEqual(JSON.parse(spec.input).apiKey, 'sk-test-secret');
    const r = await runs.wait(runs.start(p, { cwd: work }, spec));
    // Counter events (exact output tokens per request, and tool input as it is written) come along too.
    assert.deepStrictEqual(r.events.filter(e => e.kind === 'usage').map(e => e.output), [5, 3]);
    assert.ok(r.events.some(e => e.kind === 'tick' && e.chars > 0));
    const types = r.events.filter(e => e.kind !== 'usage' && e.kind !== 'tick').map(e => e.type + (e.kind ? ':' + e.kind : ''));
    assert.deepStrictEqual(types, ['init', 'delta:start', 'delta:thinking', 'assistant', 'user', 'user', 'user', 'delta:start', 'delta:text', 'delta:text', 'assistant', 'result', 'end']);
    const results = r.events.filter(e => e.type === 'user').map(e => e.message.content[0]);
    assert.match(results[0].content, /hello/);
    assert.ok(results[1].is_error); assert.match(results[1].content, /Full access/); // Bash is refused in the default mode
    assert.match(results[2].content, /Edited/);
    assert.strictEqual(fs.readFileSync(path.join(work, 'a.txt'), 'utf8'), 'hello\nthere\n');
    const result = r.events.find(e => e.type === 'result');
    assert.deepStrictEqual([result.isError, result.result], [false, 'Done: edited.']);
    assert.strictEqual(seen[0].auth, 'Bearer sk-test-secret');
    assert.match(seen[0].system, /Always be brief\./); assert.match(seen[0].system, /Sign off with OK\./);
    assert.strictEqual(seen.filter(s => s.roles.at(-1) === 'user').length, 2); // retried once without stream_options

    const sid = r.sessionId;
    assert.strictEqual(reg.forSession(sid).id, 'deepseek');
    const t = p.transcript(p.findSession(sid));
    assert.deepStrictEqual(t.messages.map(m => m.type), ['user', 'assistant', 'user', 'user', 'user', 'assistant']);
    assert.strictEqual(p.listSessions(10)[0].title, 'edit a.txt');
    // Then the model's own name for the session replaces the first message, until the user renames it.
    for (let i = 0; i < 200 && p.listSessions(10)[0].title === 'edit a.txt'; i++) await new Promise(r => setTimeout(r, 25));
    assert.strictEqual(p.listSessions(10)[0].title, 'Edit a.txt greeting');
    assert.match(seen.titleAsk, /First message:\nedit a\.txt/); assert.match(seen.titleAsk, /Done: edited\./);

    // The next turn of the session sends the history back, and keeps the extra instructions.
    seen.length = 0;
    const r2 = await runs.wait(runs.start(p, { cwd: work, sessionId: sid }, await p.buildTurn({ text: 'again', cwd: work, model: 'fake-1', sessionId: sid }, {})));
    assert.strictEqual(r2.sessionId, sid);
    assert.deepStrictEqual(seen[0].roles.slice(0, 8), ['system', 'user', 'assistant', 'tool', 'tool', 'tool', 'assistant', 'user']);
    assert.match(seen[0].system, /Sign off with OK\./);
    p.renameSession(p.findSession(sid), sid, 'Mine');
    assert.strictEqual(p.listSessions(10)[0].title, 'Mine');
    // Turned off in Settings: a new session keeps the first message, and no naming request is sent.
    store.state.prefs.autoTitle = false; seen.titleAsk = null;
    const r3 = await runs.wait(runs.start(p, { cwd: work }, await p.buildTurn({ text: 'edit a.txt', cwd: work, model: 'fake-1' }, {})));
    await new Promise(r => setTimeout(r, 150));
    assert.strictEqual(p.sessionMeta(p.findSession(r3.sessionId)).title, 'edit a.txt');
    assert.strictEqual(seen.titleAsk, null);
    store.state.prefs.autoTitle = true;

    // Without a key the provider says so instead of calling the API.
    reg.config.setKey('deepseek', null);
    await assert.rejects(() => p.buildTurn({ text: 'x', cwd: work, model: 'fake-1' }), /No API key/);
  } finally { srv.close(); }
});
