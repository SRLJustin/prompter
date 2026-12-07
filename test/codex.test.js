'use strict';
// Codex CLI provider: stream parser, rollout -> transcript, argument building, TOML encoder.
// No codex binary is needed: the provider's `bin` setting points at node itself.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-codex-'));
process.env.CODEX_HOME = path.join(tmp, 'codex-home'); // read lazily by the provider (paths.js)
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const codex = require('../src/server/providers/codex');
const { createTurnParser } = require('../src/server/providers/codex/stream');
const { tomlValue, override } = require('../src/server/providers/codex/toml');
const { shellString, toolResult } = require('../src/server/providers/codex/tools');

const ID = '0199a213-81c0-7800-8aa1-bbab2a035a53';
const dataDir = path.join(tmp, 'data');
const settings = { bin: process.execPath };
const provider = codex.create({ dataDir, store: { state: {}, save() {} }, config: () => settings });
const MCP = { prompter: { type: 'stdio', command: 'C:\\Apps\\Prompter\\prompter.exe', args: ['--mcp'], env: { PROMPTER_MCP_TOKEN: 'tok-s3cr3t-123', PROMPTER_MCP_PORT: '4567' } } };

test('TOML encoder writes strings, arrays and inline tables on one line', () => {
  assert.strictEqual(tomlValue('plain'), '"plain"');
  assert.strictEqual(tomlValue('a "q" \\ b\nc\t\u0001\u007f'), '"a \\"q\\" \\\\ b\\nc\\t\\u0001\\u007f"');
  assert.strictEqual(tomlValue(['--mcp', 'x y']), '["--mcp", "x y"]');
  assert.strictEqual(tomlValue([]), '[]');
  assert.strictEqual(tomlValue({ A_B: '1', 'odd key': true, n: 3, skip: null }), '{ A_B = "1", "odd key" = true, n = 3 }');
  assert.strictEqual(tomlValue({}), '{}');
  assert.strictEqual(override('mcp_servers.p.command', 'C:\\x\\p.exe'), 'mcp_servers.p.command="C:\\\\x\\\\p.exe"');
  assert.ok(!tomlValue({ a: 'line1\r\nline2' }).includes('\n'));
  assert.throws(() => tomlValue(null), TypeError);
  assert.throws(() => tomlValue(NaN), TypeError);
});

test('provider declares its identity, modes and capabilities', () => {
  assert.strictEqual(codex.id, 'codex');
  assert.strictEqual(provider.cliName, 'codex');
  assert.strictEqual(provider.assistantName, 'Codex');
  assert.strictEqual(provider.capabilities.mcp, true);
  assert.strictEqual(provider.capabilities.rename, false);
  assert.strictEqual(provider.renameSession, undefined);
  assert.deepStrictEqual(provider.permissionModes.map(m => m.id), ['plan', 'default', 'acceptEdits', 'bypassPermissions']);
  assert.strictEqual(provider.permissionModes[3].danger, true);
  assert.strictEqual(provider.defaultPermissionMode, 'acceptEdits');
  assert.ok(provider.efforts.includes('high'));
  assert.ok(provider.isValidSessionId(ID));
  for (const bad of ['', '../x', '-' + ID.slice(1), ID + '\n', ID.toUpperCase(), null, {}]) assert.strictEqual(provider.isValidSessionId(bad), false);
  assert.ok(provider.isValidModel('gpt-6.2-sol'));
  assert.ok(!provider.isValidModel('--yolo'));
});

