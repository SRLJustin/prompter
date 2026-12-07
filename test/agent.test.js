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
const { fitContext, runTurn, allowedByRule } = require('../src/server/agent/turn');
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
  // No shell in Read only; the refusal names the mode that has one.
  r = await plan.run('Bash', { command: 'echo hi' });
  assert.ok(r.isError); assert.match(r.text, /Edit files/); assert.doesNotMatch(r.text, /Full access/);
  // Edit files runs commands, in the session folder, and their output comes back.
  r = await edit.run('Bash', { command: 'echo hi && node -p "process.cwd()"' });
  assert.ok(!r.isError, r.text); assert.match(r.text, /^hi\r?\n/); assert.ok(r.text.includes(fs.realpathSync(cwd)), r.text);
  // ...while its file tools still keep to that folder.
  r = await edit.run('Write', { file_path: path.join(outside, 'after-shell.txt'), content: 'x' });
  assert.ok(r.isError); assert.match(r.text, /outside the session folder/); assert.ok(!fs.existsSync(path.join(outside, 'after-shell.txt')));
  // A turn another agent started (agent_run) has no shell in any mode.
  for (const mode of ['acceptEdits', 'bypassPermissions']) {
    r = await createTools({ cwd, mode, shell: false }).run('Bash', { command: 'echo hi' });
    assert.ok(r.isError); assert.match(r.text, /another agent started/);
  }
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
  // Last activity is the last request (here the tool result), not only the last reply.
  assert.strictEqual(meta.lastApiAt, recs[recs.length - 1].ts);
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
      if (req.url.endsWith('/models')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'fake-1', context_length: 8000, model_spec: { pricing: { input: { usd: 2, diem: 2 }, cache_input: { usd: 0.5 }, output: { usd: 10 } } } }, { id: 'text-embedding-x' }] })); }
      if (req.url.endsWith('/user/balance')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '12.50', granted_balance: '0.00', topped_up_balance: '12.50' }] })); }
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
    assert.deepStrictEqual((await p.usage(true)).limits, [{ label: 'Balance', amount: 12.5, currency: 'USD' }]); // what is left on the account

    const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: id => reg.get(id) });
    await assert.rejects(() => p.buildTurn({ text: 'x', cwd: work, model: '--evil' }), /bad model/);
    await assert.rejects(() => p.buildTurn({ text: 'x', cwd: work, model: 'fake-1', permissionMode: 'dontAsk' }), /permission mode/);
    const spec = await p.buildTurn({ text: 'edit a.txt', cwd: work, model: 'fake-1', appendSystemPrompt: 'Sign off with OK.' }, {});
    // The key goes to the turn process on stdin only: not in its arguments, its environment or the preview.
    assert.ok(!spec.command.args.join(' ').includes('sk-test-secret') && !spec.displayArgs.join(' ').includes('sk-test-secret') && !JSON.stringify(spec.env).includes('sk-test-secret'));
    assert.strictEqual(JSON.parse(spec.input).apiKey, 'sk-test-secret');
    // A turn started for another agent (agent_run) is built without a shell; the user's own has one.
    assert.strictEqual(JSON.parse(spec.input).noShell, false);
    assert.strictEqual(JSON.parse((await p.buildTurn({ text: 'x', cwd: work, model: 'fake-1' }, { noShell: true })).input).noShell, true);
    const r = await runs.wait(runs.start(p, { cwd: work }, spec));
    // Counter events (exact output tokens per request, and tool input as it is written) come along too.
    assert.deepStrictEqual(r.events.filter(e => e.kind === 'usage').map(e => e.output), [5, 3]);
    assert.ok(r.events.some(e => e.kind === 'tick' && e.chars > 0));
    const types = r.events.filter(e => e.kind !== 'usage' && e.kind !== 'tick').map(e => e.type + (e.kind ? ':' + e.kind : ''));
    assert.deepStrictEqual(types, ['init', 'delta:start', 'delta:thinking', 'assistant', 'user', 'user', 'user', 'delta:start', 'delta:text', 'delta:text', 'assistant', 'result', 'end']);
    const results = r.events.filter(e => e.type === 'user').map(e => e.message.content[0]);
    assert.match(results[0].content, /hello/);
    assert.ok(!results[1].is_error); assert.match(results[1].content, /^hi\s*$/); // Bash runs in the default mode (Edit files)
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
    // Cost: each reply at the prices the service's model list states, kept with the reply.
    assert.deepStrictEqual((await p.listModels({})).models.find(m => m.id === 'fake-1').pricing, { inputTokens: 2, outputTokens: 10, promptCacheReadTokens: 0.5, promptCacheWriteTokens: null });
    const h = p.findSession(r.sessionId), cost = p.sessionCost(h);
    const replies = sessions.readRecords(h).filter(x => x.t === 'msg' && x.m.role === 'assistant');
    assert.deepStrictEqual(replies.slice(0, 2).map(x => Math.round(x.cost * 1e8)), [7000, 9000]); // (10 in, 5 out) and (30 in, 3 out) at $2 / $10 per million
    assert.strictEqual(Math.round(cost.perReply[replies[0].uuid] * 1e8), 7000);
    assert.ok(Math.abs(cost.total - replies.reduce((n, x) => n + x.cost, 0)) < 1e-12 && cost.byModel['fake-1'].priced && !cost.unpriced.length);
    assert.strictEqual(p.transcript(h).cost.total, cost.total);
    // A service without prices in its list: the preset's table, by the time of the reply (DeepSeek
    // bills half outside its peak hours). A model nobody has a price for is named, not counted.
    const dsDir = sessions.sessionsDir(dataDir, 'deepseek'), old = sessions.create(dsDir, { provider: 'deepseek', cwd: work }), oldFile = sessions.fileFor(dsDir, old);
    const million = { input_tokens: 1e6, cache_read_input_tokens: 1e6, output_tokens: 1e6 };
    for (const [ts, model] of [[Date.UTC(2026, 11, 2, 2), 'deepseek-flash'], [Date.UTC(2026, 11, 2, 12), 'deepseek-flash'], [Date.UTC(2026, 11, 5, 2), 'deepseek-v4-pro'], [Date.UTC(2026, 11, 2, 2), 'nobody-knows']]) {
      sessions.append(oldFile, { ...sessions.msgRecord({ role: 'assistant', content: 'x' }, { model, usage: million }), ts });
    }
    const oc = p.sessionCost(oldFile);
    assert.deepStrictEqual(Object.values(oc.perReply).map(v => Math.round(v * 1000)), [1506, 753, 2662]); // Wednesday peak, Wednesday off-peak, Saturday
    assert.deepStrictEqual(oc.unpriced, ['nobody-knows']);
    fs.rmSync(oldFile);
    // A model a session got a reply from is in the list from then on, also one the service doesn't list.
    const unlisted = sessions.create(sessions.sessionsDir(dataDir, 'deepseek'), { provider: 'deepseek', cwd: work });
    sessions.append(sessions.fileFor(sessions.sessionsDir(dataDir, 'deepseek'), unlisted), sessions.msgRecord({ role: 'assistant', content: 'hi' }, { model: 'hidden-model-9' }));
    assert.ok((await p.listModels({})).models.some(m => m.id === 'hidden-model-9'));
    reg.config.setKey('deepseek', null);
    await assert.rejects(() => p.buildTurn({ text: 'x', cwd: work, model: 'fake-1' }), /No API key/);
    assert.strictEqual(await p.usage(true), null);
  } finally { srv.close(); }
});

