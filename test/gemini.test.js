'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// The Gemini CLI's own home override; the provider reads it on every call, so nothing here
// touches the real ~/.gemini.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-gemini-test-'));
const DATA = path.join(HOME, 'prompter-data');
process.env.GEMINI_CLI_HOME = HOME;
delete process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = path.join(HOME, 'system', 'settings.json'); // keeps /etc out of the tests
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const gemini = require('../src/server/providers/gemini');
const { createTurnParser } = require('../src/server/providers/gemini/stream');
const { mapTool } = require('../src/server/providers/gemini/tools');
const { parseSession } = require('../src/server/providers/gemini/sessions');

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function makeProvider(config = {}, extra = {}) {
  const store = { state: {}, saved: 0, save() { this.saved++; } };
  const provider = gemini.create({ dataDir: DATA, store, config: () => ({ bin: process.execPath, ...config }), ...extra });
  return { provider, store };
}
const TMP = path.join(HOME, '.gemini', 'tmp');
function writeSession(project, name, records) {
  const dir = path.join(TMP, project, 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof records === 'string' ? records : records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

test('tool names and inputs map onto the ones the UI renders', () => {
  assert.deepStrictEqual(mapTool('run_shell_command', { command: 'ls -la', description: 'list' }), { name: 'Bash', input: { command: 'ls -la', description: 'list' } });
  assert.deepStrictEqual(mapTool('read_file', { file_path: '/a/b.js' }), { name: 'Read', input: { file_path: '/a/b.js' } });
  assert.deepStrictEqual(mapTool('read_file', { file_path: '/a/b.js', start_line: 10, end_line: 19 }), { name: 'Read', input: { file_path: '/a/b.js', offset: 10, limit: 10 } });
  assert.deepStrictEqual(mapTool('write_file', { file_path: '/a/c.txt', content: 'hi' }), { name: 'Write', input: { file_path: '/a/c.txt', content: 'hi' } });
  assert.deepStrictEqual(mapTool('replace', { file_path: '/a/c.txt', old_string: 'a', new_string: 'b', instruction: 'x' }), { name: 'Edit', input: { file_path: '/a/c.txt', old_string: 'a', new_string: 'b' } });
  assert.deepStrictEqual(mapTool('glob', { pattern: '**/*.js' }), { name: 'Glob', input: { pattern: '**/*.js' } });
  assert.deepStrictEqual(mapTool('grep_search', { pattern: 'TODO', dir_path: 'src' }), { name: 'Grep', input: { pattern: 'TODO', path: 'src' } });
  assert.deepStrictEqual(mapTool('search_file_content', { pattern: 'TODO', path: 'src', include: '*.js' }), { name: 'Grep', input: { pattern: 'TODO', path: 'src', glob: '*.js' } });
  assert.deepStrictEqual(mapTool('list_directory', { dir_path: '/a' }), { name: 'LS', input: { path: '/a' } });
  assert.deepStrictEqual(mapTool('google_web_search', { query: 'node test' }), { name: 'WebSearch', input: { query: 'node test' } });
  assert.deepStrictEqual(mapTool('web_fetch', { prompt: 'Summarise https://example.com/x. Thanks' }), { name: 'WebFetch', input: { url: 'https://example.com/x', prompt: 'Summarise https://example.com/x. Thanks' } });
  assert.deepStrictEqual(mapTool('write_todos', { todos: [{ description: 'one', status: 'in_progress' }, { description: 'two', status: 'pending' }] }).input.todos,
    [{ content: 'one', status: 'in_progress', activeForm: 'one' }, { content: 'two', status: 'pending', activeForm: 'two' }]);
  // Unknown tools keep their name and arguments; junk never throws.
  assert.deepStrictEqual(mapTool('mcp_prompter_notify', { title: 'x' }), { name: 'mcp_prompter_notify', input: { title: 'x' } });
  assert.deepStrictEqual(mapTool('constructor', null), { name: 'constructor', input: {} });
  assert.deepStrictEqual(mapTool(undefined, 'nope'), { name: 'tool', input: {} });
  assert.deepStrictEqual(mapTool('write_todos', { todos: 'nope' }), { name: 'TodoWrite', input: { todos: [] } });
});

test('stream parser maps a stream-json turn to UI events', () => {
  const parse = createTurnParser();
  const ts = '2026-11-30T10:00:00.000Z';
  const id = '0b5e0c8a-7d0f-4f0e-9a51-2f7f3f2f9c11';
  const feed = o => parse(typeof o === 'string' ? o : JSON.stringify({ timestamp: ts, ...o }));

  const init = feed({ type: 'init', session_id: id, model: 'gemini-3.1-pro-preview' });
  assert.strictEqual(init.sessionId, id);
  assert.deepStrictEqual(init.events, [{ type: 'init', sessionId: id, model: 'gemini-3.1-pro-preview' }]);

  assert.deepStrictEqual(feed({ type: 'message', role: 'user', content: 'fix the bug' }).events, []); // echo of the prompt
  assert.deepStrictEqual(feed('Loaded cached credentials.').events, []);
  assert.deepStrictEqual(feed('[1, 2]').events, []);
  assert.deepStrictEqual(feed({ type: 'something_new', data: 1 }).events, []);

  assert.deepStrictEqual(feed({ type: 'message', role: 'assistant', content: 'Let me ', delta: true }).events,
    [{ type: 'delta', kind: 'start' }, { type: 'delta', kind: 'text', text: 'Let me ' }]);
  assert.deepStrictEqual(feed({ type: 'message', role: 'assistant', content: 'look.', delta: true }).events, [{ type: 'delta', kind: 'text', text: 'look.' }]);

  // A tool call closes the streamed message, then carries the mapped tool.
  const use = feed({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'call_1', parameters: { command: 'npm test' } });
  assert.deepStrictEqual(use.events, [
    { type: 'assistant', message: { role: 'assistant', model: 'gemini-3.1-pro-preview', content: [{ type: 'text', text: 'Let me look.' }] } },
    { type: 'assistant', message: { role: 'assistant', model: 'gemini-3.1-pro-preview', content: [{ type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'npm test' } }] } },
  ]);
  assert.deepStrictEqual(feed({ type: 'tool_result', tool_id: 'call_1', status: 'success', output: '3 passing' }).events,
    [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '3 passing', is_error: false }] } }]);

  feed({ type: 'tool_use', tool_name: 'replace', tool_id: 'call_2', parameters: { file_path: '/p/a.js', old_string: 'x', new_string: 'y' } });
  const denied = feed({ type: 'tool_result', tool_id: 'call_2', status: 'error', error: { type: 'POLICY_VIOLATION', message: 'Tool execution denied by policy.' } });
  assert.deepStrictEqual(denied.events[0].message.content, [{ type: 'tool_result', tool_use_id: 'call_2', content: 'Tool execution denied by policy.', is_error: true }]);

  assert.deepStrictEqual(feed({ type: 'error', severity: 'warning', message: 'Loop detected, stopping execution' }).events, []);
  assert.strictEqual(feed({ type: 'message', role: 'assistant', content: 'Done.', delta: true }).events.length, 2);

  const end = feed({ type: 'result', status: 'success', stats: { total_tokens: 1300, input_tokens: 1200, output_tokens: 100, cached: 800, input: 400, duration_ms: 4321, tool_calls: 2, models: {} } });
  assert.strictEqual(end.events.length, 2);
  assert.deepStrictEqual(end.events[0].message.content, [{ type: 'text', text: 'Done.' }]);
  assert.deepStrictEqual(end.events[1], {
    type: 'result', isError: false, subtype: 'success', result: 'Done.',
    usage: { input_tokens: 400, output_tokens: 100, cache_read_input_tokens: 800 }, durationMs: 4321,
  });
  // One result per turn.
  assert.deepStrictEqual(feed({ type: 'result', status: 'success' }).events, []);
  assert.deepStrictEqual(feed({ type: 'error', severity: 'error', message: 'late' }).events, []);
});

test('stream parser reports failures once', () => {
  let parse = createTurnParser();
  const failed = parse(JSON.stringify({ type: 'result', status: 'error', error: { type: 'Error', message: 'API key not valid' } }));
  assert.deepStrictEqual(failed.events, [{ type: 'result', isError: true, subtype: 'error', result: 'API key not valid', usage: undefined, durationMs: undefined }]);

  parse = createTurnParser();
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'error', severity: 'error', message: 'Maximum session turns exceeded' })).events,
    [{ type: 'result', isError: true, result: 'Maximum session turns exceeded', subtype: 'error' }]);
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'result', status: 'error' })).events, []);

  // Hostile shapes are ignored, never thrown on.
  parse = createTurnParser();
  for (const line of ['', 'null', '"x"', '{"type":"init"}', '{"type":"message","role":"assistant","content":{"a":1},"delta":true}', '{"type":"tool_result"}', '{"type":"result","stats":"x"}'])
    assert.ok(Array.isArray(parse(line).events));
});

