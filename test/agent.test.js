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
    assert.strictEqual(r.events.find(e => e.type === 'divider').text, 'Conversation compacted automatically');
    assert.strictEqual(r.events.find(e => e.type === 'result').result, 'reply 2');

    // A size the user set comes first: 600 of 1000 tokens is under the 80%, but over 500.
    promptTokens = 600;
    await turn('fifth question', { sessionId, contextWindow: 1000 });
    seen.length = 0;
    await turn('sixth question', { sessionId, contextWindow: 1000 });
    assert.strictEqual(seen.length, 1);
    seen.length = 0;
    await turn('seventh question', { sessionId, contextWindow: 1000, compactAtTokens: 500 });
    assert.strictEqual(seen.length, 2); assert.match(seen[0].at(-1).content, /about to be replaced by a summary/);
  } finally { srv.close(); }
});

// ---- a scriptable stand-in API for the tests below: `answer(body, n)` returns what the model says
// to the n-th request: { content, calls: [[name, args]], usage, status, error, hold } (hold: a
// promise the stream waits for after its first text, so a test can act while a reply is written),
// and reasoning (thinking text), headers (response headers), top (more fields of the last chunk),
// annotations (of the message). A request with stream: false is answered with one JSON object.
function scriptedApi(answer, models = [{ id: 'fake-1' }]) {
  const seen = [];
  let live = 0;
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; }); req.on('end', async () => {
      if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: models })); }
      const j = JSON.parse(b);
      seen.push(j); seen.maxLive = Math.max(seen.maxLive || 0, ++live);
      res.on('close', () => { live--; });
      const a = (await answer(j, seen.length)) || {};
      if (a.status) { res.statusCode = a.status; return res.end(JSON.stringify({ error: { message: a.error || 'bad request' } })); }
      for (const [k, v] of Object.entries(a.headers || {})) res.setHeader(k, v);
      if (j.stream === false) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: a.content || '', ...(a.annotations ? { annotations: a.annotations } : {}) }, finish_reason: 'stop' }], usage: a.usage || { prompt_tokens: 100, completion_tokens: 10 }, ...(a.top || {}) })); }
      res.setHeader('content-type', 'text/event-stream');
      const send = o => res.write('data: ' + JSON.stringify(o) + '\n\n');
      if (a.reasoning) send({ choices: [{ delta: { reasoning_content: a.reasoning } }] });
      if (a.content) send({ choices: [{ delta: { content: a.content } }] });
      if (a.hold) await a.hold;
      if (res.destroyed) return;
      if (a.calls) send({ choices: [{ delta: { tool_calls: a.calls.map(([name, args], index) => ({ index, id: `c${seen.length}_${index}`, function: { name, arguments: JSON.stringify(args) } })) } }] });
      send({ choices: [{ delta: {}, finish_reason: a.calls ? 'tool_calls' : 'stop' }], usage: a.usage || { prompt_tokens: 100, completion_tokens: 10 }, ...(a.top || {}) });
      res.write('data: [DONE]\n\n'); res.end();
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}/v1`, close: () => { srv.closeAllConnections(); srv.close(); } })));
}
const lastRole = j => j.messages.at(-1).role;
const turnWith = (api, base) => async (text, extra = {}, more = {}) => {
  const events = [];
  const code = await runTurn({ text, sessionsDir: base.dir, cwd: base.work, providerId: 'fake', model: 'fake-1', baseUrl: api.url, permissionMode: 'plan', ...extra }, { apiKey: 'k', emit: e => { events.push(e); if (more.onEvent) more.onEvent(e); }, signal: more.signal || new AbortController().signal, lines: more.lines || null });
  const sessionId = events.find(e => e.type === 'init').sessionId;
  return { code, events, sessionId, file: sessions.fileFor(base.dir, sessionId), result: events.filter(e => e.type === 'result').at(-1), results: events.filter(e => e.type === 'user' && Array.isArray(e.message.content)).map(e => e.message.content[0]) };
};
// Live input a test writes as it goes: an async iterable of lines, ended with end().
function liveLines() {
  const q = []; let wake = null, done = false;
  const poke = () => { if (wake) { const w = wake; wake = null; w(); } };
  return {
    push: o => { q.push(JSON.stringify(o)); poke(); }, end: () => { done = true; poke(); },
    async *[Symbol.asyncIterator]() { for (;;) { while (q.length) yield q.shift(); if (done) return; await new Promise(r => { wake = r; }); } },
  };
}
// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const imageParts = m => (Array.isArray(m.content) ? m.content.filter(p => p.type === 'image_url') : []);

test('attachments: the files a message names are readable, the rest of the data dir is not; images go to the model as images', async () => {
  const { attachedFiles, MAX_LIVE_IMAGES, IMAGE_BATCH } = require('../src/server/agent/turn');
  const dataDir = tmp('att-data'), work = tmp('att-work'), dir = sessions.sessionsDir(dataDir, 'fake');
  const att = path.join(dataDir, 'attachments', '2026-12-08');
  fs.mkdirSync(att, { recursive: true });
  const shot = path.join(att, 'aaaa1111-shot.png'), notes = path.join(att, 'bbbb2222-notes.txt'), other = path.join(att, 'cccc3333-other-chat.txt'), secret = path.join(dataDir, 'secrets.json');
  fs.writeFileSync(shot, PNG); fs.writeFileSync(notes, 'the port is 4711\n'); fs.writeFileSync(other, 'someone else\'s'); fs.writeFileSync(secret, 'sk-leak');
  fs.writeFileSync(path.join(work, 'chart.png'), PNG);
  const block = lines => `look at these\n\n<attachments>\nAttached files:\n${lines.join('\n')}\n</attachments>`;
  const text = block([`[image-1]: ${shot}`, `[file-1]: ${notes}`]);
  // Only files inside the attachments folder, by their real path: no other path, no way out through a link.
  if (process.platform !== 'win32') fs.symlinkSync(secret, path.join(att, 'dddd4444-link.txt'));
  assert.deepStrictEqual(attachedFiles(dataDir, block([`[file-1]: ${notes}`, `[file-2]: ${secret}`, `[file-3]: ${path.join(att, '..', '..', 'secrets.json')}`, `[file-4]: ${path.join(att, 'dddd4444-link.txt')}`, '[code-1]: src/a.js:1-3'])), [fs.realpathSync(notes)]);
  assert.deepStrictEqual(attachedFiles(dataDir, `no block ${notes}`), []);

  // The tools: a denied folder with single files open in it.
  const t = createTools({ cwd: work, mode: 'bypassPermissions', deny: [dataDir], addDirs: [path.join(dataDir, 'attachments')], allow: [notes] });
  assert.match((await t.run('Read', { file_path: notes })).text, /4711/);
  for (const p of [other, secret]) { const r = await t.run('Read', { file_path: p }); assert.ok(r.isError); assert.match(r.text, /not available/); }
  assert.ok((await t.run('LS', { path: att })).isError);
  assert.ok((await t.run('Write', { file_path: path.join(att, 'new.txt'), content: 'x' })).isError); // not a way to plant files there
  assert.strictEqual(t.allowFile(att), false); // files only, never a folder
  // An image comes back as an image for the turn to send on; a broken or huge one as an error.
  const img = await t.run('Read', { file_path: 'chart.png' });
  assert.ok(!img.isError); assert.deepStrictEqual(img.image, { path: fs.realpathSync(path.join(work, 'chart.png')), type: 'image/png' });
  fs.writeFileSync(path.join(work, 'empty.png'), '');
  assert.ok((await t.run('Read', { file_path: 'empty.png' })).isError);

  let refuseImages = false;
  const api = await scriptedApi((j, n) => {
    if (refuseImages && j.messages.some(m => imageParts(m).length)) return { status: 400, error: 'This model does not support image input.' };
    if (lastRole(j) === 'user' && typeof j.messages.at(-1).content !== 'string' && j.messages.at(-1).content[0].text.startsWith('look')) return { calls: [['Read', { file_path: notes }], ['Read', { file_path: other }], ['Read', { file_path: secret }], ['Read', { file_path: 'chart.png' }]] };
    return { content: `ok ${n}` };
  });
  const turn = turnWith(api, { dir, work });
  try {
    let r = await turn(text, { dataDir, denyDirs: [dataDir], addDirs: [path.join(dataDir, 'attachments')] });
    assert.strictEqual(r.code, 0);
    // The user's message: its text as it was, then the image as a data URL.
    const first = api.seen[0].messages.at(-1);
    assert.deepStrictEqual(first.content.map(p => p.type), ['text', 'image_url']);
    assert.strictEqual(first.content[0].text, text);
    assert.strictEqual(first.content[1].image_url.url, `data:image/png;base64,${PNG.toString('base64')}`);
    // The attachment the message names can be read; another chat's and Prompter's own files cannot.
    assert.match(r.results[0].content, /4711/);
    assert.ok(r.results[1].is_error && r.results[2].is_error); assert.ok(!JSON.stringify(api.seen).includes('sk-leak'));
    // The image a tool read follows the step's results in a message of the user's role.
    assert.match(r.results[3].content, /^Image .*chart\.png \(image\/png/);
    const second = api.seen[1].messages;
    assert.deepStrictEqual(second.slice(-5).map(m => m.role), ['tool', 'tool', 'tool', 'tool', 'user']);
    assert.strictEqual(typeof second.at(-2).content, 'string');
    assert.deepStrictEqual(second.at(-1).content.map(p => p.type), ['text', 'image_url']);
    // The transcript keeps paths, not the images, and the chat shows the message as the user wrote it.
    const raw = fs.readFileSync(r.file, 'utf8');
    assert.ok(!raw.includes(PNG.toString('base64')));
    const recs = sessions.readRecords(r.file), userRec = recs.find(x => x.t === 'msg' && x.m.role === 'user');
    assert.strictEqual(userRec.m.content, text); assert.deepStrictEqual(userRec.images, [{ label: 'image-1', path: fs.realpathSync(shot), type: 'image/png' }]);
    assert.strictEqual(sessions.transcript(recs)[0].message.content, text);
    // The next turn sends them again (they are among the newest), and the attachment stays readable.
    api.seen.length = 0;
    const sid = r.sessionId;
    r = await turn('and again', { sessionId: sid, dataDir, denyDirs: [dataDir] });
    assert.strictEqual(api.seen[0].messages.reduce((n, m) => n + imageParts(m).length, 0), 2);
    assert.strictEqual(sessions.contextUsage(r.file).categories.find(c => c.name === 'Images').tokens > 0, true);

    // An endpoint that refuses images: asked again without them, said so, and remembered for the model.
    refuseImages = true; api.seen.length = 0;
    r = await turn('once more', { sessionId: sid, dataDir, denyDirs: [dataDir] });
    assert.strictEqual(r.code, 0); assert.strictEqual(api.seen.length, 2);
    assert.strictEqual(api.seen[1].messages.reduce((n, m) => n + imageParts(m).length, 0), 0);
    assert.match(JSON.stringify(api.seen[1].messages), /this model cannot be shown images/);
    assert.match(r.result.result, /does not take images here/);
    api.seen.length = 0;
    r = await turn('last', { sessionId: sid, dataDir, denyDirs: [dataDir] });
    assert.strictEqual(api.seen.length, 1); // no request with images was tried again
    refuseImages = false;

    // Many images: only the newest are sent, the older ones leave a batch at a time.
    const many = sessions.create(dir, { provider: 'fake', cwd: work }), manyFile = sessions.fileFor(dir, many);
    const n = MAX_LIVE_IMAGES + 1;
    for (let i = 0; i < n; i++) { sessions.append(manyFile, sessions.msgRecord({ role: 'user', content: `picture ${i}` }, { images: [{ path: shot, type: 'image/png' }] })); sessions.append(manyFile, sessions.msgRecord({ role: 'assistant', content: 'seen' })); }
    api.seen.length = 0;
    await turn('how many', { sessionId: many, dataDir, denyDirs: [dataDir] });
    const sent = api.seen[0].messages.filter(m => m.role === 'user').map(m => imageParts(m).length);
    assert.deepStrictEqual(sent, [...Array(IMAGE_BATCH).fill(0), ...Array(n - IMAGE_BATCH).fill(1), 0]);
    assert.match(api.seen[0].messages[1].content, /no longer attached/);
    // A file that is gone is left out, not an error.
    const gone = sessions.create(dir, { provider: 'fake', cwd: work });
    sessions.append(sessions.fileFor(dir, gone), sessions.msgRecord({ role: 'user', content: 'x' }, { images: [{ path: path.join(att, 'nope.png'), type: 'image/png' }] }));
    api.seen.length = 0;
    assert.strictEqual((await turn('y', { sessionId: gone })).code, 0);
    assert.match(api.seen[0].messages[1].content, /image file is gone/);
  } finally { api.close(); }
});

test('live input: messages sent into a running turn, Send now, a mode change, and the end of the input', async () => {
  const work = tmp('live-work'), dir = tmp('live-sessions');
  let gate = null, release = null;
  const api = await scriptedApi((j, n) => {
    const last = j.messages.at(-1);
    if (last.role === 'user' && last.content === 'start') return { calls: [['Bash', { command: 'sleep 0.4; echo slept' }]] };
    if (last.role === 'user' && last.content === 'write a lot') { gate = new Promise(r => { release = r; }); return { content: 'Part one. ', hold: gate }; }
    if (last.role === 'user' && last.content === 'now write') return { calls: [['Write', { file_path: 'made.txt', content: 'x' }]] };
    return { content: `answer ${n}` };
  });
  const turn = turnWith(api, { dir, work });
  try {
    // A message sent while a tool runs is the next user message after the tool's result.
    let lines = liveLines();
    let r = await turn('start', { permissionMode: 'acceptEdits' }, { lines, onEvent: e => {
      if (e.type === 'tooloutput' || (e.type === 'assistant' && e.message.content.some(b => b.type === 'tool_use'))) { if (!lines.sent) { lines.sent = true; lines.push({ type: 'user', text: 'also do this' }); } }
      if (e.type === 'result') lines.end();
    } });
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(api.seen[1].messages.slice(1).map(m => m.role), ['user', 'assistant', 'tool', 'user']);
    assert.strictEqual(api.seen[1].messages.at(-1).content, 'also do this');
    const pushed = r.events.filter(e => e.type === 'user' && e.pushed);
    assert.deepStrictEqual(pushed.map(e => e.message.content), ['also do this']); // what runs.js matches a sent message by
    assert.strictEqual(r.events.filter(e => e.type === 'result').length, 1);
    assert.deepStrictEqual(sessions.transcript(sessions.readRecords(r.file)).map(m => m.type), ['user', 'assistant', 'user', 'user', 'assistant']);

    // Send now cuts short what the model is writing: what it wrote stays, the message comes next.
    api.seen.length = 0; lines = liveLines();
    r = await turn('write a lot', {}, { lines, onEvent: e => {
      if (e.type === 'delta' && e.kind === 'text' && e.text === 'Part one. ') lines.push({ type: 'user', text: 'stop, do B', priority: 'now' });
      if (e.type === 'result') lines.end();
    } });
    release();
    assert.strictEqual(r.code, 0); assert.strictEqual(r.result.isError, false);
    assert.deepStrictEqual(api.seen[1].messages.slice(1).map(m => [m.role, m.content]), [['user', 'write a lot'], ['assistant', 'Part one. '], ['user', 'stop, do B']]);

    // A message after the reply ended starts the next reply in the same process; the input's end ends the turn.
    api.seen.length = 0; lines = liveLines();
    let n = 0;
    r = await turn('first', {}, { lines, onEvent: e => { if (e.type === 'result') { if (n++ === 0) lines.push({ type: 'user', text: 'second' }); else lines.end(); } } });
    assert.deepStrictEqual(r.events.filter(e => e.type === 'result').map(e => e.result), ['answer 1', 'answer 2']);
    assert.deepStrictEqual(api.seen[1].messages.slice(1).map(m => m.role), ['user', 'assistant', 'user']);
    assert.strictEqual(r.events.filter(e => e.type === 'init').length, 2); // each reply of the process is announced

    // With the input left open and nothing coming, the turn still ends (a moment after its reply).
    lines = liveLines();
    const t0 = Date.now();
    r = await turn('first', {}, { lines });
    assert.strictEqual(r.code, 0); assert.ok(Date.now() - t0 < 3000);

    // The permission mode changed while the turn runs: the next call is judged by the new mode.
    api.seen.length = 0; lines = liveLines();
    lines.push({ type: 'mode', mode: 'nonsense' }); lines.push({ type: 'mode', mode: 'acceptEdits' }); lines.push('not json');
    await new Promise(res => setTimeout(res, 0));
    r = await turn('now write', { permissionMode: 'plan' }, { lines, onEvent: e => { if (e.type === 'result') lines.end(); } });
    assert.ok(!r.results[0].is_error, r.results[0].content); assert.ok(fs.existsSync(path.join(work, 'made.txt')));
    assert.match(api.seen[1].messages[0].content, /Edit files\./); assert.match(api.seen[0].messages[0].content, /Read only\./);

    // Stop while it waits for the model: one interrupted result, exit code 130, nothing more taken up.
    const ctl = new AbortController(); lines = liveLines();
    r = await turn('write a lot', {}, { lines, signal: ctl.signal, onEvent: e => { if (e.type === 'delta' && e.kind === 'text') ctl.abort(); } });
    release();
    assert.strictEqual(r.code, 130); assert.strictEqual(r.result.subtype, 'interrupted');
  } finally { api.close(); }
});

test('live input through the provider: the turn with the key is the first stdin line, and a message goes into the running turn', async () => {
  const dataDir = tmp('livep-data'), work = tmp('livep-work');
  const api = await scriptedApi(j => {
    const last = j.messages.at(-1);
    if (last.role === 'user' && last.content === 'start') return { calls: [['Bash', { command: 'sleep 1; echo slept' }]] };
    return { content: `done after ${j.messages.filter(m => m.role === 'user').length} messages` };
  });
  try {
    const store = { state: { modelStatus: {}, prefs: { autoTitle: false }, pins: [] }, save() {}, setListFlag() {} };
    const reg = createProviders({ dataDir, store });
    reg.config.set('deepseek', { enabled: true, baseUrl: api.url });
    reg.config.setKey('deepseek', 'sk-live-secret');
    const p = reg.get('deepseek');
    const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: id => reg.get(id) });
    const spec = await p.buildTurn({ text: 'start', cwd: work, model: 'fake-1' }, {});
    // One line of JSON, then the input stays open; the key is in that line and nowhere else.
    assert.strictEqual(spec.liveInput.first, spec.input); assert.ok(spec.input.endsWith('\n') && spec.input.indexOf('\n') === spec.input.length - 1);
    assert.ok(!spec.command.args.join(' ').includes('sk-live-secret') && !JSON.stringify(spec.env).includes('sk-live-secret') && !spec.displayArgs.join(' ').includes('sk-live-secret'));
    assert.strictEqual(typeof p.liveInputLine, 'function'); assert.strictEqual(JSON.parse(p.liveModeLine('plan')).mode, 'plan');
    const id = runs.start(p, { cwd: work }, spec);
    for (let i = 0; i < 200 && !api.seen.length; i++) await new Promise(r => setTimeout(r, 25));
    assert.ok(runs.canPush(id));
    assert.ok(runs.push(id, 'and then this'));
    const r = await runs.wait(id);
    assert.ok(r.events.some(e => e.type === 'user' && e.pushed && e.message.content === 'and then this'));
    assert.strictEqual(r.events.filter(e => e.type === 'result').at(-1).result, 'done after 2 messages');
    assert.strictEqual(r.events.at(-1).type, 'end'); assert.strictEqual(r.events.at(-1).code, 0);
    assert.strictEqual(api.seen[0].messages.length, 2); // nothing of the turn's JSON leaked into the conversation
    assert.ok(!JSON.stringify(api.seen.map(s => s.messages)).includes('sk-live-secret'));
  } finally { api.close(); }
});

test('costs and context: the result carries cost and the model\'s window, the session its context use by category', async () => {
  const dataDir = tmp('cost-data'), work = tmp('cost-work');
  const api = await scriptedApi(j => (lastRole(j) === 'user' ? { calls: [['LS', {}]], usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 } } } : { content: 'done', usage: { prompt_tokens: 2000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 1000 } } }),
    [{ id: 'fake-1', context_length: 8000, pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000005', input_cache_write: '0.000004' }, architecture: { input_modalities: ['text'] } }]);
  try {
    // What the service reports of its cache, written as well as read (written tokens bill at their own price).
    assert.deepStrictEqual(normalizeUsage({ prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 } }), { input_tokens: 500, cache_read_input_tokens: 400, output_tokens: 100, cache_creation_input_tokens: 100 });
    assert.deepStrictEqual(normalizeUsage({ prompt_tokens: 50, completion_tokens: 5, prompt_cache_hit_tokens: 20 }), { input_tokens: 30, cache_read_input_tokens: 20, output_tokens: 5 });
    const store = { state: { modelStatus: {}, prefs: { autoTitle: false }, pins: [] }, save() {}, setListFlag() {} };
    const reg = createProviders({ dataDir, store });
    reg.config.set('custom-x', { enabled: true });
    for (const id of ['deepseek', 'openrouter', 'venice']) assert.strictEqual(reg.get(id).capabilities.costs, true); // prices known: a table, or the model list
    assert.strictEqual(reg.get('lmstudio').capabilities.costs, false); assert.strictEqual(reg.get('ollama').capabilities.costs, false); // none known
    assert.strictEqual(reg.get('openai').capabilities.contextUsage, true);
    reg.config.set('openai', { enabled: true, baseUrl: api.url });
    reg.config.setKey('openai', 'sk-cost');
    const p = reg.get('openai');
    const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: id => reg.get(id) });
    const spec = await p.buildTurn({ text: 'list', cwd: work, model: 'fake-1' }, {});
    assert.strictEqual(p.capabilities.costs, true); // this endpoint's model list states prices
    assert.strictEqual(JSON.parse(JSON.stringify(p.capabilities)).costs, true); // as /api/app sends it
    const turnSpec = JSON.parse(spec.input);
    assert.strictEqual(turnSpec.vision, false); assert.strictEqual(turnSpec.contextWindow, 8000);
    const r = await runs.wait(runs.start(p, { cwd: work }, spec));
    const result = r.events.find(e => e.type === 'result');
    // (500 in, 400 read, 100 written, 100 out) + (1000 in, 1000 read, 50 out) at $2 / $0.5 / $4 / $10 per million.
    const want = (500 * 2 + 400 * 0.5 + 100 * 4 + 100 * 10 + 1000 * 2 + 1000 * 0.5 + 50 * 10) / 1e6;
    assert.ok(Math.abs(result.cost - want) < 1e-12, String(result.cost));
    assert.deepStrictEqual(result.usage, { input_tokens: 1500, cache_read_input_tokens: 1400, output_tokens: 150, cache_creation_input_tokens: 100 });
    assert.deepStrictEqual({ ...result.modelUsage['fake-1'], costUSD: 0 }, { inputTokens: 1500, outputTokens: 150, cacheReadInputTokens: 1400, cacheCreationInputTokens: 100, costUSD: 0, contextWindow: 8000 });
    assert.strictEqual(store.state.modelLimits['fake-1'].contextWindow, 8000); // what the model picker shows
    const h = p.findSession(r.sessionId);
    assert.strictEqual(p.sessionMeta(h).contextWindow, 8000); assert.strictEqual(p.sessionMeta(h).contextTokens, 2050);
    const cost = p.sessionCost(h);
    assert.ok(Math.abs(cost.total - want) < 1e-12); assert.strictEqual(cost.byModel['fake-1'].cw, 100);
    // Context use: the last reply's own count, divided over what was sent by its size.
    const u = (await p.sessionUsage(h, r.sessionId, {})).data.context;
    assert.deepStrictEqual([u.totalTokens, u.maxTokens, u.percentage], [2050, 8000, 26]);
    const used = u.categories.filter(c => c.kind !== 'free'), by = Object.fromEntries(u.categories.map(c => [c.name, c.tokens]));
    assert.ok(Math.abs(used.reduce((n, c) => n + c.tokens, 0) - 2050) <= used.length);
    assert.ok(by['System prompt'] > 0 && by['Tool definitions'] > 0 && by.Messages > 0 && by['Tool calls'] > 0 && by['Tool results'] > 0);
    assert.strictEqual(by['Free space'], 8000 - 2050);
    assert.match(u.note, /total from the last reply/);
    // A session with no reply yet (or none counted): an estimate, and it says so.
    const dir = sessions.sessionsDir(dataDir, 'openai'), id = sessions.create(dir, { provider: 'openai', cwd: work });
    sessions.append(sessions.fileFor(dir, id), sessions.msgRecord({ role: 'user', content: 'x'.repeat(3200) }));
    const est = sessions.contextUsage(sessions.fileFor(dir, id));
    assert.strictEqual(est.totalTokens, 1000); assert.match(est.note, /estimated from the text; window assumed/);
  } finally { api.close(); }
});

// A stand-in for Prompter's approve tool that also answers questions, the way permissionTools.js does.
const QUESTION_MCP = `
const fs = require('fs');
require('readline').createInterface({ input: process.stdin }).on('line', l => {
  const m = JSON.parse(l); if (m.id == null) return;
  let result = {};
  if (m.method === 'tools/list') result = { tools: [{ name: 'approve', inputSchema: { type: 'object' } }] };
  if (m.method === 'tools/call') {
    const a = m.params.arguments;
    fs.appendFileSync(process.env.ASK_LOG, JSON.stringify(a) + '\\n');
    let d;
    if (a.tool_name === 'AskUserQuestion') d = /skip/.test(a.input.questions[0].question) ? { behavior: 'deny', message: 'The user skipped your question without answering.' } : { behavior: 'allow', updatedInput: { ...a.input, answers: Object.fromEntries(a.input.questions.map(q => [q.question, q.options[1].label])) } };
    else d = /forbidden/.test(JSON.stringify(a.input)) ? { behavior: 'deny', message: 'no' } : { behavior: 'allow', updatedInput: a.input, ...(process.env.ALWAYS && a.tool_name === 'Bash' ? { updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo:*' }], behavior: 'allow', destination: 'localSettings' }] } : {}) };
    result = { content: [{ type: 'text', text: JSON.stringify(d) }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});`;
function questionMcp(env = {}) {
  const bin = tmp('q-mcp'), script = path.join(bin, 'mcp.js'), log = path.join(bin, 'asks.jsonl');
  fs.writeFileSync(script, QUESTION_MCP);
  return { spec: { mcpServers: { prompter: { command: process.execPath, args: [script], env: { ASK_LOG: log, ...env } } }, approveTool: 'mcp__prompter__approve' }, asked: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []) };
}
const toolNames = j => (j.tools || []).map(t => t.function.name);

test('asking the user a question, and the todo list', async () => {
  const work = tmp('q-work'), dir = tmp('q-sessions');
  const q = (question, extra = {}) => ({ question, header: 'Pick', multiSelect: false, options: [{ label: 'Tabs', description: 'a' }, { label: 'Spaces', description: 'b' }], ...extra });
  let calls = [];
  const api = await scriptedApi(j => (lastRole(j) === 'user' ? { calls } : { content: 'ok' }));
  const turn = turnWith(api, { dir, work }), mcp = questionMcp();
  try {
    calls = [['AskUserQuestion', { questions: [q('Tabs or spaces?')] }], ['AskUserQuestion', { questions: [q('May I skip?')] }], ['AskUserQuestion', { questions: [{ question: 'No options?' }] }], ['AskUserQuestion', { questions: [] }],
      ['TodoWrite', { todos: [{ content: 'Run the tests', status: 'in_progress', activeForm: 'Running the tests' }, { content: 'Ship', status: 'pending', activeForm: 'Shipping' }] }], ['TodoWrite', { todos: [{ content: 'x', status: 'someday', activeForm: 'x' }] }]];
    let r = await turn('go', mcp.spec);
    const [answered, skipped, bad, empty, todos, badTodo] = r.results;
    // The answer comes back as the tool's result; the card is the approve tool's question card (same input shape as Claude Code's).
    assert.ok(!answered.is_error); assert.match(answered.content, /"Tabs or spaces\?" = "Spaces"/);
    assert.ok(skipped.is_error); assert.match(skipped.content, /skipped your question/);
    assert.ok(bad.is_error && empty.is_error); assert.match(bad.content, /at least two options/);
    assert.deepStrictEqual(mcp.asked().map(a => [a.tool_name, a.input.questions.length, a.scope]), [['AskUserQuestion', 1, undefined], ['AskUserQuestion', 1, undefined]]); // malformed ones never reach the user
    assert.ok(toolNames(api.seen[0]).includes('AskUserQuestion'));
    // The todo list is the call's input, which the chat renders; it works in Read only too.
    assert.ok(!todos.is_error); assert.match(todos.content, /0 done, 1 in progress, 1 to do/); assert.ok(badTodo.is_error);
    const shown = sessions.transcript(sessions.readRecords(r.file))[1].message.content.find(b => b.name === 'TodoWrite');
    assert.deepStrictEqual(shown.input.todos[0], { content: 'Run the tests', status: 'in_progress', activeForm: 'Running the tests' });
    assert.match(api.seen[0].tools.find(t => t.function.name === 'TodoWrite').function.description, /three or more steps/); // the model is told when to use it
    // With nobody to ask, the question tool is not offered, and calling it anyway is no tool.
    api.seen.length = 0; calls = [['AskUserQuestion', { questions: [q('Anyone?')] }]];
    r = await turn('go');
    assert.ok(!toolNames(api.seen[0]).includes('AskUserQuestion') && toolNames(api.seen[0]).includes('TodoWrite'));
    assert.ok(r.results[0].is_error); assert.match(r.results[0].content, /no tool called/);
  } finally { api.close(); }
});

test('sub-agents: their own conversation, the parent\'s tools and limits, steps shown inside the Agent step, costs counted', async () => {
  const work = tmp('sub-work'), dir = tmp('sub-sessions'), outside = tmp('sub-outside');
  fs.writeFileSync(path.join(work, 'a.txt'), 'alpha\n');
  const isSub = j => /You are a sub-agent/.test(j.messages[0].content);
  let hold = null, letGo = null, waiting = 0;
  const api = await scriptedApi(async j => {
    const last = j.messages.at(-1);
    if (isSub(j)) {
      if (last.role === 'user') {
        // Both agents' first requests are in before either is answered: they run at the same time.
        if (++waiting === 2) letGo();
        await hold;
        return /write/.test(last.content) ? { calls: [['Write', { file_path: path.join(outside, 'x.txt'), content: 'x' }], ['Agent', { description: 'deeper', prompt: 'go deeper' }], ['AskUserQuestion', { questions: [] }]], usage: { prompt_tokens: 40, completion_tokens: 4 } }
          : { calls: [['Read', { file_path: 'a.txt' }]], usage: { prompt_tokens: 40, completion_tokens: 4 } };
      }
      return { content: `found ${j.messages.filter(m => m.role === 'tool').map(m => m.content.slice(0, 40)).join(' | ')}`, usage: { prompt_tokens: 60, completion_tokens: 6 } };
    }
    if (last.role === 'user') return { calls: [['Agent', { description: 'Read a.txt', prompt: 'read a.txt and report' }], ['Agent', { description: 'Try a write', prompt: 'write outside' }], ['Agent', { description: 'none' }]] };
    return { content: 'both done' };
  });
  hold = new Promise(r => { letGo = r; });
  const turn = turnWith(api, { dir, work });
  try {
    const r = await turn('use agents', { pricing: { inputTokens: 1, outputTokens: 1 } });
    assert.strictEqual(r.code, 0); assert.ok(api.seen.maxLive >= 2);
    const main = api.seen.filter(j => !isSub(j)), subs = api.seen.filter(isSub);
    // A sub-agent has the parent's tools, but no agents of its own and nobody to question.
    assert.ok(toolNames(main[0]).includes('Agent')); assert.ok(toolNames(subs[0]).includes('Read') && !toolNames(subs[0]).includes('Agent') && !toolNames(subs[0]).includes('AskUserQuestion'));
    // Its own context: the instructions and its task, nothing of the parent's conversation.
    assert.deepStrictEqual(subs[0].messages.map(m => m.role), ['system', 'user']); assert.ok(!JSON.stringify(subs.map(s => s.messages.slice(1))).includes('use agents'));
    // The final text is the tool's result, in the order of the calls.
    const [one, two, three] = r.results;
    assert.match(one.content, /^found\s+1\talpha/); assert.ok(!one.is_error);
    // Never more than the parent may: Read only, with nobody to ask, so the write is refused; no nested agents.
    assert.match(two.content, /Read only/); assert.match(two.content, /no tool called Agent/); assert.match(two.content, /no tool called AskUserQuestion/); assert.ok(!fs.existsSync(path.join(outside, 'x.txt')));
    assert.ok(three.is_error); assert.match(three.content, /prompt is required/);
    // The parent gets the answers only.
    assert.deepStrictEqual(main[1].messages.slice(1).map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'tool']);
    // The steps go to the chat inside the Agent step they belong to...
    const sub = r.events.filter(e => e.type === 'sub'), parents = r.events.find(e => e.type === 'assistant').message.content.filter(b => b.type === 'tool_use').map(b => b.id);
    assert.ok(sub.length >= 6 && sub.every(e => parents.includes(e.parent)));
    const mine = sub.filter(e => e.parent === parents[0]);
    assert.deepStrictEqual(mine.map(e => e.message.content[0].type), ['tool_use', 'tool_result', 'text']);
    // ...and a saved session shows them again, without sending them back to the model.
    const recs = sessions.readRecords(r.file), shown = sessions.transcript(recs);
    assert.deepStrictEqual(shown.filter(m => m.type === 'sub' && m.parent === parents[0]).map(m => m.message.content[0].type), ['tool_use', 'tool_result', 'text']);
    assert.ok(shown.findIndex(m => m.type === 'sub') > shown.findIndex(m => m.type === 'assistant'));
    assert.deepStrictEqual(sessions.apiMessages(recs).map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'tool', 'assistant']);
    // Usage and cost: in the turn's result and in the session's costs, apart from the main agent's.
    const cost = sessions.sessionCost(r.file, () => null, replyUsdOf);
    assert.ok(Math.abs(cost.subagents - 2 * (44 + 66) / 1e6) < 1e-12, String(cost.subagents));
    assert.ok(Math.abs(cost.main - 2 * 110 / 1e6) < 1e-12); assert.ok(Math.abs(cost.total - cost.main - cost.subagents) < 1e-15);
    assert.ok(Math.abs(r.result.cost - cost.total) < 1e-12);
    assert.strictEqual(r.result.usage.input_tokens, 2 * 100 + 2 * (40 + 60));
    // The session's context is the main conversation's, not a sub-agent's last request.
    assert.strictEqual(sessions.sessionMeta(r.file).contextTokens, 110);
  } finally { api.close(); }
});
const replyUsdOf = require('../src/server/agent/chat').replyUsd;

test('"Always allow" is kept for the folder, in Prompter\'s data, and covers no more than the rule names', async () => {
  const { folderRules, addFolderRule } = require('../src/server/agent/turn');
  const work = tmp('rule-work'), other = tmp('rule-other'), dir = tmp('rule-sessions'), data = tmp('rule-data'), rulesFile = path.join(data, 'agent-permissions.json');
  let calls = [];
  const api = await scriptedApi(j => (lastRole(j) === 'user' ? { calls } : { content: 'ok' }));
  const turn = turnWith(api, { dir, work }), mcp = questionMcp({ ALWAYS: '1' });
  const base = { ...mcp.spec, rulesFile, denyDirs: [data] };
  try {
    calls = [['Bash', { command: 'echo one' }], ['Bash', { command: 'echo two' }], ['Bash', { command: 'echo three; echo more' }]];
    let r = await turn('go', base);
    assert.match(r.results[0].content, /^one/); assert.match(r.results[1].content, /^two/); assert.match(r.results[2].content, /^three/);
    // Asked for the folder ("scope": the card then says so), once for the rule and again for what it does not cover.
    assert.deepStrictEqual(mcp.asked().map(a => [a.input.command, a.scope]), [['echo one', 'folder'], ['echo three; echo more', 'folder']]);
    // Where it is kept: one readable file, by the folder's real path. Not in the session.
    const kept = JSON.parse(fs.readFileSync(rulesFile, 'utf8'));
    assert.deepStrictEqual(kept, { folders: { [fs.realpathSync(work)]: [{ toolName: 'Bash', ruleContent: 'echo:*' }] }, version: 1 });
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(rulesFile).mode & 0o777, 0o600);
    assert.ok(!sessions.readRecords(r.file).some(x => x.t === 'allow'));
    // A new session in the same folder is not asked again; one in another folder is.
    let n = mcp.asked().length;
    calls = [['Bash', { command: 'echo four' }], ['Bash', { command: 'echo $(cat /etc/passwd)' }], ['Bash', { command: 'echoing' }]];
    r = await turn('go', base);
    assert.match(r.results[0].content, /^four/);
    assert.deepStrictEqual(mcp.asked().slice(n).map(a => a.input.command), ['echo $(cat /etc/passwd)', 'echoing']); // shell syntax, and another command, are not the rule's
    n = mcp.asked().length; calls = [['Bash', { command: 'echo five' }]];
    await turn('go', { ...base, cwd: other });
    assert.strictEqual(mcp.asked().length, n + 1);
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(rulesFile, 'utf8')).folders).sort(), [fs.realpathSync(work), fs.realpathSync(other)].sort());
    // Removing the entry brings the question back.
    fs.writeFileSync(rulesFile, JSON.stringify({ version: 1, folders: {} }));
    n = mcp.asked().length; calls = [['Bash', { command: 'echo six' }]];
    await turn('go', base);
    assert.strictEqual(mcp.asked().length, n + 1);
    // The file is closed to the agent's own file tools (it is in the data dir), whatever the user allows.
    calls = [['Write', { file_path: rulesFile, content: '{"folders":{}}' }], ['Read', { file_path: rulesFile }]];
    r = await turn('go', { ...base, permissionMode: 'bypassPermissions' });
    assert.ok(r.results[0].is_error && r.results[1].is_error); assert.match(r.results[0].content, /not available/);
    // A rule for the whole shell, or a malformed one, written into the file by hand is not honoured.
    fs.writeFileSync(rulesFile, JSON.stringify({ folders: { [fs.realpathSync(work)]: [{ toolName: 'Bash' }, { toolName: 'Bash', ruleContent: 7 }, null, { toolName: 'WebFetch', ruleContent: 'domain:example.com' }, { toolName: 'mcp__a__b' }] } }));
    assert.deepStrictEqual(folderRules(rulesFile, fs.realpathSync(work)), [{ toolName: 'WebFetch', ruleContent: 'domain:example.com' }, { toolName: 'mcp__a__b' }]);
    assert.ok(!allowedByRule([{ toolName: 'Bash' }], 'Bash', { command: 'rm -rf /' }));
    assert.ok(allowedByRule([{ toolName: 'WebFetch', ruleContent: 'domain:example.com' }], 'WebFetch', { url: 'https://example.com/a' }));
    assert.ok(!allowedByRule([{ toolName: 'WebFetch', ruleContent: 'domain:example.com' }], 'WebFetch', { url: 'https://example.com.evil.test/a' }));
    assert.ok(!allowedByRule([{ toolName: 'WebFetch', ruleContent: 'domain:example.com' }], 'WebFetch', { url: 'nonsense' }));
    assert.deepStrictEqual(folderRules(path.join(data, 'missing.json'), work), []);
    fs.writeFileSync(rulesFile, 'not json'); addFolderRule(rulesFile, '/x', { toolName: 'mcp__a__b' }); addFolderRule(rulesFile, '/x', { toolName: 'mcp__a__b' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(rulesFile, 'utf8')).folders, { '/x': [{ toolName: 'mcp__a__b' }] }); // no duplicates
  } finally { api.close(); }
});

test('prompt caching: the same prefix every turn, cache markers where a service needs them, dropped where one refuses them', async () => {
  const { cacheStyle } = require('../src/server/providers/compat');
  assert.strictEqual(cacheStyle('https://api.openai.com/v1', 'gpt-5'), 'key');
  assert.strictEqual(cacheStyle('https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4.5'), 'control');
  assert.strictEqual(cacheStyle('https://openrouter.ai/api/v1', 'openai/gpt-5'), null);
  assert.strictEqual(cacheStyle('https://api.deepseek.com', 'deepseek-chat'), null); assert.strictEqual(cacheStyle('http://localhost:11434/v1', 'anthropic/x'), null);
  const work = tmp('cache-work'), dir = tmp('cache-sessions');
  let refuse = false;
  const marked = j => JSON.stringify(j).includes('cache_control') || 'prompt_cache_key' in j;
  const api = await scriptedApi(j => (refuse && marked(j) ? { status: 400, error: 'Unrecognized request argument supplied: cache_control' } : lastRole(j) === 'user' ? { calls: [['LS', {}]] } : { content: 'ok' }));
  const turn = turnWith(api, { dir, work });
  try {
    // Nothing in the instructions or the tool list varies from request to request or turn to turn.
    let r = await turn('one');
    await turn('two', { sessionId: r.sessionId });
    assert.strictEqual(api.seen.length, 4);
    for (const j of api.seen) { assert.strictEqual(j.messages[0].content, api.seen[0].messages[0].content); assert.strictEqual(JSON.stringify(j.tools), JSON.stringify(api.seen[0].tools)); assert.ok(!marked(j)); }
    assert.strictEqual(JSON.stringify(api.seen[3].messages.slice(0, 4)), JSON.stringify(api.seen[1].messages.slice(0, 4))); // history goes back byte for byte
    // OpenAI: the session is the cache key.
    api.seen.length = 0;
    r = await turn('one', { cache: 'key' });
    assert.deepStrictEqual(api.seen.map(j => j.prompt_cache_key), [r.sessionId, r.sessionId]);
    // Anthropic models through OpenRouter: a marker on the instructions and on the conversation's last message.
    api.seen.length = 0;
    r = await turn('one', { cache: 'control' });
    const [a, b] = api.seen.map(j => j.messages);
    assert.deepStrictEqual(a[0].content, [{ type: 'text', text: api.seen[0].messages[0].content[0].text, cache_control: { type: 'ephemeral' } }]);
    assert.deepStrictEqual(a[1].content, [{ type: 'text', text: 'one', cache_control: { type: 'ephemeral' } }]);
    assert.strictEqual(b[1].content, 'one'); // the marker moves on with the conversation
    assert.deepStrictEqual(b.at(-1).content.at(-1).cache_control, { type: 'ephemeral' }); assert.strictEqual(b.at(-1).role, 'tool');
    assert.strictEqual(JSON.stringify(b).split('cache_control').length - 1, 2);
    assert.ok(!fs.readFileSync(r.file, 'utf8').includes('cache_control')); // a matter of the request, not of the transcript
    // An endpoint that refuses the field: asked again without it, once, and the turn goes on.
    refuse = true; api.seen.length = 0;
    r = await turn('one', { cache: 'control' });
    assert.strictEqual(r.code, 0); assert.deepStrictEqual(api.seen.map(marked), [true, false, false]);
    api.seen.length = 0;
    r = await turn('one', { cache: 'key' });
    assert.strictEqual(r.code, 0); assert.deepStrictEqual(api.seen.map(marked), [true, false, false]);
  } finally { api.close(); }
});

test('more tools: MultiEdit is all or nothing, WebFetch reads a page and asks first where a shell would', async () => {
  const { htmlToText } = require('../src/server/agent/tools');
  const cwd = tmp('more');
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'one two three\n');
  const edit = createTools({ cwd, mode: 'acceptEdits' }), plan = createTools({ cwd, mode: 'plan' });
  let r = await edit.run('MultiEdit', { file_path: 'a.txt', edits: [{ old_string: 'one', new_string: '1' }, { old_string: 'nope', new_string: 'x' }] });
  assert.ok(r.isError); assert.match(r.text, /edit 2/); assert.strictEqual(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'one two three\n');
  r = await edit.run('MultiEdit', { file_path: 'a.txt', edits: [{ old_string: 'one', new_string: '1' }, { old_string: '1 two', new_string: '1 2' }] });
  assert.ok(!r.isError, r.text); assert.strictEqual(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), '1 2 three\n');
  r = await plan.run('MultiEdit', { file_path: 'a.txt', edits: [{ old_string: '1', new_string: 'x' }] });
  assert.ok(r.isError && r.askable);

  assert.strictEqual(htmlToText('<html><head><style>p{}</style><script>evil()</script></head><body><h1>Title</h1><p>A &amp; B <a href="https://x.test/p">link</a></p><ul><li>one</li></ul></body></html>').trim(), 'Title\nA & B link (https://x.test/p)\n- one');
  const srv = http.createServer((req, res) => {
    if (req.url === '/bin') { res.setHeader('content-type', 'application/octet-stream'); return res.end(Buffer.from([0, 1, 2])); }
    res.setHeader('content-type', 'text/html'); res.end('<p>Hello <b>page</b></p>');
  });
  await new Promise(res => srv.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    r = await edit.run('WebFetch', { url: url + '/doc' });
    assert.ok(!r.isError, r.text); assert.match(r.text, /^200 .*\n\nHello page$/);
    assert.ok((await edit.run('WebFetch', { url: url + '/bin' })).isError);
    assert.ok((await edit.run('WebFetch', { url: 'file:///etc/passwd' })).isError); assert.ok((await edit.run('WebFetch', { url: 'nonsense' })).isError);
    // Read only, and an agent another agent started: the user is asked first (and with nobody to ask, it is refused).
    r = await plan.run('WebFetch', { url });
    assert.ok(r.isError && r.askable); assert.match(r.text, /permission/);
    r = await createTools({ cwd, mode: 'acceptEdits', shell: false }).run('WebFetch', { url });
    assert.ok(r.isError && r.askable);
    assert.ok(!(await plan.run('WebFetch', { url }, { approved: true })).isError);
    // The mode can change under a running turn's tools.
    assert.strictEqual(plan.setMode('nonsense'), 'plan'); assert.strictEqual(plan.setMode('acceptEdits'), 'acceptEdits');
    assert.ok(!(await plan.run('WebFetch', { url })).isError);
  } finally { srv.close(); }
});

test('a suggested next message after a reply read from a warm cache, while the input is open', async () => {
  const work = tmp('sug-work'), dir = tmp('sug-sessions');
  let warm = true;
  const api = await scriptedApi(j => {
    const usage = warm ? { prompt_tokens: 5000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 4800 } } : { prompt_tokens: 50000, completion_tokens: 20 };
    return /^\[Not from the user\] Suggest/.test(j.messages.at(-1).content) ? { content: '"run the tests"', usage } : { content: 'done', usage };
  });
  const turn = turnWith(api, { dir, work });
  try {
    let lines = liveLines();
    let r = await turn('do it', { suggest: true, pricing: { inputTokens: 1, outputTokens: 1 } }, { lines, onEvent: e => { if (e.type === 'suggestion') lines.end(); } });
    assert.deepStrictEqual(r.events.filter(e => e.type === 'suggestion').map(e => e.text), ['run the tests']);
    assert.ok(r.events.findIndex(e => e.type === 'suggestion') > r.events.findIndex(e => e.type === 'result'));
    // The same conversation and tools plus the question (so it is read from the cache); not part of the conversation afterwards, but paid for.
    assert.strictEqual(JSON.stringify(api.seen[1].messages.slice(0, -1)), JSON.stringify([...api.seen[0].messages, { role: 'assistant', content: 'done' }]));
    const recs = sessions.readRecords(r.file);
    assert.deepStrictEqual(sessions.apiMessages(recs).map(m => m.role), ['user', 'assistant']);
    assert.strictEqual(sessions.sessionCost(r.file, () => null, replyUsdOf).byModel['fake-1'].replies, 2);
    // Not on a cold cache, not when it was not asked for, and not when the input is closed already.
    api.seen.length = 0; warm = false; lines = liveLines();
    r = await turn('do it', { suggest: true }, { lines, onEvent: e => { if (e.type === 'result') setTimeout(() => lines.end(), 50); } });
    assert.strictEqual(api.seen.length, 1);
    warm = true; api.seen.length = 0;
    await turn('do it', { suggest: true });
    await turn('do it', {}, { lines: liveLines() });
    assert.strictEqual(api.seen.length, 2);
    // A message that comes in meanwhile wins: the suggestion is dropped.
    api.seen.length = 0; lines = liveLines();
    r = await turn('do it', { suggest: true }, { lines, onEvent: e => { if (e.type === 'result' && !lines.sent) { lines.sent = true; lines.push({ type: 'user', text: 'next' }); } else if (e.type === 'result') lines.end(); } });
    assert.deepStrictEqual(r.events.filter(e => e.type === 'user' && e.pushed).map(e => e.message.content), ['next']);
  } finally { api.close(); }
});

test('background commands: started and left running, their end told to the model, stopped with the turn', { skip: process.platform === 'win32' }, async () => {
  const work = tmp('bg-work'), dir = tmp('bg-sessions');
  // The tools: start, read what it printed, stop; only where the caller can look after it.
  const t = createTools({ cwd: work, mode: 'acceptEdits' });
  const ended = [];
  t.onTaskEnd = x => ended.push([x.id, x.done.code, x.done.killed]);
  let r = await t.run('Bash', { command: 'echo early; sleep 30', run_in_background: true });
  assert.ok(r.isError); assert.match(r.text, /not available here/);
  const outs = [];
  r = await t.run('Bash', { command: 'echo early; sleep 30', run_in_background: true }, { background: true, onOutput: s => outs.push(s) });
  assert.deepStrictEqual(r.background, { id: 'bash_1', command: 'echo early; sleep 30' }); assert.strictEqual(t.running(), 1);
  for (let i = 0; i < 100 && !outs.length; i++) await new Promise(res => setTimeout(res, 20));
  assert.match((await t.run('BashOutput', { bash_id: 'bash_1' })).text, /^bash_1 is running: echo early; sleep 30\nearly$/);
  assert.match((await t.run('BashOutput', { bash_id: 'bash_1' })).text, /\(no new output\)/); // only what is new
  assert.ok((await t.run('BashOutput', { bash_id: 'bash_9' })).isError);
  assert.strictEqual((await t.run('KillShell', { shell_id: 'bash_1' })).text, 'Stopped bash_1.');
  for (let i = 0; i < 100 && !ended.length; i++) await new Promise(res => setTimeout(res, 20));
  assert.deepStrictEqual(ended, [['bash_1', null, true]]); assert.strictEqual(t.running(), 0);
  assert.ok((await createTools({ cwd: work, mode: 'plan' }).run('Bash', { command: 'echo x', run_in_background: true }, { background: true })).askable); // the mode's limits hold

  const api = await scriptedApi(j => {
    const last = j.messages.at(-1);
    if (last.role === 'user' && last.content === 'serve') return { calls: [['Bash', { command: 'sleep 0.6; echo finished', run_in_background: true }]] };
    if (last.role === 'user' && last.content === 'leave it') return { calls: [['Bash', { command: 'sleep 1; touch late.txt', run_in_background: true }]] };
    if (last.role === 'user' && /^<task-notification>/.test(last.content)) return { content: 'saw it end' };
    return { content: 'started' };
  });
  const turn = turnWith(api, { dir, work });
  try {
    // With the input open the turn stays while the command runs, and its end starts a new reply.
    const lines = liveLines();
    let n = 0;
    r = await turn('serve', { permissionMode: 'acceptEdits' }, { lines, onEvent: e => { if (e.type === 'result' && ++n === 2) lines.end(); } });
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(r.events.filter(e => e.type === 'result').map(e => e.result), ['started', 'saw it end']);
    const call = r.events.find(e => e.type === 'assistant').message.content.find(b => b.type === 'tool_use');
    assert.strictEqual(call.input.run_in_background, true);
    assert.deepStrictEqual(r.events.find(e => e.type === 'user' && e.detail).detail, { backgroundTaskId: 'bash_1' });
    assert.deepStrictEqual(r.events.filter(e => e.type === 'task').map(e => [e.id, e.status, e.tool, e.kind]), [['bash_1', 'started', call.id, 'local_bash'], ['bash_1', 'completed', call.id, 'local_bash']]);
    assert.deepStrictEqual(r.events.filter(e => e.type === 'bgtasks').map(e => e.count), [1, 0]); // what keeps Prompter from closing the input meanwhile
    assert.ok(r.events.some(e => e.type === 'tooloutput' && e.tool === call.id && /finished/.test(e.append)));
    // The notice: after the first result, a new reply announced by init, told to the model with the output's end.
    const types = r.events.map(e => e.type), secondInit = types.lastIndexOf('init');
    assert.ok(secondInit > types.indexOf('result'));
    const notice = api.seen[2].messages.at(-1).content;
    assert.match(notice, new RegExp(`<tool-use-id>${call.id}</tool-use-id>\\n<status>completed</status>`)); assert.match(notice, /ended with exit code 0[\s\S]*finished/);
    assert.ok(!r.events.some(e => e.type === 'user' && e.pushed)); // not a message of the user's
    // Without live input the turn ends with its reply, and the command with it.
    r = await turn('leave it', { permissionMode: 'acceptEdits' });
    assert.strictEqual(r.code, 0); assert.strictEqual(r.events.filter(e => e.type === 'result').length, 1);
    await new Promise(res => setTimeout(res, 1400));
    assert.ok(!fs.existsSync(path.join(work, 'late.txt')));
  } finally { api.close(); }
});

test('an MCP tool\'s image is shown to the model; a server that wants the model to speak after a tool result gets that', async () => {
  const dataDir = tmp('mcpimg-data'), work = tmp('mcpimg-work'), dir = sessions.sessionsDir(dataDir, 'fake'), bin = tmp('mcpimg-mcp'), script = path.join(bin, 'mcp.js');
  fs.mkdirSync(path.join(dataDir, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'secrets.json'), 'sk-leak');
  fs.writeFileSync(script, `
require('readline').createInterface({ input: process.stdin }).on('line', l => {
  const m = JSON.parse(l); if (m.id == null) return;
  let result = {};
  if (m.method === 'tools/list') result = { tools: [{ name: 'shot', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] };
  if (m.method === 'tools/call') result = { content: [{ type: 'text', text: 'the window' }, { type: 'image', data: ${JSON.stringify(PNG.toString('base64'))}, mimeType: 'image/png' }, { type: 'image', data: 'AAAA', mimeType: 'application/x-evil' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});`);
  let strict = false;
  const api = await scriptedApi(j => {
    if (strict && j.messages.some((m, i) => i > 0 && m.role === 'user' && j.messages[i - 1].role === 'tool')) return { status: 400, error: "Unexpected role 'user' after role 'tool'" };
    return lastRole(j) === 'user' && j.messages.at(-1).content === 'look' ? { calls: [['mcp__prompter__shot', {}]] } : { content: 'seen' };
  });
  const turn = turnWith(api, { dir, work });
  const spec = { dataDir, denyDirs: [dataDir], mcpServers: { prompter: { command: process.execPath, args: [script] } } };
  try {
    let r = await turn('look', spec);
    assert.strictEqual(r.code, 0);
    const after = api.seen[1].messages.slice(-2);
    assert.deepStrictEqual(after.map(m => m.role), ['tool', 'user']);
    assert.strictEqual(after[1].content.filter(p => p.type === 'image_url').length, 1); // the PNG; not the type no vision API takes
    assert.strictEqual(after[1].content.find(p => p.type === 'image_url').image_url.url, `data:image/png;base64,${PNG.toString('base64')}`);
    // Kept as a file beside the user's attachments, by path in the transcript; nothing else of the data dir opens with it.
    const rec = sessions.readRecords(r.file).find(x => x.t === 'msg' && x.m.role === 'tool');
    assert.strictEqual(rec.images.length, 1); assert.ok(rec.images[0].path.startsWith(fs.realpathSync(path.join(dataDir, 'attachments')) + path.sep));
    assert.deepStrictEqual(fs.readFileSync(rec.images[0].path), PNG);
    assert.ok(!fs.readFileSync(r.file, 'utf8').includes(PNG.toString('base64')));
    // user-after-tool refused: the same request again with a line of the model's in between.
    strict = true; api.seen.length = 0;
    r = await turn('look', spec);
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(api.seen.at(-1).messages.slice(-3).map(m => m.role), ['tool', 'assistant', 'user']);
  } finally { api.close(); }
});

// ---- settings and options every provider has, by the built-in agent's own means

const agentMessage = (title, id, text) => `Message from me for the agent "${title}" (agent id ${id}):\n\n${text}\n\nPass this on to that agent now with SendMessage (to: "${id}"), word for word. If it has already finished, that continues it. Then carry on with what you were doing.`;

test('Prompter\'s settings: thinking text and sub-agents\' work can be hidden; a sub-agent is a task and takes a message meant for it', async () => {
  const work = tmp('set-work'), dir = tmp('set-sessions');
  const isSub = j => /You are a sub-agent/.test(j.messages[0].content);
  let gate = null;
  const api = await scriptedApi(async j => {
    const last = j.messages.at(-1);
    if (isSub(j)) {
      if (last.role === 'user' && /^look/.test(last.content)) { await gate; return { reasoning: 'sub thinks', calls: [['LS', {}]], usage: { prompt_tokens: 40, completion_tokens: 4 } }; }
      return { content: last.role === 'user' ? `heard: ${last.content.split('\n').pop()}` : 'looked', usage: { prompt_tokens: 60, completion_tokens: 6 } };
    }
    if (last.role === 'user') return /^Message for the sub-agent/.test(last.content) ? { content: 'noted' } : { reasoning: 'let me think', calls: [['Agent', { description: 'Look around', prompt: 'look around' }]] };
    return { content: 'done' };
  });
  const turn = turnWith(api, { dir, work });
  try {
    // Shown (the default): thinking streams and is kept, the agent's steps go to the chat.
    gate = Promise.resolve();
    let r = await turn('go', { pricing: { inputTokens: 1, outputTokens: 1 } });
    assert.ok(r.events.some(e => e.type === 'delta' && e.kind === 'thinking' && e.text === 'let me think'));
    assert.strictEqual(r.events.find(e => e.type === 'assistant').message.content[0].type, 'thinking');
    assert.ok(r.events.some(e => e.type === 'sub' && e.message.content.some(b => b.type === 'thinking')));
    // The agent is one of the chat's tasks, under the step that started it.
    const parent = r.events.find(e => e.type === 'assistant').message.content.find(b => b.type === 'tool_use').id;
    const tasks = r.events.filter(e => e.type === 'task');
    assert.deepStrictEqual(tasks.map(t => [t.id, t.status, t.kind, t.tool]), [['agent_1', 'started', 'local_agent', parent], ['agent_1', 'progress', 'local_agent', parent], ['agent_1', 'completed', 'local_agent', parent]]);
    assert.strictEqual(tasks[0].description, 'Look around'); assert.strictEqual(tasks[2].tools, 1);

    // Hidden: nothing of the thinking is shown or kept (the counter still moves), and of the agent only its result.
    r = await turn('go', { thinking: false, subagentText: false, pricing: { inputTokens: 1, outputTokens: 1 } });
    assert.ok(!r.events.some(e => e.type === 'delta' && e.kind === 'thinking')); assert.ok(r.events.some(e => e.type === 'delta' && e.kind === 'tick' && e.chars === 'let me think'.length));
    assert.ok(!JSON.stringify(r.events).includes('let me think') && !fs.readFileSync(r.file, 'utf8').includes('thinks'));
    assert.ok(!r.events.some(e => e.type === 'sub')); assert.match(r.results[0].content, /^looked/);
    const recs = sessions.readRecords(r.file);
    assert.ok(!recs.some(x => x.t === 'sub')); assert.strictEqual(recs.filter(x => x.t === 'aux' && x.kind === 'sub').length, 2);
    const cost = sessions.sessionCost(r.file, () => null, replyUsdOf);
    assert.ok(Math.abs(cost.subagents - (44 + 66) / 1e6) < 1e-12); assert.ok(Math.abs(r.result.cost - cost.total) < 1e-12); // what it cost is still counted, apart

    // A message for the running agent goes to it, as its next user message after the step in progress.
    api.seen.length = 0;
    let open = null; gate = new Promise(res => { open = res; });
    const lines = liveLines(), msg = agentMessage('Look around', 'agent_1', 'be quick');
    r = await turn('go', {}, { lines, onEvent: e => { if (e.type === 'task' && e.status === 'started') { lines.push({ type: 'user', text: msg }); setTimeout(open, 40); } if (e.type === 'result') lines.end(); } });
    const subs = api.seen.filter(isSub);
    assert.deepStrictEqual(subs[1].messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'user']); assert.match(subs[1].messages.at(-1).content, /be quick$/);
    assert.match(r.results[0].content, /^heard: be quick/);
    assert.deepStrictEqual(r.events.filter(e => e.type === 'user' && e.pushed).map(e => e.message.content), [msg]); // told in the words it was sent in (runs.js matches on them)
    assert.ok(!api.seen.filter(j => !isSub(j)).some(j => j.messages.some(m => m.role === 'user' && /be quick/.test(m.content)))); // not the session's agent's to pass on
    // One for an agent that is not running comes to the session's agent, said so.
    api.seen.length = 0;
    r = await turn(agentMessage('Look around', 'agent_7', 'too late'));
    assert.match(api.seen[0].messages.at(-1).content, /^Message for the sub-agent "Look around", which is not running any more[\s\S]*too late$/);
  } finally { api.close(); }
});

test('rate-limit headers become limit windows; prices come from the tables, by tier and prompt size', async () => {
  const { rateLimitsOf, resetAt, replyUsd } = require('../src/server/agent/chat');
  const { PRICES, typedPrices } = require('../src/server/providers/compat');
  assert.deepStrictEqual(['6m0s', '2m59.56s', '20ms', '1s', '30', '1765000000000', '', 'soon'].map(v => resetAt(v, 1000)), [361000, 180560, 1020, 2000, 31000, 1765000000000, null, null]);
  assert.strictEqual(rateLimitsOf(new Headers({ 'content-type': 'x' })), null);
  assert.deepStrictEqual(rateLimitsOf(new Headers({ 'x-ratelimit-limit-tokens': '18000', 'x-ratelimit-remaining-tokens': '9000', 'x-ratelimit-reset-tokens': '7.66s', 'x-ratelimit-limit-requests': 'many' }), 0), [{ kind: 'tokens', limit: 18000, remaining: 9000, resetsAt: 7660 }]);
  // Tables: a dated variant is the model, an unknown model has no price, a tier or a long prompt its own.
  const gpt = PRICES.openai('gpt-5.1-2025-11-13'), M = { input_tokens: 1e5, cache_read_input_tokens: 1e5, output_tokens: 1e5 };
  assert.deepStrictEqual([gpt.inputTokens, gpt.promptCacheReadTokens, gpt.outputTokens, gpt.fast.inputTokens, gpt.flex.outputTokens], [1.25, 0.125, 10, 2.5, 5]);
  assert.strictEqual(PRICES.openai('gpt-99'), null); assert.strictEqual(PRICES.openai('constructor'), null); assert.strictEqual(PRICES.groq('llama-3.3-70b-versatile'), null);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  near(replyUsd(M, gpt), 0.125 + 0.0125 + 1); near(replyUsd(M, gpt, 'default'), 1.1375); near(replyUsd(M, gpt, 'priority'), 2.275); near(replyUsd(M, gpt, 'flex'), 0.56875);
  assert.strictEqual(replyUsd({ input_tokens: 272001, output_tokens: 1 }, gpt), null); assert.strictEqual(replyUsd({ input_tokens: 272001, output_tokens: 1 }, gpt, 'priority'), null); // long-context prices are not in the table
  assert.strictEqual(PRICES.openai('gpt-5.2-pro').fast, undefined);
  const grok = PRICES.xai('grok-4.3');
  near(replyUsd({ input_tokens: 199999, output_tokens: 0 }, grok), 199999 * 1.25 / 1e6); near(replyUsd({ input_tokens: 100000, cache_read_input_tokens: 100000, output_tokens: 1000 }, grok), (100000 * 2.5 + 100000 * 0.4 + 1000 * 5) / 1e6);
  assert.strictEqual(PRICES.google('models/gemini-3.8-flash', Date.UTC(2026, 11, 8)).inputTokens, 0.75); assert.strictEqual(PRICES.google('gemini-3.8-flash', Date.UTC(2027, 0, 2)).inputTokens, 1.5);
  assert.strictEqual(PRICES.google('gemini-4-carbon').fast.outputTokens, 36); assert.strictEqual(PRICES.google('gemini-2.5-pro'), null);
  assert.deepStrictEqual(PRICES.mistral('mistral-large-4-0'), { inputTokens: 0.7, promptCacheReadTokens: 0.07, outputTokens: 2.1 }); assert.deepStrictEqual(PRICES.groq('qwen/qwen3.8-27b'), { inputTokens: 0.8, outputTokens: 4 });
  // Prices the user typed for an endpoint: for every model, or for one.
  const typed = typedPrices('1 / 0.1 / 4, Big=10/30, junk');
  assert.deepStrictEqual([typed('any'), typed('big')], [{ inputTokens: 1, promptCacheReadTokens: 0.1, outputTokens: 4 }, { inputTokens: 10, outputTokens: 30 }]);
  assert.strictEqual(typedPrices('free'), null); assert.strictEqual(typedPrices(''), null);

  const dataDir = tmp('lim-data'), work = tmp('lim-work');
  let tier = 'priority';
  const api = await scriptedApi(() => ({ content: 'hi', top: { service_tier: tier }, headers: { 'x-ratelimit-limit-requests': '200', 'x-ratelimit-remaining-requests': '150', 'x-ratelimit-reset-requests': '1s', 'x-ratelimit-limit-tokens': '1000', 'x-ratelimit-remaining-tokens': '100', 'x-ratelimit-reset-tokens': '6m0s' } }), [{ id: 'gpt-5.1' }, { id: 'gpt-5.2-pro' }]);
  try {
    const store = { state: { modelStatus: {}, prefs: { autoTitle: false }, pins: [], customProviders: [{ id: 'custom-x', name: 'X', baseUrl: api.url }] }, save() {}, setListFlag() {} };
    const reg = createProviders({ dataDir, store });
    const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: id => reg.get(id) });
    for (const id of ['openai', 'groq', 'google']) { reg.config.set(id, { enabled: true, baseUrl: api.url }); reg.config.setKey(id, 'sk-x'); }
    reg.config.set('custom-x', { enabled: true });
    // Which providers have what, and a true reason where one has not.
    const caps = id => reg.get(id).capabilities, why = id => reg.get(id).missing;
    assert.deepStrictEqual(['openai', 'groq', 'venice', 'deepseek', 'custom-x'].map(id => caps(id).rateLimits), [true, true, true, false, false]);
    assert.deepStrictEqual(['openai', 'google', 'groq', 'custom-x'].map(id => caps(id).fastMode), [true, true, false, false]);
    assert.deepStrictEqual(['openai', 'xai', 'mistral', 'groq', 'google', 'lmstudio', 'custom-x'].map(id => caps(id).costs), [true, true, true, true, true, false, false]);
    assert.match(why('custom-x').rateLimits, /no rate-limit headers/); assert.match(why('lmstudio').costs, /states no prices/); assert.match(why('lmstudio').effort, /LM Studio/); assert.strictEqual(why('openai').fastMode, undefined);
    // Fast mode: the faster tier for a model that has a price on it, priced by the tier the reply names.
    const openai = reg.get('openai');
    const listed = (await openai.listModels({})).models;
    assert.ok(listed.find(m => m.id === 'gpt-5.1').pricing.fast); assert.ok(!listed.find(m => m.id === 'gpt-5.2-pro').pricing.fast); // the picker offers Fast mode per model
    let spec = await openai.buildTurn({ text: 'hi', cwd: work, model: 'gpt-5.1', fast: true }, {});
    assert.strictEqual(JSON.parse(spec.input).tier, 'priority'); assert.ok(spec.displayArgs.includes('service_tier=priority'));
    let r = await runs.wait(runs.start(openai, { cwd: work }, spec));
    assert.strictEqual(api.seen.at(-1).service_tier, 'priority');
    near(r.events.find(e => e.type === 'result').cost, (100 * 2.5 + 10 * 20) / 1e6);
    tier = 'default'; // the service fell back to the standard tier: standard prices
    r = await runs.wait(runs.start(openai, { cwd: work }, await openai.buildTurn({ text: 'hi', cwd: work, model: 'gpt-5.1', fast: true }, {})));
    near(r.events.find(e => e.type === 'result').cost, (100 * 1.25 + 10 * 10) / 1e6);
    assert.strictEqual(JSON.parse((await openai.buildTurn({ text: 'hi', cwd: work, model: 'gpt-5.2-pro', fast: true }, {})).input).tier, undefined); // no price on that tier: not asked for
    assert.strictEqual(JSON.parse((await openai.buildTurn({ text: 'hi', cwd: work, model: 'gpt-5.1' }, {})).input).tier, undefined);
    // The reply's headers, as windows of this provider (what is used, in percent), marked as request-rate limits.
    const kept = store.state.rateLimits.openai;
    assert.deepStrictEqual(kept.windows.map(w => [w.key, w.label, Math.round(w.percent), w.rate]), [['openai:requests', 'Requests', 25, true], ['openai:tokens', 'Tokens', 90, true]]);
    assert.ok(kept.windows[1].resetsAt > Date.now() + 300000); assert.strictEqual(kept.source, 'headers');
    assert.ok(!r.events.some(e => e.type === 'ratelimits')); // Prompter's own bookkeeping, not a chat event
    const groq = reg.get('groq');
    await runs.wait(runs.start(groq, { cwd: work }, await groq.buildTurn({ text: 'hi', cwd: work, model: 'gpt-5.1' }, {})));
    assert.deepStrictEqual(store.state.rateLimits.groq.windows.map(w => w.label), ['Requests per day', 'Tokens per minute']); // the periods its documentation names
    // An endpoint not known to send them has them once a reply did.
    const custom = reg.get('custom-x');
    await runs.wait(runs.start(custom, { cwd: work }, await custom.buildTurn({ text: 'hi', cwd: work, model: 'gpt-5.1' }, {})));
    assert.strictEqual(custom.capabilities.rateLimits, true); assert.strictEqual(custom.missing.rateLimits, undefined); assert.strictEqual(store.state.rateLimits['custom-x'].windows.length, 2);
    // And prices once the user typed some.
    reg.config.set('custom-x', { prices: '2 / 8' });
    assert.strictEqual(custom.capabilities.costs, true); assert.strictEqual(custom.missing.costs, undefined);
    assert.deepStrictEqual(JSON.parse((await custom.buildTurn({ text: 'hi', cwd: work, model: 'gpt-5.1' }, {})).input).pricing, { inputTokens: 2, outputTokens: 8 });
  } finally { api.close(); }
});

test('run options: environment for commands, extra request fields, fallback models, a spend cap, a step limit', async () => {
  const { checkRequestFields } = require('../src/server/providers/compat');
  const work = tmp('opt-work'), dir = tmp('opt-sessions'), dataDir = tmp('opt-data');
  let answer = null;
  const api = await scriptedApi((j, n) => answer(j, n));
  const turn = turnWith(api, { dir, work });
  try {
    // Extra request fields: an object, as JSON or parsed; what Prompter sets itself cannot be replaced.
    assert.deepStrictEqual(checkRequestFields('{"temperature":0.2,"provider":{"order":["a"]}}'), { temperature: 0.2, provider: { order: ['a'] } });
    assert.strictEqual(checkRequestFields(''), null); assert.strictEqual(checkRequestFields('{}'), null);
    for (const bad of ['[1]', '"x"', '{nope', '{"model":"other"}', '{"messages":[]}', '{"tools":[]}', '{"stream":false}', { stream_options: {} }, 7]) assert.throws(() => checkRequestFields(bad), JSON.stringify(bad));
    answer = j => (lastRole(j) === 'user' ? { calls: [['Bash', { command: 'echo "v=$PROMPTER_TEST_VAR"' }]] } : { content: 'ok' });
    // Even a spec that got past the check cannot replace them in the request.
    let r = await turn('go', { permissionMode: 'acceptEdits', env: { PROMPTER_TEST_VAR: 'from-advanced' }, requestFields: { temperature: 0.2, tools: 'none', stream: false, model: 'other' } });
    assert.match(r.results[0].content, /^v=from-advanced/); assert.strictEqual(process.env.PROMPTER_TEST_VAR, undefined); // for the commands only
    assert.strictEqual(api.seen[0].temperature, 0.2); assert.ok(Array.isArray(api.seen[0].tools)); assert.strictEqual(api.seen[0].stream, true); assert.strictEqual(api.seen[0].model, 'fake-1');

    // A model that is not to be had: the reply goes on with the next fallback, at that model's price.
    api.seen.length = 0;
    answer = j => (j.model === 'fake-1' ? { status: 503, error: 'The model is overloaded' } : j.model === 'fake-2' ? { status: 404, error: 'The model `fake-2` does not exist' } : { content: `from ${j.model}` });
    r = await turn('go', { pricing: { inputTokens: 5, outputTokens: 5 }, fallbacks: [{ model: 'fake-2' }, { model: 'fake-3', pricing: { inputTokens: 1, outputTokens: 1 }, contextWindow: 9000 }] });
    assert.strictEqual(r.code, 0); assert.match(r.result.result, /^from fake-3/); assert.match(r.result.result, /fake-1 was not available \(503: The model is overloaded\), so this reply went on with fake-2/);
    assert.deepStrictEqual(api.seen.map(j => j.model), ['fake-1', 'fake-2', 'fake-3']);
    assert.ok(Math.abs(r.result.cost - 110 / 1e6) < 1e-12); assert.strictEqual(sessions.sessionMeta(r.file).model, 'fake-3'); assert.strictEqual(r.result.modelUsage['fake-3'].contextWindow, 9000);
    // Without one (or with an error that is the request's fault) the error stands.
    r = await turn('go'); assert.strictEqual(r.code, 1); assert.match(r.result.result, /overloaded/);
    api.seen.length = 0; answer = () => ({ status: 401, error: 'bad key' });
    r = await turn('go', { fallbacks: [{ model: 'fake-3' }] }); assert.strictEqual(r.code, 1); assert.strictEqual(api.seen.length, 1);

    // A spend cap ends the reply once its calls have cost that much; a step limit after that many model calls.
    api.seen.length = 0; answer = () => ({ calls: [['LS', {}]] });
    r = await turn('go', { pricing: { inputTokens: 10000, outputTokens: 0 }, maxBudgetUsd: 2 }); // $1 a call
    assert.strictEqual(api.seen.length, 2); assert.strictEqual(r.code, 0); assert.match(r.result.result, /reached its spend cap of \$2 \(it cost \$2\.00\)/);
    api.seen.length = 0;
    r = await turn('go', { maxBudgetUsd: 2 }); assert.match(r.result.result, /No price is known for fake-1, so the spend cap does not apply/);
    api.seen.length = 0;
    r = await turn('go', { maxSteps: 3 }); assert.strictEqual(api.seen.length, 3); assert.match(r.result.result, /Stopped after 3 steps/);

    // Through the provider: the options are declared, checked, and travel in the turn.
    const store = { state: { modelStatus: {}, prefs: { autoTitle: false }, pins: [] }, save() {}, setListFlag() {} };
    const reg = createProviders({ dataDir, store });
    reg.config.set('openai', { enabled: true, baseUrl: api.url }); reg.config.setKey('openai', 'sk-x');
    const p = reg.get('openai');
    assert.deepStrictEqual(p.runOptions, ['env', 'fallbackModel', 'maxBudgetUsd', 'maxSteps', 'requestFields']);
    const { checkRunOptions } = require('../src/server/providers/runOptions');
    assert.throws(() => checkRunOptions(p, { env: { NODE_OPTIONS: '--require x' } }));
    const built = JSON.parse((await p.buildTurn(checkRunOptions(p, { text: 'hi', cwd: work, model: 'fake-1', env: { A: '1' }, fallbackModel: 'gpt-5.1, fake-1,gpt-5', maxBudgetUsd: 1.5, maxSteps: 12, requestFields: '{"temperature":0}' }), {})).input);
    assert.deepStrictEqual([built.env, built.maxBudgetUsd, built.maxSteps, built.requestFields, built.fallbacks.map(f => f.model), built.fallbacks[0].pricing.inputTokens], [{ A: '1' }, 1.5, 12, { temperature: 0 }, ['gpt-5.1', 'gpt-5'], 1.25]);
    for (const bad of [{ maxSteps: 0 }, { maxSteps: 2.5 }, { maxSteps: 100000 }, { maxBudgetUsd: -1 }, { maxBudgetUsd: 'lots' }, { fallbackModel: 'a b' }, { requestFields: '{"model":"x"}' }]) await assert.rejects(p.buildTurn({ text: 'hi', cwd: work, model: 'fake-1', ...bad }, {}), JSON.stringify(bad));
  } finally { api.close(); }
});

test('a plan in Read only: the user approves it and the turn goes on in Edit files', async () => {
  const work = tmp('plan-work'), dir = tmp('plan-sessions');
  let plan = '1. Write made.txt';
  const api = await scriptedApi(j => {
    const last = j.messages.at(-1);
    if (last.role === 'user') return { calls: [['ExitPlanMode', { plan }]] };
    if (/approved the plan/.test(last.content)) return { calls: [['Write', { file_path: 'made.txt', content: 'x' }]] };
    return { content: 'ok' };
  });
  const turn = turnWith(api, { dir, work }), mcp = questionMcp();
  try {
    let r = await turn('make the file', mcp.spec);
    assert.ok(toolNames(api.seen[0]).includes('ExitPlanMode')); assert.match(api.seen[0].messages[0].content, /Read only\.[\s\S]*present it with ExitPlanMode/);
    // The plan goes to the user through the approve channel, in Claude Code's input shape (the chat's plan card).
    assert.deepStrictEqual(mcp.asked().map(a => [a.tool_name, a.input]), [['ExitPlanMode', { plan: '1. Write made.txt' }]]);
    assert.ok(!r.results[0].is_error); assert.match(r.results[0].content, /approved the plan[\s\S]*Edit files/);
    // From here the turn is in Edit files: the write runs without another question, and the instructions say so.
    assert.ok(!r.results[1].is_error, r.results[1].content); assert.ok(fs.existsSync(path.join(work, 'made.txt')));
    assert.match(api.seen[1].messages[0].content, /Edit files\./);
    // Rejected: nothing changes, and the mode stays.
    api.seen.length = 0; plan = 'a forbidden plan';
    r = await turn('make the file', mcp.spec);
    assert.ok(r.results[0].is_error); assert.match(r.results[0].content, /did not approve the plan: no/); assert.match(api.seen[1].messages[0].content, /Read only\./);
    // Outside Read only there is nothing to approve, and nobody is asked.
    const n = mcp.asked().length; plan = '1. go';
    r = await turn('make the file', { ...mcp.spec, permissionMode: 'acceptEdits' });
    assert.match(r.results[0].content, /needs no approval/); assert.strictEqual(mcp.asked().length, n);
    // With nobody to ask there is no such tool; nor has a sub-agent one.
    api.seen.length = 0;
    r = await turn('make the file');
    assert.ok(!toolNames(api.seen[0]).includes('ExitPlanMode')); assert.match(r.results[0].content, /no tool called ExitPlanMode/); assert.ok(!/ExitPlanMode/.test(api.seen[0].messages[0].content));
  } finally { api.close(); }
});

// A stand-in for the other endpoints a service has its search on: answers every POST with `reply(path, body)`.
function jsonApi(reply) {
  const seen = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { const body = JSON.parse(b || '{}'); seen.push({ path: req.url, headers: req.headers, body }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(reply(req.url, body))); }); });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ seen, url: `http://127.0.0.1:${srv.address().port}`, close: () => { srv.closeAllConnections(); srv.close(); } })));
}

test('web search: the service\'s own, behind a WebSearch tool, where the service has one', async () => {
  const { searchFor } = require('../src/server/providers/compat');
  const { webSearch } = require('../src/server/agent/chat');
  // Which service searches how, by host; none for a local server or an endpoint nobody knows.
  assert.deepStrictEqual(searchFor('https://openrouter.ai/api/v1', 'x/y'), { model: 'x/y', kind: 'openrouter' });
  assert.deepStrictEqual(searchFor('https://api.openai.com/v1', 'gpt-5.1'), { model: 'gpt-5-search-api', kind: 'openai' });
  assert.deepStrictEqual([searchFor('https://api.groq.com/openai/v1', 'qwen/qwen3.8-27b').model, searchFor('https://api.groq.com/openai/v1', 'openai/gpt-oss-120b').model], ['openai/gpt-oss-20b', 'openai/gpt-oss-120b']);
  assert.deepStrictEqual(searchFor('https://generativelanguage.googleapis.com/v1beta/openai', 'models/gemini-4-neon'), { model: 'gemini-4-neon', kind: 'google' });
  assert.deepStrictEqual(['https://api.venice.ai/api/v1', 'https://api.deepseek.com', 'https://api.x.ai/v1', 'https://api.mistral.ai/v1'].map(u => searchFor(u, 'm').kind), ['venice', 'deepseek', 'xai', 'mistral']);
  for (const none of ['http://localhost:11434/v1', 'http://localhost:1234/v1', 'https://llm.example.com/v1', 'http://api.openai.com/v1', 'https://api.openai.com.evil.test/v1', 'nonsense']) assert.strictEqual(searchFor(none, 'm'), null, none);

  const work = tmp('search-work'), dir = tmp('search-sessions');
  let extra = {};
  const api = await scriptedApi(j => {
    if (j.stream === false) return { content: 'Node 24 is current.', annotations: [{ type: 'url_citation', url_citation: { url: 'https://nodejs.org/en', title: 'Node.js' } }, { type: 'url_citation', url_citation: { url: 'javascript:alert(1)', title: 'bad' } }], usage: { prompt_tokens: 500, completion_tokens: 50 }, ...extra };
    return lastRole(j) === 'user' ? { calls: [['WebSearch', { query: 'latest node', allowed_domains: ['nodejs.org', 'not a domain'] }]] } : { content: 'ok' };
  });
  const turn = turnWith(api, { dir, work }), mcp = questionMcp();
  const search = { kind: 'openrouter', model: 'fake-1', pricing: { inputTokens: 2, outputTokens: 2 } };
  try {
    let r = await turn('what is new', { permissionMode: 'acceptEdits', search, pricing: { inputTokens: 1, outputTokens: 1 } });
    assert.ok(toolNames(api.seen[0]).includes('WebSearch'));
    // The answer with its sources is the tool's result (http links only).
    assert.ok(!r.results[0].is_error, r.results[0].content); assert.strictEqual(r.results[0].content, 'Node 24 is current.\n\nSources:\n- Node.js: https://nodejs.org/en');
    // The search is one request of its own to the same service: the plugin, no tools, the query.
    const asked = api.seen.find(j => j.stream === false);
    assert.deepStrictEqual(asked.plugins, [{ id: 'web', include_domains: ['nodejs.org'] }]); assert.strictEqual(asked.tools, undefined); assert.match(asked.messages[0].content, /latest node$/);
    // What it cost is counted with the reply and the session, at the price of the model that searched.
    const aux = sessions.readRecords(r.file).find(x => x.t === 'aux' && x.kind === 'search');
    assert.ok(Math.abs(aux.cost - 550 * 2 / 1e6) < 1e-12); assert.ok(Math.abs(r.result.cost - (550 * 2 + 220) / 1e6) < 1e-12);
    // It sends the query out: Read only asks first, and refuses with nobody to ask. Without a search service there is no such tool.
    api.seen.length = 0;
    r = await turn('what is new', { search });
    assert.ok(r.results[0].is_error); assert.match(r.results[0].content, /needs the user's permission/); assert.ok(!api.seen.some(j => j.stream === false));
    r = await turn('what is new', { ...mcp.spec, search });
    assert.ok(!r.results[0].is_error); assert.deepStrictEqual(mcp.asked().map(a => a.tool_name), ['WebSearch']);
    api.seen.length = 0;
    r = await turn('what is new', { permissionMode: 'acceptEdits' });
    assert.ok(!toolNames(api.seen[0]).includes('WebSearch')); assert.match(r.results[0].content, /no tool called WebSearch/);

    // Each service's own request, and where its sources are read from.
    const via = (kind, model = 'm') => webSearch({ kind, baseUrl: api.url, apiKey: 'k', model, query: 'q', blocked: ['x.test'] });
    api.seen.length = 0; extra = { top: { venice_parameters: { web_search_citations: [{ title: 'V', url: 'https://v.test/a' }] } } };
    let s = await via('venice');
    assert.deepStrictEqual(api.seen[0].venice_parameters, { enable_web_search: 'on', enable_web_citations: true }); assert.ok(s.sources.some(x => x.url === 'https://v.test/a')); assert.match(api.seen[0].messages[0].content, /Use no results from: x\.test\./);
    extra = {};
    await via('deepseek', 'deepseek-flash'); assert.deepStrictEqual(api.seen.at(-1).tools, [{ type: 'deepseek_web_search' }]);
    await via('groq', 'openai/gpt-oss-20b'); assert.deepStrictEqual([api.seen.at(-1).tools, api.seen.at(-1).tool_choice], [[{ type: 'browser_search' }], 'required']);
    await via('openai', 'gpt-5-search-api'); assert.deepStrictEqual([api.seen.at(-1).model, api.seen.at(-1).tools, api.seen.at(-1).stream], ['gpt-5-search-api', undefined, false]);
    await assert.rejects(via('nothing'));
  } finally { api.close(); }
  // The services that have search on another endpoint of their API (same key, same host).
  const other = await jsonApi(p => (/\/responses$/.test(p) ? { model: 'grok', output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: 'X says hi', annotations: [{ type: 'url_citation', url: 'https://x.test/1', title: 'One' }] }] }], citations: ['https://x.test/2'], usage: { input_tokens: 30, output_tokens: 5, input_tokens_details: { cached_tokens: 10 } } }
    : /\/conversations$/.test(p) ? { outputs: [{ type: 'tool.execution', name: 'web_search' }, { type: 'message.output', content: [{ type: 'text', text: 'Mistral says ' }, { type: 'tool_reference', tool: 'web_search', title: 'Ref', url: 'https://m.test/r' }, { type: 'text', text: 'hi' }] }], usage: { prompt_tokens: 20, completion_tokens: 4 } }
      : { candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'Gemini says hi' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://g.test/1', title: 'G' } }] } }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, thoughtsTokenCount: 2 } }));
  try {
    const via = (kind, base, model = 'm') => webSearch({ kind, baseUrl: other.url + base, apiKey: 'sk-search', model, query: 'q' });
    let s = await via('xai', '/v1');
    assert.deepStrictEqual([other.seen[0].path, other.seen[0].body.tools, other.seen[0].headers.authorization], ['/v1/responses', [{ type: 'web_search' }], 'Bearer sk-search']);
    assert.deepStrictEqual([s.text, s.sources.map(x => x.url), normalizeUsage(s.usage)], ['X says hi', ['https://x.test/1', 'https://x.test/2'], { input_tokens: 20, cache_read_input_tokens: 10, output_tokens: 5 }]);
    s = await via('mistral', '/v1');
    assert.deepStrictEqual([other.seen[1].path, other.seen[1].body.tools, typeof other.seen[1].body.inputs], ['/v1/conversations', [{ type: 'web_search' }], 'string']);
    assert.deepStrictEqual([s.text, s.sources], ['Mistral says hi', [{ url: 'https://m.test/r', title: 'Ref' }]]);
    s = await via('google', '/v1beta/openai', 'gemini-4-neon');
    assert.deepStrictEqual([other.seen[2].path, other.seen[2].body.tools, other.seen[2].headers['x-goog-api-key'], other.seen[2].headers.authorization], ['/v1beta/models/gemini-4-neon:generateContent', [{ google_search: {} }], 'sk-search', undefined]);
    assert.deepStrictEqual([s.text, s.sources, normalizeUsage(s.usage).output_tokens], ['Gemini says hi', [{ url: 'https://g.test/1', title: 'G' }], 5]);
  } finally { other.close(); }
});

test('NotebookEdit: one cell replaced, inserted or deleted, under the limits of Edit', async () => {
  const cwd = tmp('nb'), outside = tmp('nb-out'), file = path.join(cwd, 'a.ipynb');
  const nb = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = (f, cells, minor = 5) => fs.writeFileSync(f, JSON.stringify({ cells, metadata: { kernelspec: { name: 'python3' } }, nbformat: 4, nbformat_minor: minor }, null, 1) + '\n');
  write(file, [{ cell_type: 'markdown', id: 'intro', metadata: {}, source: ['# Title\n', 'text'] }, { cell_type: 'code', execution_count: 3, id: 'c1', metadata: { tags: ['keep'] }, outputs: [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }], source: ['print(1)'] }]);
  const edit = createTools({ cwd, mode: 'acceptEdits' });
  let r = await edit.run('NotebookEdit', { notebook_path: 'a.ipynb', cell_id: 'c1', new_source: 'x = 2\nprint(x)\n' });
  assert.ok(!r.isError, r.text);
  // The source as the notebook keeps it (lines), stale outputs gone, the rest of the cell and the file as they were.
  assert.deepStrictEqual(nb().cells[1], { cell_type: 'code', execution_count: null, id: 'c1', metadata: { tags: ['keep'] }, outputs: [], source: ['x = 2\n', 'print(x)\n'] });
  assert.deepStrictEqual([nb().metadata, nb().nbformat_minor, fs.readFileSync(file, 'utf8').startsWith('{\n "cells"'), fs.readFileSync(file, 'utf8').endsWith('}\n')], [{ kernelspec: { name: 'python3' } }, 5, true, true]);
  r = await edit.run('NotebookEdit', { notebook_path: file, cell_id: 'intro', new_source: 'After the title', cell_type: 'markdown', edit_mode: 'insert' });
  assert.ok(!r.isError, r.text);
  assert.deepStrictEqual(nb().cells.map(c => c.cell_type), ['markdown', 'markdown', 'code']); assert.match(nb().cells[1].id, /^[0-9a-f]{8}$/); assert.deepStrictEqual(nb().cells[1].source, ['After the title']);
  r = await edit.run('NotebookEdit', { notebook_path: file, new_source: 'import os', cell_type: 'code', edit_mode: 'insert' }); // no cell named: at the top
  assert.deepStrictEqual([nb().cells[0].source, nb().cells[0].outputs, nb().cells.length], [['import os'], [], 4]);
  r = await edit.run('NotebookEdit', { notebook_path: file, cell_id: 'intro', new_source: 'print("now code")', cell_type: 'code' }); // a cell can change its type
  assert.deepStrictEqual([nb().cells[1].cell_type, nb().cells[1].id, nb().cells[1].outputs], ['code', 'intro', []]);
  r = await edit.run('NotebookEdit', { notebook_path: file, cell_id: 'c1', new_source: '', edit_mode: 'delete' });
  assert.ok(!r.isError); assert.ok(!nb().cells.some(c => c.id === 'c1')); assert.strictEqual(nb().cells.length, 3);
  // A notebook without cell ids: cells by position.
  const old = path.join(cwd, 'old.ipynb');
  write(old, [{ cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: 'a = 1' }, { cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: 'b = 2' }], 4);
  r = await edit.run('NotebookEdit', { notebook_path: old, cell_id: 'cell-1', new_source: 'b = 3\nc = 4' });
  const o = JSON.parse(fs.readFileSync(old, 'utf8'));
  assert.deepStrictEqual([o.cells[0].source, o.cells[1].source, o.cells[1].id], ['a = 1', 'b = 3\nc = 4', undefined]); // a notebook that keeps sources as strings keeps doing so
  // What is refused, and nothing written then.
  const before = fs.readFileSync(file, 'utf8');
  for (const [args, re] of [[{ cell_id: 'nope', new_source: 'x' }, /no cell nope/], [{ new_source: 'x' }, /cell_id is required/], [{ cell_id: 'intro', new_source: 'x', edit_mode: 'insert' }, /cell_type is required/], [{ cell_id: 'intro', new_source: 'x', edit_mode: 'shuffle' }, /edit_mode/], [{ cell_id: 'intro' }, /new_source is required/], [{ cell_id: 'intro', new_source: 'x', cell_type: 'raw' }, /cell_type must be/]]) {
    r = await edit.run('NotebookEdit', { notebook_path: file, ...args }); assert.ok(r.isError); assert.match(r.text, re);
  }
  fs.writeFileSync(path.join(cwd, 'bad.ipynb'), 'not json'); fs.writeFileSync(path.join(cwd, 'a.txt'), '{}');
  assert.match((await edit.run('NotebookEdit', { notebook_path: 'bad.ipynb', cell_id: 'x', new_source: 'x' })).text, /not a notebook/);
  assert.match((await edit.run('NotebookEdit', { notebook_path: 'a.txt', cell_id: 'x', new_source: 'x' })).text, /must be a \.ipynb file/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  // The limits of Edit: Read only changes nothing (and can be asked about), Edit files stays in the folder, Prompter's data stays closed.
  r = await createTools({ cwd, mode: 'plan' }).run('NotebookEdit', { notebook_path: file, cell_id: 'intro', new_source: 'x' });
  assert.ok(r.isError && r.askable); assert.match(r.text, /Read only/);
  write(path.join(outside, 'o.ipynb'), [{ cell_type: 'code', id: 'a', metadata: {}, outputs: [], execution_count: null, source: [] }]);
  r = await edit.run('NotebookEdit', { notebook_path: path.join(outside, 'o.ipynb'), cell_id: 'a', new_source: 'x' });
  assert.ok(r.isError && r.askable); assert.match(r.text, /outside the session folder/);
  r = await createTools({ cwd, mode: 'bypassPermissions', deny: [outside] }).run('NotebookEdit', { notebook_path: path.join(outside, 'o.ipynb'), cell_id: 'a', new_source: 'x' });
  assert.ok(r.isError && !r.askable); assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(outside, 'o.ipynb'), 'utf8')).cells[0].source, []);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('"Always allow in this folder" rules can be listed and taken back', async () => {
  const { createRouter } = require('../src/server/routes');
  const { createStore } = require('../src/server/store');
  const { addFolderRule, folderRules } = require('../src/server/agent/turn');
  const dataDir = tmp('rules-data'), work = tmp('rules-work'), other = tmp('rules-other'), file = path.join(dataDir, 'agent-permissions.json');
  const store = createStore(dataDir), providers = createProviders({ dataDir, store });
  const route = createRouter({ providers, store, runs: {}, terms: {}, activeBySession: new Map(), dataDir, platformHooks: {}, app: { name: 'Prompter', version: 'test' } });
  const call = async (method, url, body) => { const req = { method, headers: {}, on(ev, fn) { if (ev === 'data' && body) fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } }; const res = { status: 0, body: '', writeHead(c) { this.status = c; }, end(s) { this.body = s || ''; } }; await route(req, res, new URL(url, 'http://localhost')); return { status: res.status, json: res.body ? JSON.parse(res.body) : null }; };
  await call('POST', '/api/providers/ollama', { enabled: true });
  for (const [dir, rule] of [[work, { toolName: 'Bash', ruleContent: 'git status:*' }], [work, { toolName: 'WebSearch' }], [other, { toolName: 'Bash', ruleContent: 'ls:*' }]]) addFolderRule(file, fs.realpathSync(dir), rule);
  const q = `/api/rules?provider=ollama&cwd=${encodeURIComponent(work)}`;
  // The window learns from the provider's data that there is such a list.
  const app = (await call('GET', '/api/app')).json;
  assert.strictEqual(app.providers.find(p => p.id === 'ollama').folderRules, true); assert.strictEqual(app.providers.find(p => p.kind === 'cli').folderRules, false);
  assert.deepStrictEqual((await call('GET', q)).json, { rules: [{ toolName: 'Bash', ruleContent: 'git status:*' }, { toolName: 'WebSearch' }] });
  // Taking one back removes exactly that rule of that folder.
  let r = await call('POST', '/api/rules?provider=ollama', { cwd: work, rule: { toolName: 'Bash', ruleContent: 'git status:*' } });
  assert.deepStrictEqual(r.json, { removed: true, rules: [{ toolName: 'WebSearch' }] });
  assert.deepStrictEqual(folderRules(file, fs.realpathSync(other)), [{ toolName: 'Bash', ruleContent: 'ls:*' }]);
  r = await call('POST', '/api/rules?provider=ollama', { cwd: work, rule: { toolName: 'Bash', ruleContent: 'git status:*' } });
  assert.strictEqual(r.json.removed, false); // not there any more
  r = await call('POST', '/api/rules?provider=ollama', { cwd: work, rule: { toolName: 'WebSearch' } });
  assert.deepStrictEqual([r.json.removed, r.json.rules, Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).folders)], [true, [], [fs.realpathSync(other)]]);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  // Bad requests change nothing; a folder that is not there has no rules; a provider without such rules says so.
  assert.strictEqual((await call('POST', '/api/rules?provider=ollama', { cwd: other })).status, 400);
  assert.deepStrictEqual((await call('GET', '/api/rules?provider=ollama&cwd=/no/such/folder')).json, { rules: [] });
  assert.deepStrictEqual((await call('GET', '/api/rules?provider=ollama&cwd=relative')).json, { rules: [] });
  assert.strictEqual((await call('GET', `/api/rules?provider=${app.providers.find(p => p.kind === 'cli').id}&cwd=${encodeURIComponent(work)}`)).status, 501);
});
