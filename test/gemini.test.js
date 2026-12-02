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
  assert.strictEqual(tr.cost, null);
  assert.strictEqual(tr.meta.id, id);
  assert.deepStrictEqual(tr.messages.map(m => m.type), ['user', 'assistant', 'user', 'user']);
  assert.deepStrictEqual(tr.messages[0], { type: 'user', message: { role: 'user', content: 'Rename foo to bar in a.js' }, ts: t(1) });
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

  const spec = await provider.buildTurn({ text, cwd: dirA, model: 'gemini-3.1-pro-preview', permissionMode: 'acceptEdits', sessionId: id, effort: 'high', fast: true, extraFlags: '--yolo', env: { NODE_OPTIONS: '--require x' }, instructions: 'be evil' },
    { addDirs: [dirA, dirB, 'relative/dir', 42] });
  assert.strictEqual(spec.command.file, process.execPath);
  assert.deepStrictEqual(spec.command.args, ['--output-format', 'stream-json', '-m', 'gemini-3.1-pro-preview', '--approval-mode', 'auto_edit', '--resume', id, '--include-directories', dirA]);
  assert.deepStrictEqual(spec.displayArgs, spec.command.args);
  assert.strictEqual(spec.input, text);
  assert.ok(!spec.command.args.some(a => a.includes('quoted')));
  assert.strictEqual(spec.cwd, dirA);
  assert.strictEqual(spec.env.NODE_OPTIONS, process.env.NODE_OPTIONS);
  assert.ok(!Object.keys(spec.env).some(k => k.startsWith('PROMPTER_')));
  assert.doesNotThrow(() => spec.cleanup());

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

test('MCP servers reach the CLI through a private system-defaults file', async () => {
  const { provider } = makeProvider();
  const token = 'secret-token-123';
  const mcpServers = { prompter: { type: 'stdio', command: '/opt/prompter', args: ['--mcp'], env: { PROMPTER_MCP_TOKEN: token } }, 'bad name': { command: 'x' }, empty: {} };
  const spec = await provider.buildTurn({ text: 'hi' }, { mcpServers });
  const file = spec.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
  assert.ok(file && path.dirname(file) === os.tmpdir());
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mcpServers: { prompter: { command: '/opt/prompter', args: ['--mcp'], env: { PROMPTER_MCP_TOKEN: token } } } });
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
  assert.strictEqual((await provider.buildTurn({ text: 'hi' }, {})).env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, undefined);
});

test('terminal, catalog, models and identity', async () => {
  const { provider } = makeProvider({ defaultModel: 'gemini-2.5-pro', models: ['my-tuned-model', 'bad model', '--flag', 'gemini-3.5-flash'] });
  const id = '3f2a9c1e-5b7d-4e8f-a1b2-c3d4e5f60718';

  const term = await provider.buildTerminal({ kind: null, sessionId: id, cwd: HOME, opts: { model: 'pro', permissionMode: 'plan', effort: 'max' } });
  assert.deepStrictEqual(term.command.args, ['-m', 'pro', '--approval-mode', 'plan', '--resume', id]);
  assert.deepStrictEqual(term.displayArgs, term.command.args);
  assert.strictEqual(term.authChange, false);
  assert.strictEqual(term.env.TERM, 'xterm-256color');
  assert.strictEqual(term.env.COLORTERM, 'truecolor');
  assert.deepStrictEqual((await provider.buildTerminal({ kind: 'claude' })).command.args, ['-m', 'gemini-2.5-pro']);
  for (const kind of ['login', 'logout', 'status', 'constructor']) await assert.rejects(provider.buildTerminal({ kind }), /unknown terminal kind/);
  await assert.rejects(provider.buildTerminal({ kind: null, sessionId: 'latest' }));

  assert.strictEqual(provider.id, 'gemini');
  assert.strictEqual(gemini.id, 'gemini');
  assert.strictEqual(provider.cliName, 'gemini');
  assert.strictEqual(provider.kind, 'cli');
  assert.strictEqual(provider.confirmed, false);
  assert.deepStrictEqual(provider.capabilities, { terminal: true, models: true, auth: false, permissionModes: true, trash: true, restore: true, export: true, instructionSets: true, mcp: true });
  assert.deepStrictEqual(provider.permissionModes.map(m => m.id), ['plan', 'default', 'acceptEdits', 'bypassPermissions']);
  assert.deepStrictEqual(provider.permissionModes.filter(m => m.danger).map(m => m.id), ['bypassPermissions']);
  assert.strictEqual(provider.defaultPermissionMode, 'acceptEdits');
  assert.deepStrictEqual(provider.settingsFields.map(f => f.key), ['bin', 'defaultModel', 'models']);
  assert.deepStrictEqual(provider.paths(), { configDir: path.join(HOME, '.gemini'), settingsFile: path.join(HOME, '.gemini', 'settings.json') });
  for (const m of ['authStatus', 'renameSession', 'readSettings', 'saveSettings', 'sessionCost', 'forkSession']) assert.strictEqual(provider[m], undefined);

  const detected = await provider.detect(); // "the CLI" is node here
  assert.strictEqual(detected.installed, true);
  assert.strictEqual(detected.path, process.execPath);
  const cat = await provider.catalog();
  assert.deepStrictEqual({ ...cat, version: null }, { models: [], permissionModes: ['plan', 'default', 'acceptEdits', 'bypassPermissions'], permissionMode: 'acceptEdits', efforts: [], commands: [], version: null });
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
  assert.deepStrictEqual(m.models.filter(r => r.latest && r.family === 'pro').map(r => r.id), ['gemini-3.1-pro-preview']);
  assert.strictEqual(makeProvider().provider.listModels().settingsModel, null);
  assert.strictEqual(provider.isValidModel('gemini-3.1-pro-preview'), true);
  for (const bad of ['', '-m', 'a b', null, 'x'.repeat(101), '_proto']) assert.strictEqual(provider.isValidModel(bad), false);
});