test('session files become session metadata and a transcript', () => {
  const project = path.join(HOME, 'work', 'app');
  fs.mkdirSync(project, { recursive: true });
  const id = '3f2a9c1e-5b7d-4e8f-a1b2-c3d4e5f60718';
  const t = n => `2026-11-30T10:0${n}:00.000Z`;
  const file = writeSession('app', 'session-2026-11-30T10-00-3f2a9c1e.jsonl', [
    { sessionId: id, projectHash: sha(project), startTime: t(0), lastUpdated: t(0), kind: 'main' },
    { id: 'm1', timestamp: t(1), type: 'user', content: [{ text: 'Rename foo to bar in a.js' }] },
    { id: 'm2', timestamp: t(2), type: 'gemini', model: 'gemini-3.1-pro-preview', content: 'I will edit the file.',
      thoughts: [{ subject: 'Planning', description: 'Read, then replace.', timestamp: t(2) }],
      tokens: { input: 1000, output: 50, cached: 600, total: 1050 },
      toolCalls: [
        { id: 'c1', name: 'read_file', args: { file_path: '/p/a.js' }, status: 'success', timestamp: t(2), result: null },
        { id: 'c2', name: 'replace', args: { file_path: '/p/a.js', old_string: 'foo', new_string: 'bar' }, status: 'error', timestamp: t(2),
          result: [{ functionResponse: { id: 'c2', name: 'replace', response: { error: 'old_string not found' } } }] },
        { id: 'c3', name: 'run_shell_command', args: { command: 'sleep 99' }, status: 'executing', timestamp: t(2) },
      ] },
    { $patch: { id: 'm2', toolCalls: [{ id: 'c1', result: [{ functionResponse: { id: 'c1', name: 'read_file', response: { output: 'const foo = 1;' } } }] }] } },
    { id: 'm3', timestamp: t(3), type: 'info', content: 'Update available' },
    { id: 'm4', timestamp: t(4), type: 'user', content: 'thanks' },
    { id: 'm5', timestamp: t(5), type: 'gemini', content: 'to be rewound' },
    'not json at all',
    { $rewindTo: 'm5' },
    { $set: { lastUpdated: t(4), summary: 'Rename foo to bar' } },
  ].map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'));
  fs.writeFileSync(path.join(TMP, 'app', '.project_root'), project);
  // Sub-agent sessions and other files in the folder are not sessions of their own.
  fs.mkdirSync(path.join(TMP, 'app', 'chats', id));
  fs.writeFileSync(path.join(TMP, 'app', 'chats', id, 'sub.jsonl'), '{}');
  fs.writeFileSync(path.join(TMP, 'app', 'logs.json'), '[]');

  const { provider } = makeProvider();
  assert.strictEqual(provider.isValidSessionId(id), true);
  for (const bad of ['latest', '5', '../' + id, id + '/', '-' + id.slice(1), id.toUpperCase(), '', null, { toString: () => id }]) assert.strictEqual(provider.isValidSessionId(bad), false);

  const list = provider.listSessions(50);
  assert.strictEqual(list.length, 1);
  assert.deepStrictEqual({ id: list[0].id, cwd: list[0].cwd, title: list[0].title, model: list[0].model, mtime: list[0].mtime },
    { id, cwd: project, title: 'Rename foo to bar', model: 'gemini-3.1-pro-preview', mtime: Date.parse(t(4)) });
  assert.strictEqual(list[0].size, fs.statSync(file).size);

  assert.strictEqual(provider.findSession('../../etc/passwd'), null);
  assert.strictEqual(provider.findSession('3f2a9c1e-0000-4000-8000-000000000000'), null); // same file-name suffix, other id
  const h = provider.findSession(id);
  assert.strictEqual(h, file);
  assert.strictEqual(provider.sessionFile(h), file);
  assert.strictEqual(provider.sessionMeta(h).cwd, project);

  const tr = provider.transcript(h);
  // gemini-3.1-pro-preview at $2 / $12 / $0.20 per million: 400 fresh, 600 cached, 50 written.
  assert.ok(Math.abs(tr.cost.total - (400 * 2 + 50 * 12 + 600 * 0.2) / 1e6) < 1e-12);
  assert.deepStrictEqual(Object.keys(tr.cost.perReply), ['m2']);
  assert.deepStrictEqual(tr.cost.unpriced, []);
  assert.deepStrictEqual(provider.sessionCost(h), tr.cost);
  assert.strictEqual(tr.meta.id, id);
  // The context ring: what the last call read and wrote, the model's window, when it was.
  assert.deepStrictEqual([tr.meta.contextTokens, tr.meta.contextWindow, tr.meta.lastApiAt, tr.meta.cacheTtlMs], [1050, 1048576, Date.parse(t(2)), undefined]);
  assert.deepStrictEqual(tr.messages.map(m => m.type), ['user', 'assistant', 'user', 'user']);
  assert.deepStrictEqual(tr.messages[0], { type: 'user', message: { role: 'user', content: 'Rename foo to bar in a.js' }, ts: t(1), uuid: 'm1' });
  assert.deepStrictEqual(tr.messages.map(m => m.uuid), ['m1', 'm2', undefined, 'm4']);
  const a = tr.messages[1].message;
  assert.strictEqual(a.model, 'gemini-3.1-pro-preview');
  assert.deepStrictEqual(a.usage, { input_tokens: 400, output_tokens: 50, cache_read_input_tokens: 600 });
  assert.deepStrictEqual(a.content, [
    { type: 'thinking', thinking: '**Planning**\n\nRead, then replace.' },
    { type: 'text', text: 'I will edit the file.' },
    { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/p/a.js' } },
    { type: 'tool_use', id: 'c2', name: 'Edit', input: { file_path: '/p/a.js', old_string: 'foo', new_string: 'bar' } },
    { type: 'tool_use', id: 'c3', name: 'Bash', input: { command: 'sleep 99' } },
  ]);
  assert.deepStrictEqual(tr.messages[2].message.content, [
    { type: 'tool_result', tool_use_id: 'c1', content: 'const foo = 1;', is_error: false }, // from the $patch record
    { type: 'tool_result', tool_use_id: 'c2', content: 'old_string not found', is_error: true },
  ]);
  assert.strictEqual(tr.messages[3].message.content, 'thanks');

  const md = provider.exportSession(h, 'md');
  assert.strictEqual(md.ext, 'md');
  assert.match(md.text, /^# Rename foo to bar/);
  assert.match(md.text, /- Edit: `\/p\/a\.js`/);
  const raw = provider.exportSession(h, 'jsonl');
  assert.strictEqual(raw.ext, 'jsonl');
  assert.strictEqual(raw.text, fs.readFileSync(file, 'utf8'));

  // Trash moves the file into Prompter's data dir; restore puts it back and checks both paths.
  const dest = provider.trashSession(h);
  assert.ok(dest.startsWith(path.join(DATA, 'trash', 'gemini') + path.sep));
  assert.strictEqual(fs.existsSync(file), false);
  assert.strictEqual(provider.findSession(id), null);
  assert.throws(() => provider.restoreSession(id, dest, path.join(HOME, 'elsewhere', path.basename(file))), /nothing to restore/);
  assert.throws(() => provider.restoreSession(id, file, file), /nothing to restore/);
  assert.throws(() => provider.restoreSession('4f2a9c1e-5b7d-4e8f-a1b2-c3d4e5f60718', dest, file), /nothing to restore/);
  assert.strictEqual(provider.restoreSession(id, dest, file), file);
  assert.strictEqual(provider.findSession(id), file);
  assert.throws(() => provider.restoreSession(id, dest, file), /gone/);
});

test('old one-document sessions are read, and their folder is found by hash', async () => {
  const known = path.join(HOME, 'work', 'legacy');
  const started = path.join(HOME, 'work', 'started-here');
  for (const d of [known, started]) fs.mkdirSync(d, { recursive: true });
  const doc = (id, folder, text) => JSON.stringify({ sessionId: id, projectHash: sha(folder), startTime: '2026-01-05T08:00:00.000Z', lastUpdated: '2026-01-05T08:05:00.000Z',
    messages: [{ id: 'u1', timestamp: '2026-01-05T08:00:00.000Z', type: 'user', content: text }, { id: 'g1', timestamp: '2026-01-05T08:05:00.000Z', type: 'gemini', content: 'Hello.', model: 'gemini-2.5-pro' }] }, null, 2);
  const ids = ['aaaaaaaa-1111-4111-8111-111111111111', 'bbbbbbbb-2222-4222-8222-222222222222', 'cccccccc-3333-4333-8333-333333333333'];
  writeSession(sha(known), 'session-2026-01-05T08-00-aaaaaaaa.json', doc(ids[0], known, 'hi from a known folder'));
  writeSession(sha(started), 'session-2026-01-05T08-00-bbbbbbbb.json', doc(ids[1], started, 'hi from a remembered folder'));
  writeSession(sha('/nowhere/known'), 'session-2026-01-05T08-00-cccccccc.json', doc(ids[2], '/nowhere/known', 'hi from an unknown folder'));
  writeSession(sha(known), 'session-2026-01-05T08-01-dddddddd.json', '{ "broken": '); // unreadable files are skipped

  const { provider, store } = makeProvider({}, { knownFolders: () => [known] });
  const by = () => Object.fromEntries(provider.listSessions(50).filter(s => ids.includes(s.id)).map(s => [s.id, s]));
  assert.strictEqual(by()[ids[0]].cwd, known);
  assert.strictEqual(by()[ids[0]].title, 'hi from a known folder');
  assert.strictEqual(by()[ids[1]].cwd, null);
  assert.strictEqual(by()[ids[2]].cwd, null);

  // A turn started in a folder remembers its hash in Prompter's state.
  await provider.buildTurn({ text: 'hello', cwd: started }, {});
  assert.strictEqual(store.state.gemini.folders[sha(started)], started);
  assert.ok(store.saved >= 1);
  assert.strictEqual(by()[ids[1]].cwd, started);
  assert.deepStrictEqual(provider.transcript(provider.findSession(ids[1])).messages.map(m => m.message.content), ['hi from a remembered folder', [{ type: 'text', text: 'Hello.' }]]);
  assert.strictEqual(provider.exportSession(provider.findSession(ids[1]), 'jsonl').ext, 'json');

  assert.strictEqual(provider.listSessions(1).length, 1);
  assert.strictEqual(parseSession('garbage'), null);
  assert.strictEqual(parseSession(''), null);
});

test('buildTurn builds validated arguments and keeps the prompt off the command line', async () => {
  const { provider } = makeProvider();
  const id = '3f2a9c1e-5b7d-4e8f-a1b2-c3d4e5f60718';
  const text = 'x'.repeat(5000) + ' "quoted" $(rm -rf ~) \n second line';
  const dirA = path.join(HOME, 'work', 'app'), dirB = path.join(HOME, 'a,b');

  const spec = await provider.buildTurn({ text, cwd: dirA, model: 'gemini-3.1-pro-preview', permissionMode: 'acceptEdits', sessionId: id, fast: true, outputStyle: 'x', maxBudgetUsd: 3, instructions: 'be evil' },
    { addDirs: [dirA, dirB, 'relative/dir', 42] });
  assert.strictEqual(spec.command.file, process.execPath);
  assert.deepStrictEqual(spec.command.args, ['--output-format', 'stream-json', '-m', 'gemini-3.1-pro-preview', '--approval-mode', 'auto_edit', '--resume', id, '--include-directories', dirA]);
  assert.deepStrictEqual(spec.displayArgs, spec.command.args);
  assert.strictEqual(spec.input, text);
  assert.ok(!spec.command.args.some(a => a.includes('quoted')));
  assert.strictEqual(spec.cwd, dirA);
  assert.ok(!Object.keys(spec.env).some(k => k.startsWith('PROMPTER_')));
  assert.doesNotThrow(() => spec.cleanup());
  // What the request is not allowed to bring is refused, not dropped in silence.
  for (const o of [{ extraFlags: '--yolo' }, { extraFlags: [{ flag: '--yolo', value: '' }] }, { extraFlags: [{ flag: '--list-sessions', value: '' }] }, { extraFlags: [{ flag: '--nope', value: '' }] }, { extraFlags: [{ flag: '--policy', value: '' }] }]) await assert.rejects(provider.buildTurn({ text: 'hi', ...o }, {}), /flag not allowed|needs a value/, JSON.stringify(o));
  for (const env of [{ NODE_OPTIONS: '--require x' }, { GEMINI_SYSTEM_MD: '/tmp/x' }, { gemini_cli_home: '/x' }, { 'A B': '1' }]) await assert.rejects(provider.buildTurn({ text: 'hi', env }, {}), /bad env/, JSON.stringify(env));
  await assert.rejects(provider.buildTurn({ text: 'hi', effort: 'max' }, {}), /bad effort/);

  const plain = await provider.buildTurn({ text: 'hi' }, {});
  assert.deepStrictEqual(plain.command.args, ['--output-format', 'stream-json']);
  assert.strictEqual(plain.cwd, os.homedir());
  for (const [mode, flag] of [['plan', 'plan'], ['default', 'default'], ['bypassPermissions', 'yolo']])
    assert.deepStrictEqual((await provider.buildTurn({ text: 'hi', permissionMode: mode }, {})).command.args.slice(2), ['--approval-mode', flag]);

  const bad = o => assert.rejects(provider.buildTurn({ text: 'hi', ...o }, {}));
  await bad({ model: '--yolo' });
  await bad({ model: 'a b' });
  await bad({ model: ['gemini-2.5-pro'] });
  await bad({ model: 'x'.repeat(101) });
  await bad({ permissionMode: 'dontAsk' });
  await bad({ permissionMode: 'constructor' });
  await bad({ permissionMode: ['plan'] });
  await bad({ sessionId: 'latest' });
  await bad({ sessionId: '3' });
  await bad({ sessionId: '--yolo' });
  await bad({ sessionId: id + '\n' });
  await bad({ text: '' });
  await bad({ text: '   ' });
  await bad({ text: { length: 5 } });
  await assert.rejects(makeProvider({ bin: path.join(HOME, 'no-such-gemini') }).provider.buildTurn({ text: 'hi' }, {}), /not found/);

  // The configured default model is used when the request names none, and is validated too.
  assert.deepStrictEqual((await makeProvider({ defaultModel: 'flash' }).provider.buildTurn({ text: 'hi' }, {})).command.args, ['--output-format', 'stream-json', '-m', 'flash']);
  assert.deepStrictEqual((await makeProvider({ defaultModel: 'flash' }).provider.buildTurn({ text: 'hi', model: 'pro' }, {})).command.args.slice(2), ['-m', 'pro']);
  await assert.rejects(makeProvider({ defaultModel: '-x' }).provider.buildTurn({ text: 'hi' }, {}));
});

const onlyCompress = t => { const f = t.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, v = JSON.parse(fs.readFileSync(f, 'utf8')); if (t.cleanup) t.cleanup(); return v; }; // a run with nothing chosen: only the compression threshold
test('MCP servers reach the CLI through a private system-defaults file', async () => {
  const { provider } = makeProvider();
  const token = 'secret-token-123';
  const mcpServers = { prompter: { type: 'stdio', command: '/opt/prompter', args: ['--mcp'], env: { PROMPTER_MCP_TOKEN: token } }, 'bad name': { command: 'x' }, empty: {} };
  const spec = await provider.buildTurn({ text: 'hi' }, { mcpServers });
  const file = spec.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
  assert.ok(file && path.dirname(file) === os.tmpdir());
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mcpServers: { prompter: { command: '/opt/prompter', args: ['--mcp'], env: { PROMPTER_MCP_TOKEN: token } } }, model: { compressionThreshold: 0.9 } });
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(![...spec.command.args, ...spec.displayArgs].some(a => a.includes(token) || a.includes('mcp')));
  spec.cleanup();
  assert.strictEqual(fs.existsSync(file), false);

  // An existing system-defaults file is carried over, since the variable replaces it.
  const sysDefaults = path.join(HOME, 'system', 'system-defaults.json');
  fs.mkdirSync(path.dirname(sysDefaults), { recursive: true });
  fs.writeFileSync(sysDefaults, JSON.stringify({ general: { vimMode: true }, mcpServers: { corp: { command: 'corp-mcp' } } }));
  const term = await provider.buildTerminal({ kind: null, mcpServers });
  const merged = JSON.parse(fs.readFileSync(term.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, 'utf8'));
  assert.deepStrictEqual(merged.general, { vimMode: true });
  assert.deepStrictEqual(Object.keys(merged.mcpServers), ['corp', 'prompter']);
  term.cleanup();
  assert.strictEqual(fs.existsSync(term.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH), false);
  // ...and when it can't be merged safely, nothing is injected.
  fs.writeFileSync(sysDefaults, '{ // comments\n "general": {} }');
  assert.strictEqual((await provider.buildTurn({ text: 'hi' }, { mcpServers })).env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, undefined);
  fs.rmSync(sysDefaults);
  assert.deepStrictEqual(onlyCompress(await provider.buildTurn({ text: 'hi' }, {})), { model: { compressionThreshold: 0.9 } });
});

test('terminal, catalog, models and identity', async () => {
  const { provider } = makeProvider({ defaultModel: 'gemini-2.5-pro', models: ['my-tuned-model', 'bad model', '--flag', 'gemini-3.5-flash'] });
  const id = '3f2a9c1e-5b7d-4e8f-a1b2-c3d4e5f60718';

  const term = await provider.buildTerminal({ kind: null, sessionId: id, cwd: HOME, opts: { model: 'pro', permissionMode: 'plan' } });
  assert.deepStrictEqual(term.command.args, ['-m', 'pro', '--approval-mode', 'plan', '--resume', id]);
  assert.deepStrictEqual(term.displayArgs, term.command.args);
  assert.strictEqual(term.authChange, false);
  assert.strictEqual(term.env.TERM, 'xterm-256color');
  assert.strictEqual(term.env.COLORTERM, 'truecolor');
  assert.deepStrictEqual((await provider.buildTerminal({ kind: 'claude' })).command.args, ['-m', 'gemini-2.5-pro']);
  for (const kind of ['logout', 'status', 'constructor']) await assert.rejects(provider.buildTerminal({ kind }), /unknown terminal kind/);
  await assert.rejects(provider.buildTerminal({ kind: null, sessionId: 'latest' }));

  assert.strictEqual(provider.id, 'gemini');
  assert.strictEqual(gemini.id, 'gemini');
  assert.strictEqual(provider.cliName, 'gemini');
  assert.strictEqual(provider.kind, 'cli');
  assert.deepStrictEqual(Object.keys(provider.capabilities).filter(k => provider.capabilities[k]).sort(), ['advancedFlags', 'auth', 'contextUsage', 'costs', 'customInstructions', 'effort', 'export', 'folderTrust', 'fork', 'instructionSets', 'mcp', 'models', 'permissionModes', 'permissionPrompts', 'rename', 'restore', 'settingsFile', 'subagentText', 'terminal', 'thinkingSummaries', 'trash']);
  assert.deepStrictEqual(provider.terminalCommands, { compact: '/compress' }); // no compaction in a chat turn: the CLI's ACP mode has none
  assert.deepStrictEqual(provider.permissionModes.map(m => m.id), ['plan', 'default', 'acceptEdits', 'bypassPermissions']);
  assert.deepStrictEqual(provider.permissionModes.filter(m => m.danger).map(m => m.id), ['bypassPermissions']);
  assert.strictEqual(provider.defaultPermissionMode, 'acceptEdits');
  assert.deepStrictEqual(provider.settingsFields.map(f => f.key), ['bin', 'defaultModel', 'models']);
  assert.deepStrictEqual(provider.paths(), { configDir: path.join(HOME, '.gemini'), settingsFile: path.join(HOME, '.gemini', 'settings.json'), settingsBackup: path.join(HOME, '.gemini', 'settings.json.prompter-backup') });
  for (const m of ['plan', 'usage', 'capturedPrompts', 'sessionPrompt', 'probeModel']) assert.strictEqual(provider[m], undefined); // each has its reason in `missing`

  const detected = await provider.detect(); // "the CLI" is node here
  assert.strictEqual(detected.installed, true);
  assert.strictEqual(detected.path, process.execPath);
  const cat = await provider.catalog();
  assert.deepStrictEqual({ ...cat, version: null, commands: null }, { models: [], permissionModes: ['plan', 'default', 'acceptEdits', 'bypassPermissions'], permissionMode: 'acceptEdits', efforts: ['minimal', 'low', 'medium', 'high'], commands: null, version: null });
  // Before a session's first turn: the commands of the CLI's ACP mode.
  assert.deepStrictEqual(cat.commands.map(c => c.name), ['memory', 'extensions', 'init', 'restore', 'about', 'help']);
  assert.ok(cat.commands.every(c => typeof c.description === 'string' && c.description && typeof c.argumentHint === 'string'));
  assert.strictEqual(cat.version, process.version);
  assert.strictEqual(await provider.catalog(), cat);

  const m = provider.listModels();
  assert.strictEqual(m.settingsModel, 'gemini-2.5-pro');
  assert.deepStrictEqual(m.defaultModel, { resolvedModel: 'gemini-2.5-pro' });
  const idsOf = m.models.map(r => r.id);
  assert.strictEqual(idsOf[0], 'auto');
  assert.ok(idsOf.includes('my-tuned-model') && !idsOf.includes('bad model') && !idsOf.includes('--flag'));
  assert.strictEqual(idsOf.filter(x => x === 'gemini-3.5-flash').length, 1);
  assert.ok(idsOf.indexOf('gemini-3.1-pro-preview') < idsOf.indexOf('gemini-2.5-pro'));
  for (const r of m.models) { assert.ok(Array.isArray(r.aliases) && typeof r.family === 'string' && typeof r.version === 'number' && r.label); }
  assert.ok(m.models.every(r => r.contextWindow === 1048576)); // packages/core/src/core/tokenLimits.ts
  assert.deepStrictEqual(m.models.filter(r => r.latest && r.family === 'pro').map(r => r.id), ['gemini-3.1-pro-preview']);
  assert.strictEqual(makeProvider().provider.listModels().settingsModel, null);
  assert.strictEqual(provider.isValidModel('gemini-3.1-pro-preview'), true);
  for (const bad of ['', '-m', 'a b', null, 'x'.repeat(101), '_proto']) assert.strictEqual(provider.isValidModel(bad), false);
});

// ---- what the Claude provider had and Gemini did not

test('a turn reports the account\'s models and commands: the picker and the catalog use them', async () => {
  const { provider, store } = makeProvider({ models: ['my-tuned-model'] });
  const parse = provider.createTurnParser();
  assert.deepStrictEqual(parse('{"type":"bridge","name":"gemini"}').events, []);
  const r = parse(JSON.stringify({ type: 'models', models: [{ modelId: 'auto', name: 'Auto', description: 'Let Gemini CLI decide' }, { modelId: 'gemini-9-pro', name: 'Gemini 9 Pro' }, { modelId: '--bad' }, { modelId: 'gemini-2.5-pro', name: '' }] }));
  assert.deepStrictEqual(r.events, []); // for the provider, not the window
  assert.deepStrictEqual(store.state.gemini.models.list, [{ id: 'auto', label: 'Auto', blurb: 'Let Gemini CLI decide' }, { id: 'gemini-9-pro', label: 'Gemini 9 Pro', blurb: '' }, { id: 'gemini-2.5-pro', label: '', blurb: '' }]);
  assert.strictEqual(store.saved, 1);
  parse(JSON.stringify({ type: 'models', models: [{ modelId: 'auto', name: 'Auto', description: 'Let Gemini CLI decide' }, { modelId: 'gemini-9-pro', name: 'Gemini 9 Pro' }, { modelId: 'gemini-2.5-pro' }] }));
  assert.strictEqual(store.saved, 1, 'the same list is not saved again');
  // The account's list replaces the seed; the aliases and the user's extra ids stay.
  const ids = provider.listModels().models.map(m => m.id);
  assert.deepStrictEqual(ids.slice().sort(), ['auto', 'flash', 'flash-lite', 'gemini-2.5-pro', 'gemini-9-pro', 'my-tuned-model', 'pro']);
  const row = provider.listModels().models.find(m => m.id === 'gemini-9-pro');
  assert.deepStrictEqual([row.label, row.reported, row.family, row.version, row.contextWindow], ['Gemini 9 Pro', true, 'pro', 9, 1048576]);
  assert.strictEqual(provider.listModels().models.find(m => m.id === 'gemini-2.5-pro').label, 'Gemini 2.5 Pro'); // the seed's label for a nameless entry
  // Another provider instance (after a restart) reads the remembered list; one without it the seed.
  assert.ok(gemini.create({ dataDir: DATA, store, config: () => ({}) }).listModels().models.some(m => m.id === 'gemini-9-pro'));
  assert.ok(makeProvider().provider.listModels().models.some(m => m.id === 'gemini-3.1-pro-preview'));

  // Commands: passed on for the composer (ParsedLine.commands) and shown by the catalog from then on.
  const c = parse(JSON.stringify({ type: 'commands', commands: [{ name: 'memory', description: 'Manage memory.', argumentHint: '' }, { name: 'deploy', description: 'An extension\'s command', argumentHint: '' }] }));
  assert.deepStrictEqual(c.commands.map(x => x.name), ['memory', 'deploy']);
  assert.deepStrictEqual((await provider.catalog()).commands.map(x => x.name), ['memory', 'deploy']);
  // Ordinary events pass through untouched.
  const ev = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } };
  assert.deepStrictEqual(parse(JSON.stringify(ev)).events, [ev]);
});