test('stream parser maps codex exec --json events to UI events', () => {
  const parse = createTurnParser();
  const send = o => parse(JSON.stringify(o));
  const started = send({ type: 'thread.started', thread_id: ID });
  assert.strictEqual(started.sessionId, ID);
  assert.deepStrictEqual(started.events, [{ type: 'init', sessionId: ID }]);
  assert.deepStrictEqual(send({ type: 'turn.started' }).events, []);

  const think = send({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: '**Looking around**' } });
  assert.deepStrictEqual(think.events[0].message.content, [{ type: 'thinking', thinking: '**Looking around**' }]);

  const run = send({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'ls -la'", aggregated_output: '', exit_code: null, status: 'in_progress' } });
  assert.deepStrictEqual(run.events, [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'item_1', name: 'Bash', input: { command: 'ls -la' } }] } }]);
  const ran = send({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'ls -la'", aggregated_output: 'a.txt\n', exit_code: 0, status: 'completed' } });
  assert.deepStrictEqual(ran.events, [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'item_1', content: 'a.txt\n', is_error: false }] } }]);

  // A failed command that was never announced: the tool_use is emitted first.
  const fail = send({ type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'false', aggregated_output: 'boom', exit_code: 1, status: 'failed' } });
  assert.deepStrictEqual(fail.events.map(e => e.type), ['assistant', 'user']);
  assert.strictEqual(fail.events[1].message.content[0].is_error, true);

  const patch = send({ type: 'item.completed', item: { id: 'item_3', type: 'file_change', changes: [{ path: 'src/a.js', kind: 'update' }, { path: 'b.md', kind: 'add' }], status: 'completed' } });
  assert.strictEqual(patch.events[0].message.content[0].name, 'apply_patch');
  assert.strictEqual(patch.events[0].message.content[0].input.patch, '*** Update File: src/a.js\n*** Add File: b.md');
  assert.strictEqual(patch.events[1].message.content[0].tool_use_id, 'item_3');

  const mcpStart = send({ type: 'item.started', item: { id: 'item_4', type: 'mcp_tool_call', server: 'prompter', tool: 'notify', arguments: { title: 'hi' }, result: null, error: null, status: 'in_progress' } });
  assert.deepStrictEqual(mcpStart.events[0].message.content[0], { type: 'tool_use', id: 'item_4', name: 'mcp__prompter__notify', input: { title: 'hi' } });
  const mcpDone = send({ type: 'item.completed', item: { id: 'item_4', type: 'mcp_tool_call', server: 'prompter', tool: 'notify', arguments: { title: 'hi' }, result: { content: [{ type: 'text', text: 'sent' }], structured_content: null }, error: null, status: 'completed' } });
  assert.deepStrictEqual(mcpDone.events[0].message.content[0], { type: 'tool_result', tool_use_id: 'item_4', content: 'sent', is_error: false });

  const search = send({ type: 'item.completed', item: { id: 'item_5', type: 'web_search', query: 'node test runner', action: { type: 'search', query: 'node test runner' } } });
  assert.deepStrictEqual(search.events[0].message.content[0], { type: 'tool_use', id: 'item_5', name: 'WebSearch', input: { query: 'node test runner' } });

  const todo = send({ type: 'item.started', item: { id: 'item_6', type: 'todo_list', items: [{ text: 'read', completed: true }, { text: 'write', completed: false }] } });
  assert.deepStrictEqual(todo.events[0].message.content[0], { type: 'tool_use', id: 'item_6', name: 'TodoWrite', input: { todos: [{ content: 'read', status: 'completed' }, { content: 'write', status: 'pending' }] } });
  const todo2 = send({ type: 'item.updated', item: { id: 'item_6', type: 'todo_list', items: [{ text: 'read', completed: true }, { text: 'write', completed: true }] } });
  assert.strictEqual(todo2.events[0].message.content[0].id, 'item_6:1');
  assert.deepStrictEqual(send({ type: 'item.completed', item: { id: 'item_6', type: 'todo_list', items: [{ text: 'read', completed: true }, { text: 'write', completed: true }] } }).events, []); // unchanged

  const msg = send({ type: 'item.completed', item: { id: 'item_7', type: 'agent_message', text: 'All done.' } });
  assert.deepStrictEqual(msg.events, [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] } }]);

  const done = send({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 50, reasoning_output_tokens: 10 } });
  const r = done.events[0];
  assert.strictEqual(r.type, 'result');
  assert.strictEqual(r.isError, false);
  assert.strictEqual(r.result, 'All done.');
  assert.deepStrictEqual(r.usage, { input_tokens: 200, output_tokens: 50, cache_read_input_tokens: 1000 });
  assert.ok(Number.isFinite(r.durationMs) && r.durationMs >= 0);
});