// A stand-in for Prompter's MCP server: an approve tool that answers by what is asked (and notes
// every question in a file), and one window tool.
const FAKE_MCP = `
const fs = require('fs');
require('readline').createInterface({ input: process.stdin }).on('line', l => {
  const m = JSON.parse(l); if (m.id == null) return;
  let result = {};
  if (m.method === 'tools/list') result = { tools: [{ name: 'approve', inputSchema: { type: 'object' } }, { name: 'app_click', inputSchema: { type: 'object' } }] };
  if (m.method === 'tools/call') {
    const a = m.params.arguments;
    let text = 'clicked';
    if (m.params.name === 'approve') {
      fs.appendFileSync(process.env.ASK_LOG, JSON.stringify(a) + '\\n');
      text = JSON.stringify(/forbidden/.test(JSON.stringify(a.input)) ? { behavior: 'deny', message: 'The user denied this action and said: not that' }
        : { behavior: 'allow', updatedInput: a.input, ...(a.tool_name === 'Bash' ? { updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo:*' }], behavior: 'allow' }] } : {}) });
    }
    result = { content: [{ type: 'text', text }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});`;

test('what the mode refuses is asked of the user: allowed once, always for the session, or denied', async () => {
  assert.ok(allowedByRule([{ toolName: 'Bash', ruleContent: 'git status:*' }], 'Bash', { command: 'git status -s' }));
  assert.ok(!allowedByRule([{ toolName: 'Bash', ruleContent: 'git status:*' }], 'Bash', { command: 'git status; rm -rf x' })); // more than the rule names
  assert.ok(!allowedByRule([{ toolName: 'Bash', ruleContent: 'git status:*' }], 'Bash', { command: 'git statusx' }));
  assert.ok(allowedByRule([{ toolName: 'mcp__a__b' }], 'mcp__a__b', {}));
  assert.ok(!allowedByRule([{ toolName: 'Bash', ruleContent: 'ls' }], 'Write', { command: 'ls' }));

  const work = tmp('ask'), dir = tmp('ask-sessions'), bin = tmp('ask-mcp'), outside = tmp('ask-outside');
  const askLog = path.join(bin, 'asks.jsonl'), script = path.join(bin, 'mcp.js');
  fs.writeFileSync(script, FAKE_MCP);
  // The model's calls for each turn, then a closing text.
  let calls = [];
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
      const j = JSON.parse(b);
      seen.push({ tools: (j.tools || []).map(t => t.function.name), system: j.messages[0].content });
      res.setHeader('content-type', 'text/event-stream');
      const send = o => res.write('data: ' + JSON.stringify(o) + '\n\n');
      if (j.messages.at(-1).role === 'user') send({ choices: [{ delta: { tool_calls: calls.map(([name, args], index) => ({ index, id: 'c' + index, function: { name, arguments: JSON.stringify(args) } })) }, finish_reason: 'tool_calls' }] });
      else send({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n'); res.end();
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const asked = () => (fs.existsSync(askLog) ? fs.readFileSync(askLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  const turn = async (extra) => {
    const events = [];
    const spec = { text: 'go', cwd: work, sessionsDir: dir, providerId: 'fake', model: 'fake-1', baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, permissionMode: 'plan',
      mcpServers: { prompter: { command: process.execPath, args: [script], env: { ASK_LOG: askLog } } }, approveTool: 'mcp__prompter__approve', ...extra };
    await runTurn(spec, { apiKey: 'k', emit: e => events.push(e), signal: new AbortController().signal });
    return { sessionId: events.find(e => e.type === 'init').sessionId, results: events.filter(e => e.type === 'user').map(e => e.message.content[0]) };
  };
  try {
    calls = [['Write', { file_path: 'new.txt', content: 'x' }], ['Bash', { command: 'echo one' }], ['Bash', { command: 'echo two' }], ['Bash', { command: 'echo three; echo forbidden' }],
      ['mcp__prompter__approve', { tool_name: 'Bash', input: { command: 'echo self' } }], ['mcp__prompter__app_click', { x: 1 }], ['Read', { file_path: 'new.txt' }]];
    let r = await turn();
    const [write, one, two, three, self, click] = r.results;
    assert.ok(!write.is_error, write.content); assert.ok(fs.existsSync(path.join(work, 'new.txt'))); // Read only, allowed once
    assert.match(one.content, /^one/); assert.match(two.content, /^two/);
    assert.ok(three.is_error); assert.match(three.content, /not that/); // denied, with the user's reason
    assert.ok(self.is_error); assert.match(self.content, /no tool called/); // the model can't approve its own calls
    assert.strictEqual(click.content, 'clicked');
    // "echo two" was covered by the Always allow answer to "echo one"; the compound command was not.
    assert.deepStrictEqual(asked().map(a => [a.tool_name, a.input.command || null, a.scope]), [['Write', null, 'session'], ['Bash', 'echo one', 'session'], ['Bash', 'echo three; echo forbidden', 'session'], ['mcp__prompter__app_click', null, 'session']]);
    assert.ok(!seen[0].tools.includes('mcp__prompter__approve') && seen[0].tools.includes('mcp__prompter__app_click'));
    assert.match(seen[0].system, /the user is asked and can allow or deny/);
    // The rule belongs to the session: its next turn doesn't ask again.
    calls = [['Bash', { command: 'echo four' }]];
    const n = asked().length;
    r = await turn({ sessionId: r.sessionId });
    assert.match(r.results[0].content, /^four/); assert.strictEqual(asked().length, n);
    // Edit files: a write outside the folder asks; with nobody to ask, the refusal stands.
    calls = [['Write', { file_path: path.join(outside, 'a.txt'), content: 'x' }]];
    r = await turn({ permissionMode: 'acceptEdits' });
    assert.ok(!r.results[0].is_error, r.results[0].content); assert.ok(fs.existsSync(path.join(outside, 'a.txt')));
    calls = [['Write', { file_path: path.join(outside, 'b.txt'), content: 'x' }]];
    r = await turn({ permissionMode: 'acceptEdits', approveTool: null });
    assert.ok(r.results[0].is_error); assert.match(r.results[0].content, /outside the session folder/); assert.ok(!fs.existsSync(path.join(outside, 'b.txt')));
    assert.doesNotMatch(seen.at(-1).system, /the user is asked/);
    // Prompter's own data stays closed whatever the user is asked.
    calls = [['Write', { file_path: path.join(outside, 'c.txt'), content: 'x' }]];
    r = await turn({ permissionMode: 'acceptEdits', denyDirs: [outside] });
    assert.ok(r.results[0].is_error); assert.match(r.results[0].content, /not available/);
  } finally { srv.close(); }
});

test('compaction: /compact replaces the conversation by the model\'s summary; a nearly full context is compacted unasked', async () => {
  const dir = tmp('compact-sessions'), work = tmp('compact-work');
  const seen = [];
  let promptTokens = 100;
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
      const j = JSON.parse(b);
      seen.push(j.messages);
      res.setHeader('content-type', 'text/event-stream');
      const summary = /about to be replaced by a summary/.test(j.messages.at(-1).content);
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: summary ? `SUMMARY ${seen.length}` : `reply ${seen.length}` }, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: 10 } }) + '\n\ndata: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const turn = async (text, extra = {}) => {
    const events = [];
    const code = await runTurn({ text, cwd: work, sessionsDir: dir, providerId: 'fake', model: 'fake-1', baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, permissionMode: 'plan', ...extra }, { apiKey: 'k', emit: e => events.push(e), signal: new AbortController().signal });
    return { code, events, sessionId: events.find(e => e.type === 'init').sessionId };
  };
  try {
    // Nothing to compact in a new session: no request is made.
    let r = await turn('/compact');
    assert.strictEqual(r.code, 1); assert.strictEqual(seen.length, 0);

    r = await turn('first question');
    const sessionId = r.sessionId, file = sessions.fileFor(dir, sessionId);
    r = await turn('/compact keep the port number', { sessionId });
    assert.strictEqual(r.code, 0);
    // The request: the conversation as it was sent, then the instruction to summarize (with the user's addition).
    assert.deepStrictEqual(seen[1].map(m => m.role), ['system', 'user', 'assistant', 'user']);
    assert.strictEqual(seen[1][0].content, seen[0][0].content); // same prefix: the cache is read
    assert.match(seen[1][3].content, /keep the port number/);
    assert.deepStrictEqual(r.events.filter(e => e.type === 'divider' || e.type === 'compact').map(e => [e.type, e.text]), [['divider', 'Conversation compacted'], ['compact', 'SUMMARY 2']]);
    assert.strictEqual(r.events.find(e => e.type === 'result').result, 'Conversation compacted');
    // "/compact" itself is not a message of the conversation.
    assert.ok(!sessions.readRecords(file).some(x => x.t === 'msg' && /^\/compact/.test(x.m.content || '')));
    // The session shows the summary folded, and counts what the compaction cost and left.
    const shown = sessions.transcript(sessions.readRecords(file));
    assert.deepStrictEqual(shown.map(m => m.type), ['user', 'assistant', 'divider', 'compact']);
    assert.strictEqual(sessions.sessionMeta(file).contextTokens, Math.ceil('SUMMARY 2'.length / 3.2));
    assert.strictEqual(sessions.sessionCost(file, () => ({ inputTokens: 1, outputTokens: 1 }), (u, p) => (p ? 1 : null)).byModel['fake-1'].replies, 2);

    // The next turn sends the summary, not the old conversation.
    r = await turn('second question', { sessionId });
    assert.deepStrictEqual(seen[2].map(m => m.role), ['system', 'user', 'user']);
    assert.match(seen[2][1].content, /SUMMARY 2/); assert.strictEqual(seen[2][2].content, 'second question');

    // The last reply nearly filled the model's context (>= 80%): compacted first, then answered.
    promptTokens = 900;
    await turn('third question', { sessionId, contextWindow: 1000 });
    seen.length = 0;
    r = await turn('fourth question', { sessionId, contextWindow: 1000 });
    assert.strictEqual(r.code, 0); assert.strictEqual(seen.length, 2);
    assert.match(seen[0].at(-1).content, /about to be replaced by a summary/);
    assert.deepStrictEqual(seen[1].map(m => m.role), ['system', 'user', 'user']);
    assert.match(seen[1][1].content, /SUMMARY 1/); assert.strictEqual(seen[1][2].content, 'fourth question');
    assert.strictEqual(r.events.find(e => e.type === 'divider').text, 'Conversation compacted (the context was full)');
    assert.strictEqual(r.events.find(e => e.type === 'result').result, 'reply 2');
  } finally { srv.close(); }
});