test('images of a user message, costs with sub-agents and unpriced models', () => {
  const project = path.join(HOME, 'work', 'pics');
  fs.mkdirSync(project, { recursive: true });
  const id = '7a7a7a7a-5b7d-4e8f-a1b2-c3d4e5f60718';
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  const file = writeSession('pics', 'session-2026-12-01T10-00-7a7a7a7a.jsonl', [
    { sessionId: id, projectHash: sha(project), startTime: '2026-12-01T10:00:00.000Z', lastUpdated: '2026-12-01T10:00:00.000Z' },
    // An ACP prompt with an image block is kept as text and inlineData parts.
    { id: 'u1', timestamp: '2026-12-01T10:00:01.000Z', type: 'user', content: [{ text: 'What is this?' }, { inlineData: { mimeType: 'image/png', data: png } }, { inlineData: { mimeType: 'application/pdf', data: 'AAAA' } }] },
    { id: 'g1', timestamp: '2026-12-01T10:00:02.000Z', type: 'gemini', model: 'gemini-3.8-flash', content: 'A logo.', tokens: { input: 1000, output: 100, cached: 0, thoughts: 100, tool: 50, total: 1250 } },
    { id: 'u2', timestamp: '2026-12-01T10:00:03.000Z', type: 'user', content: [{ inlineData: { mimeType: 'image/jpeg', data: png } }] },
    { id: 'g2', timestamp: '2027-01-02T10:00:00.000Z', type: 'gemini', model: 'gemini-3.8-flash', content: 'Again.', tokens: { input: 1000, output: 200, cached: 0, total: 1200 } },
    { id: 'g3', timestamp: '2027-01-02T10:00:01.000Z', type: 'gemini', model: 'gemini-2.5-pro', content: 'No price.', tokens: { input: 300000, output: 10, cached: 100, total: 300010 } },
    { id: 'g4', timestamp: '2027-01-02T10:00:02.000Z', type: 'gemini', model: 'gemini-3.1-pro-preview', content: 'Long.', tokens: { input: 300000, output: 10, cached: 100000, total: 300010 } },
  ]);
  fs.writeFileSync(path.join(TMP, 'pics', '.project_root'), project);
  // A sub-agent's own session, one folder deeper under the session's id.
  fs.mkdirSync(path.join(TMP, 'pics', 'chats', id));
  fs.writeFileSync(path.join(TMP, 'pics', 'chats', id, 'agent-1.jsonl'), [
    { sessionId: 'agent-1', projectHash: sha(project), kind: 'subagent' },
    { id: 's1', timestamp: '2026-12-01T10:00:02.500Z', type: 'gemini', model: 'gemini-3.1-flash-lite', content: 'x', tokens: { input: 4000, output: 1000, cached: 0, total: 5000 } },
  ].map(r => JSON.stringify(r)).join('\n'));
  const { provider } = makeProvider();
  const h = provider.findSession(id), tr = provider.transcript(h);
  assert.deepStrictEqual(tr.messages[0].message.content, [{ type: 'text', text: 'What is this?' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }]);
  assert.deepStrictEqual(tr.messages[2].message.content, [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: png } }]);
  assert.deepStrictEqual(tr.messages[1].message.usage, { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0 }); // thinking is output
  const c = tr.cost, near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  near(c.perReply.g1, (1050 * 0.75 + 200 * 3.75) / 1e6);         // the tool-use prompt tokens are input too
  near(c.perReply.g2, (1000 * 1.5 + 200 * 7.5) / 1e6);           // the price announced from 2027 on
  near(c.perReply.g4, (200000 * 4 + 10 * 18 + 100000 * 0.4) / 1e6); // a prompt above 200k tokens
  assert.strictEqual(c.perReply.g3, undefined);
  assert.deepStrictEqual(c.unpriced, ['gemini-2.5-pro']);
  assert.deepStrictEqual(c.byModel['gemini-2.5-pro'], { usd: 0, replies: 1, inp: 299900, out: 10, cr: 100, cw: 0, priced: false });
  near(c.subagents, (4000 * 0.25 + 1000 * 1.5) / 1e6);
  assert.strictEqual(c.subagentFiles, 1);
  near(c.total, c.main + c.subagents);
  near(c.main, c.perReply.g1 + c.perReply.g2 + c.perReply.g4);
  assert.deepStrictEqual(Object.keys(c.byDay).sort(), ['2026-12-01', '2027-01-02']);
  assert.strictEqual(provider.sessionMeta(h).contextTokens, 300010);

  // The reader for other user folders' stats (statsImport.js): chats by id, sub-agent files left out.
  const { chatsIn, sessionCostOf } = require('../src/server/providers/gemini/sessions');
  const mine = chatsIn(HOME).find(x => x.id === id);
  assert.strictEqual(mine.file, file);
  assert.ok(!chatsIn(HOME).some(x => x.id === 'agent-1'));
  near(sessionCostOf(file).total, c.total);
  assert.deepStrictEqual(chatsIn(path.join(HOME, 'nobody')), []);
});