test('stream parser reports failures once and ignores what it does not know', () => {
  const parse = createTurnParser();
  for (const junk of ['not json', 'null', '42', '[]', '{"type":"item.completed"}', '{"type":"item.completed","item":{"id":"x","type":"hologram"}}', '{"type":"item.started","item":{"type":"command_execution","command":7}}', '{"type":"future.event","x":1}']) {
    const out = parse(junk);
    assert.ok(Array.isArray(out.events), junk);
  }
  assert.deepStrictEqual(parse('{"type":"error","message":"Reconnecting... 1/5"}').events, []);
  const err = parse('{"type":"error","message":"model not available"}');
  assert.deepStrictEqual(err.events.map(e => [e.type, e.isError, e.result]), [['result', true, 'model not available']]);
  assert.deepStrictEqual(parse('{"type":"turn.failed","error":{"message":"model not available"}}').events, []);
  const p2 = createTurnParser();
  assert.strictEqual(p2('{"type":"turn.failed","error":{"message":"quota"}}').events[0].result, 'quota');
});

function writeRollout() {
  const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '01');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-01T10-00-00-${ID}.jsonl`);
  const ri = payload => ({ timestamp: '2026-12-01T10:00:01.000Z', type: 'response_item', payload });
  const recs = [
    { timestamp: '2026-12-01T10:00:00.000Z', type: 'session_meta', payload: { id: ID, timestamp: '2026-12-01T10:00:00.000Z', cwd: '/work/proj', originator: 'codex_exec', cli_version: '1.0.0', base_instructions: { text: 'You are Codex' } } },
    ri({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions>sandbox</permissions instructions>' }] }),
    ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/work/proj</cwd>\n</environment_context>' }] }),
    ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<user_instructions>\nbe brief\n</user_instructions>' }] }),
    { timestamp: '2026-12-01T10:00:01.000Z', type: 'turn_context', payload: { cwd: '/work/proj', approval_policy: 'never', model: 'gpt-6.2-sol', effort: 'high' } },
    ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the   failing test\nin utils and tell me what was wrong, in as much detail as you can manage please' }] }),
    { timestamp: '2026-12-01T10:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'Fix the failing test' } },
    ri({ type: 'reasoning', summary: [{ type: 'summary_text', text: '**Inspecting tests**' }], encrypted_content: 'gAAAA' }),
    ri({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'], workdir: '/work/proj' }), call_id: 'call_1' }),
    ri({ type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status' }), call_id: 'call_2' }),
    ri({ type: 'function_call_output', call_id: 'call_1', output: JSON.stringify({ output: '1 failing\n', metadata: { exit_code: 1, duration_seconds: 2 } }) }),
    ri({ type: 'function_call_output', call_id: 'call_2', output: 'Exit code: 0\nWall time: 0.1 seconds\nOutput:\nclean\n' }),
    ri({ type: 'custom_tool_call', status: 'completed', call_id: 'call_3', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: utils.js\n@@\n-a\n+b\n*** End Patch' }),
    ri({ type: 'custom_tool_call_output', call_id: 'call_3', output: 'Success. Updated the following files:\nM utils.js\n' }),
    ri({ type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ explanation: 'x', plan: [{ step: 'Fix', status: 'completed' }, { step: 'Verify', status: 'in_progress' }, { step: 'Report', status: 'pending' }] }), call_id: 'call_4' }),
    ri({ type: 'function_call_output', call_id: 'call_4', output: 'Plan updated' }),
    ri({ type: 'function_call', name: 'mcp__prompter__notify', arguments: '{"title":"done"}', call_id: 'call_5' }),
    ri({ type: 'function_call_output', call_id: 'call_5', output: [{ type: 'input_text', text: 'sent' }] }),
    ri({ type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'node assert' } }),
    ri({ type: 'local_shell_call', call_id: 'call_6', status: 'completed', action: { type: 'exec', command: ['echo', 'hello world'] } }),
    ri({ type: 'function_call', name: 'mystery_tool', arguments: 'not json', call_id: 'call_7' }),
    ri({ type: 'some_future_item', data: 1 }),
    { timestamp: '2026-12-01T10:00:09.000Z', type: 'event_msg', payload: { type: 'token_count', info: null } },
    ri({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed: the comparison was inverted.' }] }),
    { timestamp: '2026-12-01T10:00:10.000Z', type: 'compacted', payload: { message: 'summary' } },
  ];
  fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n{"truncated":\n');
  return file;
}

test('rollout files are listed, found and mapped to a transcript', () => {
  const file = writeRollout();
  // A sub-agent thread and an empty session are not listed.
  const dir = path.dirname(file);
  fs.writeFileSync(path.join(dir, 'rollout-2026-12-01T11-00-00-11111111-2222-7333-8444-555555555555.jsonl'), JSON.stringify({ timestamp: 't', type: 'session_meta', payload: { id: '11111111-2222-7333-8444-555555555555', cwd: '/x' } }) + '\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a rollout');

  const list = provider.listSessions(50);
  assert.strictEqual(list.length, 1);
  const meta = list[0];
  assert.strictEqual(meta.id, ID);
  assert.strictEqual(meta.cwd, '/work/proj');
  assert.strictEqual(meta.model, 'gpt-6.2-sol');
  assert.ok(meta.title.startsWith('Fix the failing test in utils'));
  assert.ok(meta.title.length <= 80);
  assert.ok(meta.mtime > 0 && meta.size > 0);
  assert.strictEqual(provider.listSessions(50)[0], meta); // cached by mtime + size

  assert.strictEqual(provider.findSession(ID), file);
  assert.strictEqual(provider.findSession('../../etc/passwd'), null);
  assert.strictEqual(provider.findSession('99999999-2222-7333-8444-555555555555'), null);
  assert.strictEqual(provider.sessionFile(file), file);

  const { meta: m2, messages, cost } = provider.transcript(file);
  assert.strictEqual(m2.id, ID);
  assert.strictEqual(cost, null);
  assert.deepStrictEqual(messages.map(m => m.type), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'divider']);

  assert.strictEqual(messages[0].message.role, 'user');
  assert.ok(messages[0].message.content.startsWith('Fix the   failing test'));
  assert.strictEqual(messages[0].ts, '2026-12-01T10:00:01.000Z');

  const a1 = messages[1].message;
  assert.strictEqual(a1.model, 'gpt-6.2-sol');
  assert.deepStrictEqual(a1.content, [
    { type: 'thinking', thinking: '**Inspecting tests**' },
    { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'npm test' } },
    { type: 'tool_use', id: 'call_2', name: 'Bash', input: { command: 'git status' } },
  ]);
  assert.deepStrictEqual(messages[2].message.content, [
    { type: 'tool_result', tool_use_id: 'call_1', content: '1 failing\n', is_error: true },
    { type: 'tool_result', tool_use_id: 'call_2', content: 'Exit code: 0\nWall time: 0.1 seconds\nOutput:\nclean\n', is_error: false },
  ]);
  assert.deepStrictEqual(messages[3].message.content, [{ type: 'tool_use', id: 'call_3', name: 'apply_patch', input: { patch: '*** Begin Patch\n*** Update File: utils.js\n@@\n-a\n+b\n*** End Patch' } }]);
  assert.strictEqual(messages[4].message.content[0].tool_use_id, 'call_3');
  assert.deepStrictEqual(messages[5].message.content, [{ type: 'tool_use', id: 'call_4', name: 'TodoWrite', input: { todos: [{ content: 'Fix', status: 'completed' }, { content: 'Verify', status: 'in_progress' }, { content: 'Report', status: 'pending' }] } }]);
  assert.deepStrictEqual(messages[7].message.content, [{ type: 'tool_use', id: 'call_5', name: 'mcp__prompter__notify', input: { title: 'done' } }]);
  assert.deepStrictEqual(messages[8].message.content, [{ type: 'tool_result', tool_use_id: 'call_5', content: 'sent', is_error: false }]);
  assert.deepStrictEqual(messages[9].message.content, [
    { type: 'tool_use', id: 'ws_1', name: 'WebSearch', input: { query: 'node assert' } },
    { type: 'tool_use', id: 'call_6', name: 'Bash', input: { command: "echo 'hello world'" } },
    { type: 'tool_use', id: 'call_7', name: 'mystery_tool', input: { arguments: 'not json' } },
    { type: 'text', text: 'Fixed: the comparison was inverted.' },
  ]);
  assert.deepStrictEqual(messages[10], { type: 'divider', text: 'Conversation compacted' });

  const md = provider.exportSession(file, 'md');
  assert.strictEqual(md.ext, 'md');
  assert.ok(md.text.includes('Fixed: the comparison was inverted.') && md.text.includes('- Bash: `npm test`'));
  assert.strictEqual(provider.exportSession(file, 'jsonl').text, fs.readFileSync(file, 'utf8'));
});

test('trash moves a rollout into the data dir and restore puts it back', () => {
  const file = provider.findSession(ID);
  const trashed = provider.trashSession(file);
  assert.ok(trashed.startsWith(path.join(dataDir, 'trash', 'codex') + path.sep));
  assert.ok(fs.existsSync(trashed) && !fs.existsSync(file));
  assert.strictEqual(provider.findSession(ID), null);
  assert.throws(() => provider.restoreSession(ID, trashed, path.join(tmp, path.basename(file))), /nothing to restore/); // outside sessions/
  assert.throws(() => provider.restoreSession(ID, file, file), /nothing to restore/); // source not in the trash
  assert.throws(() => provider.restoreSession('11111111-2222-7333-8444-555555555555', trashed, file), /nothing to restore/);
  assert.strictEqual(provider.restoreSession(ID, trashed, file), file);
  assert.strictEqual(provider.findSession(ID), file);
});

test('buildTurn builds codex exec arguments and validates every option', async () => {
  const fresh = await provider.buildTurn({ text: 'hello', cwd: tmp });
  assert.strictEqual(fresh.command.file, process.execPath);
  assert.deepStrictEqual(fresh.command.args, ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-c', 'approval_policy="never"', '-']);
  assert.strictEqual(fresh.input, 'hello');
  assert.strictEqual(fresh.cwd, tmp);
  assert.ok(!Object.keys(fresh.env).some(k => k.startsWith('PROMPTER_')));
  assert.strictEqual((await provider.buildTurn({ text: 'x' })).cwd, os.homedir());

  const full = await provider.buildTurn(
    { text: 'go', sessionId: ID, model: 'gpt-6.2-astra', effort: 'high', permissionMode: 'bypassPermissions', appendSystemPrompt: 'Be "brief".\nNo emoji.', fast: true, outputStyle: 'x', extraFlags: ['--yolo'], env: { A: '1' } },
    { mcpServers: MCP, addDirs: ['/extra/dir', 'relative', 7] });
  const a = full.command.args;
  assert.deepStrictEqual(a.slice(0, 5), ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'danger-full-access']);
  assert.deepStrictEqual(a.slice(-3), ['resume', ID, '-']); // options come before the subcommand
  assert.deepStrictEqual(a.slice(a.indexOf('-m'), a.indexOf('-m') + 2), ['-m', 'gpt-6.2-astra']);
  assert.ok(a.includes('model_reasoning_effort="high"'));
  assert.ok(a.includes('developer_instructions="Be \\"brief\\".\\nNo emoji."'));
  assert.ok(a.includes('mcp_servers.prompter.command="C:\\\\Apps\\\\Prompter\\\\prompter.exe"'));
  assert.ok(a.includes('mcp_servers.prompter.args=["--mcp"]'));
  assert.ok(a.includes('mcp_servers.prompter.env={ PROMPTER_MCP_TOKEN = "tok-s3cr3t-123", PROMPTER_MCP_PORT = "4567" }'));
  assert.deepStrictEqual(a.filter((x, i) => a[i - 1] === '--add-dir'), ['/extra/dir']);
  assert.ok(!a.includes('--yolo'));
  assert.ok(a.every(x => !/[\r\n]/.test(x)));
  // The token never reaches the command preview.
  assert.ok(!JSON.stringify(full.displayArgs).includes('tok-s3cr3t-123'));
  assert.ok(full.displayArgs.includes('mcp_servers.prompter.env={ PROMPTER_MCP_TOKEN = "<token>", PROMPTER_MCP_PORT = "4567" }'));
  assert.strictEqual(full.displayArgs.length, a.length);

  const plan = await provider.buildTurn({ text: 'x', permissionMode: 'plan' }, { addDirs: ['/extra/dir'] });
  assert.ok(plan.command.args.includes('read-only') && !plan.command.args.includes('--add-dir'));

  settings.defaultModel = 'gpt-6.1-terra';
  assert.ok((await provider.buildTurn({ text: 'x' })).command.args.join(' ').includes('-m gpt-6.1-terra'));
  assert.ok((await provider.buildTurn({ text: 'x', model: 'gpt-5.5' })).command.args.join(' ').includes('-m gpt-5.5'));
  delete settings.defaultModel;

  const rejects = [
    { text: '' }, { text: 7 }, { text: 'x', model: '--dangerously-bypass-approvals-and-sandbox' }, { text: 'x', model: 'a b' }, { text: 'x', model: ['gpt'] },
    { text: 'x', effort: 'extreme' }, { text: 'x', effort: ['high'] }, { text: 'x', permissionMode: 'constructor' },
    { text: 'x', sessionId: '--last' }, { text: 'x', sessionId: '../' + ID }, { text: 'x', sessionId: ID + ' --yolo' }, { text: 'x', appendSystemPrompt: { a: 1 } }, { text: 'x', cwd: 5 },
  ];
  for (const opts of rejects) await assert.rejects(provider.buildTurn(opts, {}), /invalid/, JSON.stringify(opts));
  await assert.rejects(provider.buildTurn(null), /invalid/);
});

test('buildTerminal runs the interactive CLI or an auth command', async () => {
  const plain = await provider.buildTerminal({ kind: null, opts: {} });
  assert.deepStrictEqual(plain.command.args, []);
  assert.strictEqual(plain.authChange, false);
  assert.strictEqual(plain.env.TERM, 'xterm-256color');

  const resumed = await provider.buildTerminal({ kind: 'claude', sessionId: ID, opts: { model: 'gpt-6.2-sol', permissionMode: 'acceptEdits' }, mcpServers: MCP });
  assert.deepStrictEqual(resumed.command.args.slice(0, 8), ['resume', ID, '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', '-m', 'gpt-6.2-sol']);
  assert.ok(resumed.command.args.some(x => x.includes('tok-s3cr3t-123')));
  assert.ok(!JSON.stringify(resumed.displayArgs).includes('tok-s3cr3t-123'));

  assert.deepStrictEqual((await provider.buildTerminal({ kind: 'login' })).command.args, ['login']);
  assert.strictEqual((await provider.buildTerminal({ kind: 'login', mcpServers: MCP })).authChange, true);
  assert.deepStrictEqual((await provider.buildTerminal({ kind: 'logout' })).command.args, ['logout']);
  assert.deepStrictEqual((await provider.buildTerminal({ kind: 'status' })).command.args, ['login', 'status']);
  for (const kind of ['constructor', 'toString', 'shell', '__proto__']) await assert.rejects(provider.buildTerminal({ kind }), /unknown terminal kind/);
  await assert.rejects(provider.buildTerminal({ kind: null, sessionId: 'nope' }), /invalid sessionId/);
});

test('auth status, models and catalog', async () => {
  assert.deepStrictEqual(codex.parseAuthStatus({ ok: true, stdout: '', stderr: 'Logged in using ChatGPT\n', error: null }), { text: 'Logged in using ChatGPT', json: { loggedIn: true, authMethod: 'chatgpt' } });
  const key = codex.parseAuthStatus({ ok: true, stdout: '', stderr: 'API key configured - sk-proj-***abcd\nnotice\n', error: null });
  assert.deepStrictEqual(key.json, { loggedIn: true, authMethod: 'apiKey' });
  assert.ok(!key.text.includes('sk-proj'));
  assert.deepStrictEqual(codex.parseAuthStatus({ ok: false, stdout: '', stderr: 'Not logged in\n', error: 'Command failed' }).json, { loggedIn: false });

  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), '# mine\nmodel = "gpt-6-luna" # small\nmodel_reasoning_effort = "low"\n\n[profiles.x]\nmodel = "other"\n');
  settings.models = ['my-org/custom-model:v2', '--bad', 'gpt-6.2-sol'];
  const m = await provider.listModels();
  assert.strictEqual(m.settingsModel, 'gpt-6-luna');
  assert.deepStrictEqual(m.defaultModel, { resolvedModel: 'gpt-6-luna' });
  assert.ok(m.models.some(x => x.id === 'my-org/custom-model:v2'));
  assert.ok(!m.models.some(x => x.id === '--bad'));
  assert.strictEqual(m.models.filter(x => x.id === 'gpt-6.2-sol').length, 1);
  for (const x of m.models) assert.ok(typeof x.label === 'string' && Array.isArray(x.aliases) && typeof x.version === 'number' && typeof x.family === 'string');
  assert.ok(m.models[0].version >= m.models[m.models.length - 1].version);
  settings.defaultModel = 'gpt-6.2-astra';
  assert.strictEqual((await provider.listModels()).settingsModel, 'gpt-6.2-astra');
  delete settings.defaultModel; delete settings.models;

  const cat = await provider.catalog();
  assert.deepStrictEqual(cat.permissionModes, ['plan', 'default', 'acceptEdits', 'bypassPermissions']);
  assert.strictEqual(cat.permissionMode, 'acceptEdits');
  assert.deepStrictEqual(cat.models, []);
  assert.ok(/^v\d+/.test(cat.version)); // node's own --version: the stand-in binary
  assert.deepStrictEqual(provider.paths(), { configDir: process.env.CODEX_HOME, settingsFile: path.join(process.env.CODEX_HOME, 'config.toml') });
});

test('shell commands and tool outputs are normalised', () => {
  assert.strictEqual(shellString(['bash', '-lc', 'ls | wc -l']), 'ls | wc -l');
  assert.strictEqual(shellString(['/bin/zsh', '-c', 'pwd']), 'pwd');
  assert.strictEqual(shellString(['git', 'commit', '-m', "it's done"]), "git commit -m 'it'\\''s done'");
  assert.strictEqual(shellString('/bin/bash -lc "echo hi"'), 'echo hi');
  assert.strictEqual(shellString("bash -lc 'echo '\\''x'\\'''"), "bash -lc 'echo '\\''x'\\'''"); // nested quotes: left alone
  assert.strictEqual(shellString(undefined), '');
  assert.deepStrictEqual(toolResult('Exit code: 2\nOutput:\nno'), { content: 'Exit code: 2\nOutput:\nno', is_error: true });
  assert.deepStrictEqual(toolResult({ content: 'x', success: false }), { content: 'x', is_error: true });
  assert.deepStrictEqual(toolResult(undefined), { content: '', is_error: false });
});

test('session meta: the context and the time of the last model call, for the cache and auto-compact', () => {
  const sessions = require('../src/server/providers/codex/sessions');
  const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '02');
  fs.mkdirSync(dir, { recursive: true });
  const id = '0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee', file = path.join(dir, `rollout-2026-12-02T09-00-00-${id}.jsonl`);
  const count = (ts, input, output) => ({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: output }, last_token_usage: { input_tokens: input, cached_input_tokens: input - 100, output_tokens: output, total_tokens: input + output }, model_context_window: 272000 }, rate_limits: null } });
  const recs = [
    { timestamp: '2026-12-02T09:00:00.000Z', type: 'session_meta', payload: { id, cwd: '/work' } },
    { timestamp: '2026-12-02T09:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5.5', cwd: '/work' } },
    { timestamp: '2026-12-02T09:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'hello' } },
    count('2026-12-02T09:00:05.000Z', 50000, 400),
    count('2026-12-02T09:01:00.000Z', 61000, 900),
    { timestamp: '2026-12-02T09:01:01.000Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: {} } }, // limits only: not a call
  ];
  fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n');
  let m = sessions.sessionMeta(file);
  assert.strictEqual(m.contextTokens, 61900); assert.strictEqual(m.contextWindow, 272000);
  assert.strictEqual(m.lastApiAt, Date.parse('2026-12-02T09:01:00.000Z'));
  assert.strictEqual(m.cacheTtlMs, 30 * 60e3);
  // After a compaction nobody has counted the context yet: nothing to compact again.
  fs.appendFileSync(file, JSON.stringify({ timestamp: '2026-12-02T09:30:00.000Z', type: 'compacted', payload: { message: 'summary' } }) + '\n');
  m = sessions.sessionMeta(file);
  assert.strictEqual(m.contextTokens, null);
  // A model of another provider set up in the CLI: its cache lifetime is not known.
  assert.strictEqual(sessions.cacheTtlMs('llama3.3'), null);
  fs.rmSync(file);
});