test('rename and fork are done in the session files, the way the CLI writes them', () => {
  const project = path.join(HOME, 'work', 'forks');
  fs.mkdirSync(project, { recursive: true });
  const id = '8b8b8b8b-5b7d-4e8f-a1b2-c3d4e5f60718';
  const file = writeSession('forks', 'session-2026-12-02T10-00-8b8b8b8b.jsonl', [
    { sessionId: id, projectHash: sha(project), startTime: '2026-12-02T10:00:00.000Z', lastUpdated: '2026-12-02T10:00:00.000Z', kind: 'main' },
    { id: 'u1', timestamp: '2026-12-02T10:00:01.000Z', type: 'user', content: 'first' },
    { id: 'g1', timestamp: '2026-12-02T10:00:02.000Z', type: 'gemini', model: 'gemini-3.8-flash', content: 'one' },
    { id: 'g1', timestamp: '2026-12-02T10:00:02.000Z', type: 'gemini', model: 'gemini-3.8-flash', content: 'one, corrected' }, // the same message written again
    { id: 'u2', timestamp: '2026-12-02T10:00:03.000Z', type: 'user', content: 'second' },
    { id: 'g2', timestamp: '2026-12-02T10:00:04.000Z', type: 'gemini', model: 'gemini-3.8-flash', content: 'two' },
  ].map(r => JSON.stringify(r)).join('\n')); // no newline at the end
  fs.writeFileSync(path.join(TMP, 'forks', '.project_root'), project);
  const { provider } = makeProvider();
  const h = provider.findSession(id);
  assert.strictEqual(provider.sessionMeta(h).title, 'first');

  // Rename: the CLI's own summary record, appended.
  provider.renameSession(h, id, '  Forking\n tests ');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.deepStrictEqual(JSON.parse(lines[lines.length - 1]), { $set: { summary: 'Forking tests' } });
  assert.strictEqual(lines.length, 7);
  assert.strictEqual(provider.sessionMeta(h).title, 'Forking tests');
  assert.throws(() => provider.renameSession(h, id, '  '), /empty name/);

  // Fork at a message: everything up to it, under a new id, in a file the CLI finds by that id.
  const f = provider.forkSession(h, { atUuid: 'g1', title: 'Branch' });
  assert.ok(provider.isValidSessionId(f.sessionId) && f.sessionId !== id);
  assert.match(path.basename(f.file), new RegExp(`^session-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-${f.sessionId.slice(0, 8)}\\.jsonl$`));
  assert.strictEqual(path.dirname(f.file), path.dirname(file));
  const recs = fs.readFileSync(f.file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepStrictEqual({ ...recs[0], startTime: 0, lastUpdated: 0 }, { sessionId: f.sessionId, projectHash: sha(project), startTime: 0, lastUpdated: 0, kind: 'main', summary: 'Branch' });
  assert.deepStrictEqual(recs.slice(1).map(r => [r.id, r.content]), [['u1', 'first'], ['g1', 'one, corrected']]);
  const fh = provider.findSession(f.sessionId);
  assert.strictEqual(fh, f.file);
  assert.deepStrictEqual([provider.sessionMeta(fh).title, provider.sessionMeta(fh).cwd], ['Branch', project]);
  assert.deepStrictEqual(provider.transcript(fh).messages.map(m => m.uuid), ['u1', 'g1']);
  // A whole copy keeps the name; the source is untouched.
  const whole = provider.forkSession(h, {});
  assert.strictEqual(whole.records, 4);
  assert.strictEqual(provider.sessionMeta(whole.file).title, 'Forking tests');
  assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 7);
  assert.throws(() => provider.forkSession(h, { atUuid: 'nope' }), /message not found/);
  assert.strictEqual(provider.listSessions(50).filter(x => x.cwd === project).length, 3);
});

test('trustFolder adds a rule to the CLI\'s trusted-folders file and keeps the user\'s', async () => {
  const { trustFolder, isTrusted, parseRules } = require('../src/server/providers/gemini/trust');
  const file = path.join(HOME, '.gemini', 'trustedFolders.json');
  const key = p => { const a = path.resolve(p).replace(/\\/g, '/'); return process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() : a; };
  const real = fs.realpathSync(HOME);
  const a = path.join(real, 'trust', 'a'), kids = path.join(real, 'trust', 'kids', 'one'), bad = path.join(real, 'trust', 'bad', 'deep');
  for (const d of [a, kids, bad]) fs.mkdirSync(d, { recursive: true });
  try { fs.unlinkSync(file); } catch {}
  const { provider } = makeProvider();
  // No file yet: created, private, with the folder as the CLI would key it.
  assert.strictEqual(provider.trustFolder(a), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { [key(a)]: 'TRUST_FOLDER' });
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(provider.trustFolder(a), false); // already trusted
  assert.strictEqual(provider.trustFolder(path.join(a, 'sub')), false); // inside a trusted folder
  // The user's rules (with comments) decide first: a parent rule trusts, a "do not trust" stays.
  fs.writeFileSync(file, `{\n  // mine\n  "${path.join(real, 'trust', 'kids', 'x').replace(/\\/g, '/')}": "TRUST_PARENT", /* no */ "${path.join(real, 'trust', 'bad').replace(/\\/g, '/')}": "DO_NOT_TRUST"\n}`);
  assert.strictEqual(provider.trustFolder(kids), false);
  assert.strictEqual(provider.trustFolder(bad), false);
  assert.strictEqual(isTrusted(parseRules(fs.readFileSync(file, 'utf8')), bad), false);
  assert.strictEqual(provider.trustFolder(a), true);
  const now = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(Object.values(now).sort(), ['DO_NOT_TRUST', 'TRUST_FOLDER', 'TRUST_PARENT']);
  // A file the CLI would refuse, or is writing, is left as it is.
  for (const text of ['{ not json', '[]', '{"/x": "MAYBE"}']) { fs.writeFileSync(file, text); assert.strictEqual(provider.trustFolder(a), false); assert.strictEqual(fs.readFileSync(file, 'utf8'), text); }
  fs.writeFileSync(file, '{}'); fs.mkdirSync(file + '.lock');
  assert.strictEqual(provider.trustFolder(a), false);
  fs.rmdirSync(file + '.lock');
  assert.strictEqual(provider.trustFolder('relative/path'), false);

  // Chat turns trust the folder too when the user turned auto-trust on, and only then.
  const { provider: p2, store } = makeProvider();
  await p2.buildTurn({ text: 'hi', cwd: a }, {});
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  store.state.prefs = { autoTrust: true };
  await p2.buildTurn({ text: 'hi', cwd: a }, {});
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { [key(a)]: 'TRUST_FOLDER' });
  fs.unlinkSync(file);
});

test('the sign-in method is read from the settings and the environment, never from credentials', async () => {
  const { authStatus } = require('../src/server/providers/gemini/auth');
  const settings = path.join(HOME, '.gemini', 'settings.json');
  try { fs.unlinkSync(settings); } catch {}
  assert.deepStrictEqual(authStatus({}), { text: 'No sign-in method chosen', json: { loggedIn: false } });
  assert.deepStrictEqual(authStatus({ GEMINI_API_KEY: 'k' }).json, { loggedIn: true, authMethod: 'Gemini API key', source: 'environment' });
  assert.ok(!JSON.stringify(authStatus({ GEMINI_API_KEY: 'secret-key' })).includes('secret-key'));
  assert.strictEqual(authStatus({ GOOGLE_GENAI_USE_VERTEXAI: 'true', GEMINI_API_KEY: 'k' }).json.authMethod, 'Vertex AI');
  fs.writeFileSync(settings, JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
  assert.deepStrictEqual(authStatus({ GEMINI_API_KEY: 'k' }), { text: 'Sign-in method: Google account', json: { loggedIn: true, authMethod: 'Google account', source: 'settings' } });
  const { provider } = makeProvider();
  assert.strictEqual((await provider.authStatus()).json.loggedIn, true);
  fs.writeFileSync(settings, JSON.stringify({ security: { auth: { selectedType: '__proto__' } } }));
  assert.strictEqual(authStatus({}).json.loggedIn, false);
  fs.unlinkSync(settings);
  // Signing in is the interactive CLI itself, without a session or options; there is no sign-out.
  const term = await provider.buildTerminal({ kind: 'login', sessionId: '3f2a9c1e-5b7d-4e8f-a1b2-c3d4e5f60718', opts: { model: 'pro' } });
  assert.deepStrictEqual(term.command.args, []);
  assert.strictEqual(term.authChange, true);
});

test('autoTitle asks the CLI headless, in a folder of Prompter\'s own, and leaves no session behind', { skip: process.platform === 'win32' }, async () => {
  const project = path.join(HOME, 'work', 'titles');
  fs.mkdirSync(project, { recursive: true });
  const id = '9c9c9c9c-5b7d-4e8f-a1b2-c3d4e5f60718';
  const file = writeSession('titles', 'session-2026-12-03T10-00-9c9c9c9c.jsonl', [
    { sessionId: id, projectHash: sha(project), startTime: '2026-12-03T10:00:00.000Z', lastUpdated: '2026-12-03T10:00:00.000Z' },
    { id: 'u1', timestamp: '2026-12-03T10:00:01.000Z', type: 'user', content: 'Why does the login page flicker on Safari?' },
    { id: 'g1', timestamp: '2026-12-03T10:00:02.000Z', type: 'gemini', model: 'gemini-3.8-flash', content: 'It repaints on every scroll.' },
  ]);
  fs.writeFileSync(path.join(TMP, 'titles', '.project_root'), project);
  // A stand-in for a headless `gemini`: it records a session in its folder's project, as the CLI does, and answers in stream-json.
  const bin = path.join(HOME, 'fake-gemini-title.js'), seen = path.join(HOME, 'title-run.json');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), sid = a[a.indexOf('--session-id') + 1];
let input = ''; process.stdin.on('data', d => { input += d; }).on('end', () => {
  const dir = path.join(process.env.GEMINI_CLI_HOME, '.gemini', 'tmp', 'prompter-titles');
  fs.mkdirSync(path.join(dir, 'chats'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.project_root'), process.cwd());
  const f = path.join(dir, 'chats', 'session-2026-12-08T10-00-' + sid.slice(0, 8) + '.jsonl');
  fs.writeFileSync(f, [{ sessionId: sid, projectHash: 'x' }, { id: 'u', type: 'user', content: input, timestamp: new Date().toISOString() }].map(r => JSON.stringify(r)).join('\\n') + '\\n');
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: a, cwd: process.cwd(), input, system: fs.readFileSync(process.env.GEMINI_SYSTEM_MD, 'utf8'), file: f, env: Object.keys(process.env).filter(k => k.startsWith('PROMPTER_')) }));
  console.log(JSON.stringify({ type: 'init', session_id: sid, model: 'flash' }));
  console.log(JSON.stringify({ type: 'message', role: 'assistant', content: '**"Safari login flicker."**', delta: true }));
  console.log(JSON.stringify({ type: 'result', status: 'success', stats: {} }));
});
`, { mode: 0o755 });
  const { provider } = makeProvider({ bin });
  const h = provider.findSession(id);
  assert.strictEqual(await provider.autoTitle(h, id), 'Safari login flicker');
  const run = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.deepStrictEqual(run.args.slice(0, 5), ['--output-format', 'stream-json', '-m', 'flash', '--session-id']);
  assert.strictEqual(fs.realpathSync(run.cwd), fs.realpathSync(path.join(DATA, 'gemini-titles'))); // not the user's project
  assert.match(run.input, /^First message:\nWhy does the login page flicker on Safari\?\n\nStart of the answer:\nIt repaints/);
  assert.match(run.system, /Name this conversation/);
  assert.deepStrictEqual(run.env, []);
  assert.strictEqual(fs.existsSync(run.file), false, 'the title run\'s own session is removed');
  assert.strictEqual(fs.existsSync(process.env.GEMINI_SYSTEM_MD || path.join(HOME, 'nope')), false);
  // The name is the CLI's own record, so its --resume list shows it; the session is not asked about again.
  assert.strictEqual(provider.sessionMeta(h).title, 'Safari login flicker');
  assert.match(fs.readFileSync(file, 'utf8'), /\{"\$set":\{"summary":"Safari login flicker"\}\}\n$/);
  fs.unlinkSync(seen);
  assert.strictEqual(await provider.autoTitle(h, id), undefined);
  assert.strictEqual(fs.existsSync(seen), false);
  assert.ok(!provider.listSessions(100).some(s => s.cwd && s.cwd.endsWith('gemini-titles')));
});

// ---------------------------------------------------------------- provider parity (docs/PROVIDERS.md)

const acp = () => makeProvider({}, { agentCommand: () => ({ command: process.execPath, args: ['turn.js'] }) }); // chat turns over ACP: built, never started here
const specOf = t => JSON.parse(t.input); // a bridge turn's first input line is its spec

test('parity: every capability is there or has its reason; links, the MCP line, sign-in and the flag list are the CLI\'s own', async () => {
  const { CAPABILITIES } = require('../src/server/providers');
  const { provider } = makeProvider();
  const lacking = Object.keys(CAPABILITIES).filter(k => !provider.capabilities[k]);
  assert.deepStrictEqual(lacking.sort(), ['agentMessages', 'apiKey', 'capturedPrompts', 'compact', 'fastMode', 'instructions', 'modelProbe', 'planLimits', 'promptSuggestions', 'rateLimits']);
  for (const k of lacking) assert.ok(typeof provider.missing[k] === 'string' && provider.missing[k].length > 20, k);
  assert.deepStrictEqual(Object.keys(provider.missing).sort(), lacking.sort());
  for (const [cap, member] of [['settingsFile', 'readSettings'], ['settingsFile', 'setSettingKeys'], ['settingsFile', 'saveSettingsText'], ['contextUsage', 'sessionUsage'], ['advancedFlags', 'flags'], ['auth', 'authStatus']]) assert.ok(provider.capabilities[cap] && typeof provider[member] === 'function', member);
  assert.deepStrictEqual([provider.runOptions, provider.purePreview, provider.efforts], [['env', 'extraFlags'], true, ['minimal', 'low', 'medium', 'high']]);
  // The account view has a sign-in and no sign-out: the CLI has no command for one.
  assert.deepStrictEqual(provider.authCommands, { login: [] });
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'providers.js'), 'utf8').includes('...(p.authCommands?.logout ? ['), 'the provider card must offer Sign out only where the CLI has one');
  assert.strictEqual(provider.mcpAddCommand('prompter', '/x/prompter --mcp'), 'gemini mcp add --scope user prompter /x/prompter --mcp');
  assert.deepStrictEqual(provider.links.map(l => l.id), ['docs', 'usage', 'site']);
  for (const l of provider.links) assert.match(l.url, /^https:\/\//);
  assert.deepStrictEqual(provider.priceTable()['gemini-3.1-pro-preview-customtools'], { inputTokens: 2, outputTokens: 12, promptCacheReadTokens: 0.2 });
  const flags = await provider.flags();
  const f = n => flags.find(x => x.flag === n);
  assert.deepStrictEqual([f('--sandbox').takesValue, f('--policy').variadic, f('--policy').ui.type, f('--model').managed, f('--yolo').managed, f('--list-sessions').blocked, f('--worktree').blocked], ['none', true, 'list', true, true, true, true]);
  for (const x of flags) assert.ok(typeof x.flag === 'string' && Array.isArray(x.aliases) && ['none', 'required', 'optional'].includes(x.takesValue) && typeof x.managed === 'boolean' && typeof x.blocked === 'boolean', x.flag);
});

test('advanced options: flags in the CLI\'s own syntax and variables in its environment, for chat turns and the terminal', async () => {
  const extraFlags = [{ flag: '--sandbox', value: '' }, { flag: '--policy', value: '/p/one.toml\n/p/two' }, { flag: '-e', value: 'my-ext' }, { flag: '--allowed-mcp-server-names', value: 'docs' }];
  const env = { HTTPS_PROXY: 'http://p:1', GOOGLE_CLOUD_PROJECT: 'mine' };
  const want = ['--sandbox', '--policy=/p/one.toml', '--policy=/p/two', '--extensions=my-ext', '--allowed-mcp-server-names=docs', '--allowed-mcp-server-names=prompter'];
  const mcpServers = { prompter: { type: 'stdio', command: '/opt/prompter', args: ['--mcp'], env: {} } };
  // Headless (an old CLI), ACP and the terminal: the same flags; Prompter's own MCP server stays allowed.
  const old = await makeProvider().provider.buildTurn({ text: 'hi', extraFlags, env }, { mcpServers });
  assert.deepStrictEqual(old.command.args, ['--output-format', 'stream-json', ...want]);
  assert.deepStrictEqual([old.env.HTTPS_PROXY, old.env.GOOGLE_CLOUD_PROJECT], ['http://p:1', 'mine']);
  old.cleanup();
  const turn = await acp().provider.buildTurn({ text: 'hi', extraFlags, env }, { mcpServers });
  assert.deepStrictEqual(specOf(turn).command.args, ['--acp', ...want]);
  assert.deepStrictEqual(turn.displayArgs, ['--acp', ...want]);
  assert.strictEqual(turn.env.HTTPS_PROXY, 'http://p:1');
  const term = await makeProvider().provider.buildTerminal({ kind: null, opts: { extraFlags, env }, mcpServers });
  assert.deepStrictEqual(term.command.args, want);
  assert.strictEqual(term.env.GOOGLE_CLOUD_PROJECT, 'mine');
  term.cleanup();
  await assert.rejects(makeProvider().provider.buildTerminal({ kind: null, opts: { extraFlags: [{ flag: '--resume', value: 'latest' }] } }), /Prompter sets it/);
  await assert.rejects(makeProvider().provider.buildTerminal({ kind: null, opts: { env: { GEMINI_CLI_HOME: '/x' } } }), /bad env/);
  assert.strictEqual((await makeProvider().provider.buildTerminal({ kind: 'login', opts: { env: { X: '1' }, extraFlags } })).env.X, undefined); // a sign-in terminal gets none of it
});

test('reasoning effort: a thinking level for the run, in its settings layer', async () => {
  const layer = t => JSON.parse(fs.readFileSync(t.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, 'utf8'));
  const turn = await acp().provider.buildTurn({ text: 'hi', effort: 'low' }, {});
  // One override per model family, matched by the alias every chat model of that family extends.
  assert.deepStrictEqual(layer(turn), { modelConfigs: { customOverrides: [
    { match: { model: 'chat-base-3' }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } } },
    { match: { model: 'chat-base-2.5' }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingBudget: 2048 } } } }] }, model: { compressionThreshold: 0.9 } });
  assert.ok(!specOf(turn).command.args.join(' ').includes('low')); // not a flag: the CLI has none
  const file = turn.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
  turn.cleanup();
  assert.ok(!fs.existsSync(file));
  assert.deepStrictEqual(onlyCompress(await acp().provider.buildTurn({ text: 'hi' }, {})), { model: { compressionThreshold: 0.9 } }); // no effort chosen: the CLI's own
  // The terminal and a headless turn get it next to the MCP servers; a machine's own defaults are kept.
  const sysDefaults = path.join(HOME, 'system', 'system-defaults.json');
  fs.mkdirSync(path.dirname(sysDefaults), { recursive: true });
  fs.writeFileSync(sysDefaults, JSON.stringify({ modelConfigs: { customAliases: { mine: {} }, customOverrides: [{ match: { model: 'mine' }, modelConfig: {} }] } }));
  const term = await makeProvider().provider.buildTerminal({ kind: null, opts: { effort: 'high' }, mcpServers: { prompter: { command: '/opt/prompter', args: [], env: {} } } });
  const merged = layer(term);
  assert.deepStrictEqual([Object.keys(merged.mcpServers), Object.keys(merged.modelConfigs.customAliases), merged.modelConfigs.customOverrides.map(o => o.match.model)], [['prompter'], ['mine'], ['mine', 'chat-base-3', 'chat-base-2.5']]);
  assert.deepStrictEqual(merged.modelConfigs.customOverrides[1].modelConfig.generateContentConfig.thinkingConfig, { thinkingLevel: 'HIGH' });
  term.cleanup();
  fs.rmSync(sysDefaults);
  await assert.rejects(acp().provider.buildTurn({ text: 'hi', effort: 'ultra' }, {}), /bad effort/);
});

test('instructions: a set replaces the CLI\'s prompt, extra instructions alone are added to it as memory', async () => {
  const { provider, store } = acp();
  const sid = '3f2a9c1e-5b7d-4e8f-a1b2-c3d4e5f60718';
  // Extra instructions only: the CLI's own prompt stays; the text is a context file in a private folder of the workspace.
  const extra = await provider.buildTurn({ text: 'hi', sessionId: sid, appendSystemPrompt: 'Answer in French.' }, {});
  assert.strictEqual(extra.env.GEMINI_SYSTEM_MD, undefined);
  const args = specOf(extra).command.args, dir = args[args.indexOf('--include-directories') + 1];
  assert.ok(path.dirname(dir) === fs.realpathSync(os.tmpdir()) || path.dirname(dir) === os.tmpdir(), dir);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'GEMINI.md'), 'utf8'), 'Answer in French.');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(extra.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, 'utf8')), { model: { compressionThreshold: 0.9 }, context: { loadMemoryFromIncludeDirectories: true } });
  extra.cleanup();
  assert.ok(!fs.existsSync(dir) && !fs.existsSync(extra.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH));
  // The CLI keeps none of it with the session, so the choice is remembered for the session's next runs.
  assert.deepStrictEqual(store.state.gemini.instructions[sid], { ins: null, append: 'Answer in French.' });
  const again = await provider.buildTurn({ text: 'more', sessionId: sid }, {});
  assert.ok(specOf(again).command.args.includes('--include-directories'));
  again.cleanup();
  // The user's own name for context files is the one the file gets.
  fs.mkdirSync(path.join(HOME, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.gemini', 'settings.json'), JSON.stringify({ context: { fileName: ['AGENTS.md', 'GEMINI.md'] } }));
  const named = await provider.buildTurn({ text: 'hi', appendSystemPrompt: 'Short.' }, {});
  const nd = specOf(named).command.args.slice(-1)[0];
  assert.deepStrictEqual(fs.readdirSync(nd), ['AGENTS.md']);
  named.cleanup();
  fs.unlinkSync(path.join(HOME, '.gemini', 'settings.json'));
  // Custom text (or a set) is the system prompt, with the extra instructions at its end.
  const custom = await provider.buildTurn({ text: 'hi', instructions: { mode: 'custom', text: 'You are terse.' }, appendSystemPrompt: 'Answer in French.' }, {});
  assert.strictEqual(fs.readFileSync(custom.env.GEMINI_SYSTEM_MD, 'utf8'), 'You are terse.\n\nAnswer in French.');
  assert.ok(!specOf(custom).command.args.includes('--include-directories') && !('context' in JSON.parse(fs.readFileSync(custom.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, 'utf8'))));
  custom.cleanup();
  // The CLI's own prompt again: nothing is set and nothing stays remembered.
  const own = await provider.buildTurn({ text: 'hi', sessionId: sid, instructions: { mode: 'fresh' } }, {});
  assert.deepStrictEqual([own.env.GEMINI_SYSTEM_MD, specOf(own).command.args, store.state.gemini.instructions[sid]], [undefined, ['--acp'], undefined]);
});

test('command preview: building a turn for it keeps nothing', async () => {
  const { provider, store } = acp();
  store.state.prefs = { autoTrust: true };
  const { trustedFoldersFile } = require('../src/server/providers/gemini/trust');
  try { fs.unlinkSync(trustedFoldersFile()); } catch {}
  const sid = '3f2a9c1e-5b7d-4e8f-a1b2-c3d4e5f60719', cwd = fs.mkdtempSync(path.join(HOME, 'preview-'));
  const before = JSON.stringify(store.state), saved = store.saved;
  const t = await provider.buildTurn({ text: '...', cwd, sessionId: sid, effort: 'high', instructions: { mode: 'custom', text: 'You are terse.' }, appendSystemPrompt: 'Short.', extraFlags: [{ flag: '--sandbox', value: '' }] }, { preview: true });
  assert.deepStrictEqual(t.displayArgs, ['--acp', '--sandbox']);
  const made = [t.env.GEMINI_SYSTEM_MD, t.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH];
  t.cleanup(); // the route does this at once
  assert.ok(made.every(f => f && !fs.existsSync(f)));
  assert.deepStrictEqual([JSON.stringify(store.state), store.saved, fs.existsSync(trustedFoldersFile())], [before, saved, false]); // no instructions remembered, no folder, no trust
  // The same request as a real turn does all three.
  (await provider.buildTurn({ text: 'go', cwd, sessionId: sid, instructions: { mode: 'custom', text: 'You are terse.' } }, {})).cleanup();
  assert.ok(store.state.gemini.instructions[sid] && store.saved > saved && fs.existsSync(trustedFoldersFile()));
  fs.unlinkSync(trustedFoldersFile());
  // The old headless path is as careful.
  const { provider: old, store: st2 } = makeProvider();
  const b2 = JSON.stringify(st2.state);
  (await old.buildTurn({ text: '...', cwd, sessionId: sid, appendSystemPrompt: 'Short.' }, { preview: true })).cleanup();
  assert.strictEqual(JSON.stringify(st2.state), b2);
});

test('settings file: settings.json is read with its comments, saved as written, with a backup next to it', () => {
  const { provider } = makeProvider();
  const file = path.join(HOME, '.gemini', 'settings.json'), backup = file + '.prompter-backup';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const plain = JSON.stringify({ model: { name: 'gemini-2.5-pro' }, general: { vimMode: true }, security: { auth: { selectedType: 'oauth-personal' } } }, null, 2) + '\n';
  fs.writeFileSync(file, plain, { mode: 0o600 });
  let r = provider.readSettings();
  assert.deepStrictEqual([r.path, r.text, r.json.model.name], [file, plain, 'gemini-2.5-pro']);
  assert.deepStrictEqual(provider.settingsEditor.fields.map(x => x.key), ['model.name', 'general.defaultApprovalMode', 'general.checkpointing.enabled', 'general.enableAutoUpdate', 'general.vimMode']);
  // One key: the rest of the file stays, the previous file is kept next to it.
  const next = JSON.parse(provider.setSettingKeys({ 'model.name': 'pro', 'general.checkpointing.enabled': true, 'general.vimMode': null }));
  assert.deepStrictEqual(next, { model: { name: 'pro' }, general: { checkpointing: { enabled: true } }, security: { auth: { selectedType: 'oauth-personal' } } });
  assert.strictEqual(fs.readFileSync(backup, 'utf8'), plain);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => provider.setSettingKeys({ '__proto__.x': 1 }), /bad key/);
  assert.throws(() => provider.setSettingKeys({ 'model.name': { a: 1 } }), /bad value/);
  // The whole file as text: the CLI allows comments, so they are kept; what is no settings object is refused.
  const commented = '{\n  // my model\n  "model": { "name": "flash" }, /* and */ "ui": { "theme": "has // no comment" }\n}\n';
  assert.strictEqual(provider.saveSettingsText(commented), commented);
  r = provider.readSettings();
  assert.deepStrictEqual([r.text, r.json], [commented, { model: { name: 'flash' }, ui: { theme: 'has // no comment' } }]);
  for (const bad of ['{ "model": ', '[1]', '"x"']) assert.throws(() => provider.saveSettingsText(bad), /Invalid JSON|must be a JSON object/, bad);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), commented);
  // A control would rewrite the file without its comments: left to the editor.
  assert.throws(() => provider.setSettingKeys({ 'model.name': 'pro' }), /has comments/);
  fs.writeFileSync(file, '{ broken');
  assert.throws(() => provider.setSettingKeys({ 'model.name': 'pro' }), SyntaxError);
  assert.strictEqual(provider.readSettings().json, null);
  fs.unlinkSync(file);
  assert.deepStrictEqual(JSON.parse(provider.setSettingKeys({ 'model.name': 'pro' })), { model: { name: 'pro' } }); // no file yet
  fs.unlinkSync(file); fs.unlinkSync(backup);
  // Only settings.json and its backup were written.
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).filter(n => /settings|creds|oauth/.test(n)), []);
});

test('context by category: the CLI\'s count for the last reply, split by an estimate from the session file', async () => {
  const { provider } = makeProvider();
  const sid = '7a1b2c3d-0000-4000-8000-00000000c0de';
  const file = writeSession('ctxproj', 'session-2026-12-08T11-00-7a1b2c3d.jsonl', [
    { sessionId: sid, projectHash: 'h', startTime: '2026-12-08T11:00:00.000Z', lastUpdated: '2026-12-08T11:05:00.000Z', kind: 'main' },
    { id: 'u1', timestamp: '2026-12-08T11:00:01.000Z', type: 'user', content: [{ text: 'U'.repeat(640) }] },
    { id: 'g1', timestamp: '2026-12-08T11:00:05.000Z', type: 'gemini', model: 'gemini-3.1-pro-preview', content: 'R'.repeat(320), tokens: { input: 9000, output: 800, cached: 0, thoughts: 200, total: 10000 },
      toolCalls: [{ id: 'read_file__1', name: 'read_file', args: { p: 'x'.repeat(303) }, status: 'success', result: [{ functionResponse: { response: { output: 'o'.repeat(1600) } } }] }] },
  ]);
  const c = (await provider.sessionUsage(file, sid)).data.context, by = Object.fromEntries(c.categories.map(x => [x.id, x.tokens]));
  assert.deepStrictEqual([c.totalTokens, c.maxTokens, c.percentage, c.model, c.note], [10000, 1048576, 1, 'gemini-3.1-pro-preview', 'total from the last reply, split estimated']);
  // 960 characters of messages, 320 of the call (its name and arguments as JSON), 1600 of results, at 3.2 a token; the rest is what the file does not hold.
  assert.deepStrictEqual([by.messages, by.skills, by.mcp_tools, by.system_prompt, by.free], [300, 100, 500, 10000 - 900, 1048576 - 10000]);
  assert.strictEqual(c.categories.find(x => x.id === 'system_prompt').name, 'System prompt, tools and memory');
});

test('compact at: the CLI compresses at the size set in Prompter, else near the model\'s limit instead of at half of it', () => {
  const { compressAt, runDefaults } = require('../src/server/providers/gemini/args');
  assert.deepStrictEqual([compressAt(0, 1048576), compressAt(400000, 1048576), compressAt(5e6, 1048576), compressAt(100000, 256000)], [0.9, 0.381, 0.9, 0.391]);
  // The system-defaults layer is the lowest: a threshold an administrator put there stays.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-gemini-compress-')), sys = path.join(dir, 'system-defaults.json'), temp = [];
  try {
    fs.writeFileSync(sys, JSON.stringify({ model: { compressionThreshold: 0.3, name: 'x' } }));
    assert.deepStrictEqual(runDefaults({ compressAt: 0.9 }, temp, { GEMINI_CLI_SYSTEM_DEFAULTS_PATH: sys }).GEMINI_CLI_SYSTEM_DEFAULTS_PATH !== undefined && JSON.parse(fs.readFileSync(temp[0], 'utf8')).model, { compressionThreshold: 0.3, name: 'x' });
  } finally { for (const f of temp) fs.rmSync(f, { force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a model\'s prices for the UI carry the long-request prices, which the large-chat warning uses', () => {
  const { pricing } = require('../src/server/providers/gemini/costs');
  const { listModels } = require('../src/server/providers/gemini/models');
  assert.deepStrictEqual(pricing('gemini-3.1-pro-preview'), { inputTokens: 2, outputTokens: 12, promptCacheReadTokens: 0.2, longPrompt: { abovePromptTokens: 200000, inputTokens: 4, outputTokens: 18, promptCacheReadTokens: 0.4 } });
  assert.strictEqual(pricing('no-such-model'), null);
  assert.ok(listModels({}).models.some(m => m.pricing && m.pricing.promptCacheReadTokens > 0));
});
