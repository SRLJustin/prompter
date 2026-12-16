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
  // Every one of these has its member: rename and fork are the CLI's own (thread/name/set, thread/fork).
  for (const [cap, member] of [['rename', 'renameSession'], ['fork', 'forkSession'], ['costs', 'sessionCost'], ['folderTrust', 'trustFolder'], ['compact', 'buildTurn']]) {
    assert.strictEqual(provider.capabilities[cap], true, cap);
    assert.strictEqual(typeof provider[member], 'function', member);
  }
  assert.strictEqual(typeof provider.autoTitle, 'function');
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
    ri({ type: 'reasoning', id: 'r1', summary: [{ type: 'summary_text', text: '**Inspecting tests**' }], encrypted_content: 'gAAAA' }),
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
    ri({ type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed: the comparison was inverted.' }] }),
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
  assert.deepStrictEqual({ total: cost.total, subagentFiles: cost.subagentFiles, unpriced: cost.unpriced }, { total: 0, subagentFiles: 0, unpriced: [] }); // no call was counted in this one
  assert.deepStrictEqual(messages.map(m => m.type), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'divider', 'compact']);
  // The summary the conversation continues from, folded under the divider.
  assert.deepStrictEqual(messages[11], { type: 'compact', text: 'summary' });

  assert.strictEqual(messages[0].message.role, 'user');
  assert.ok(messages[0].message.content.startsWith('Fix the   failing test'));
  assert.strictEqual(messages[0].ts, '2026-12-01T10:00:01.000Z');

  const a1 = messages[1].message;
  assert.strictEqual(a1.model, 'gpt-6.2-sol');
  assert.deepStrictEqual(a1.content, [
    { type: 'thinking', thinking: '**Inspecting tests**', itemId: 'r1' },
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
    { type: 'text', text: 'Fixed: the comparison was inverted.', itemId: 'm1' },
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
    { text: 'go', sessionId: ID, model: 'gpt-6.2-astra', effort: 'high', permissionMode: 'bypassPermissions', appendSystemPrompt: 'Be "brief".\nNo emoji.', fast: true, outputStyle: 'x', thinkingSummaries: false, env: { A: '1' },
      extraFlags: [{ flag: '--search', value: '' }, { flag: '-c', value: 'web_search="cached"\nfeatures.x=true' }, { flag: '--add-dir', value: '/more/dir' }, { flag: '--enable', value: 'unified_exec' }] },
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
  assert.deepStrictEqual(a.filter((x, i) => a[i - 1] === '--add-dir'), ['/extra/dir', '/more/dir']);
  assert.ok(!a.includes('--yolo'));
  // Advanced options: the flags flags.js offers, in the CLI's own syntax, and the variables in its environment.
  assert.ok(a.includes('--search') && a.includes('web_search="cached"') && a.includes('features.x=true'));
  assert.deepStrictEqual(a.slice(a.indexOf('--enable'), a.indexOf('--enable') + 2), ['--enable', 'unified_exec']);
  assert.strictEqual(full.env.A, '1');
  // Fast mode is the CLI's service tier, Thinking text off its "no reasoning summaries".
  assert.ok(a.includes('service_tier="priority"') && a.includes('model_reasoning_summary="none"'));
  assert.ok(!(await provider.buildTurn({ text: 'x', model: 'my-own-model', fast: true })).command.args.join(' ').includes('service_tier'));
  for (const [extraFlags, why] of [[[{ flag: '--yolo', value: '' }], /Prompter sets it/], [[{ flag: '--remote', value: 'ws://x' }], /flag not allowed/], [[{ flag: '--nope', value: '' }], /flag not allowed/], [['--yolo'], /flag not allowed/],
    [[{ flag: '-c', value: 'model="x"' }], /Prompter sets this itself/], [[{ flag: '-c', value: 'mcp_servers.prompter.command="x"' }], /Prompter sets this itself/], [[{ flag: '-c', value: 'no equals' }], /key=value/], [[{ flag: '--add-dir', value: 'relative' }], /absolute/], [[{ flag: '--enable', value: 'a b' }], /bad feature/]]) await assert.rejects(provider.buildTurn({ text: 'x', extraFlags }), why, JSON.stringify(extraFlags));
  assert.ok((await provider.buildTurn({ text: 'x', extraFlags: [{ flag: '-c', value: 'model_provider="oss"' }] })).command.args.includes('model_provider="oss"')); // only Prompter's own keys are refused
  for (const env of [{ CODEX_HOME: '/x' }, { codex_bin: '/x' }, { NODE_OPTIONS: '-r x' }, { 'A B': '1' }]) await assert.rejects(provider.buildTurn({ text: 'x', env }), /invalid env/, JSON.stringify(env));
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

  // Advanced options and Fast mode reach the terminal too; a sign-in terminal gets none of them.
  const adv = await provider.buildTerminal({ kind: null, opts: { model: 'gpt-6.2-sol', fast: true, env: { HTTPS_PROXY: 'http://p:1' }, extraFlags: [{ flag: '--search', value: '' }, { flag: '--config', value: 'tui.theme="dark"' }] } });
  assert.ok(adv.command.args.includes('--search') && adv.command.args.includes('tui.theme="dark"') && adv.command.args.includes('service_tier="priority"'), adv.command.args.join(' '));
  assert.strictEqual(adv.env.HTTPS_PROXY, 'http://p:1');
  await assert.rejects(provider.buildTerminal({ kind: null, opts: { env: { CODEX_HOME: '/x' } } }), /invalid env/);
  assert.strictEqual((await provider.buildTerminal({ kind: 'login', opts: { env: { X: '1' } } })).env.X, undefined);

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
  assert.deepStrictEqual(provider.paths(), { configDir: process.env.CODEX_HOME, settingsFile: path.join(process.env.CODEX_HOME, 'config.toml'), settingsBackup: path.join(process.env.CODEX_HOME, 'config.toml.prompter-backup') });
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
  assert.strictEqual(m.cacheTtlMs, null); // the rollout alone cannot identify the login
  // After a compaction nobody has counted the context yet: nothing to compact again.
  fs.appendFileSync(file, JSON.stringify({ timestamp: '2026-12-02T09:30:00.000Z', type: 'compacted', payload: { message: 'summary' } }) + '\n');
  m = sessions.sessionMeta(file);
  assert.strictEqual(m.contextTokens, null);
  // A model of another provider set up in the CLI: its cache lifetime is not known.
  assert.strictEqual(sessions.cacheTtlMs('llama3.3'), null);
  fs.rmSync(file);
});

// ---------------------------------------------------------------------------------------------
// What follows runs against the stand-in app-server (test/fixtures/fake-codex-app-server.js), which
// speaks the protocol as the CLI's source describes it (openai/codex main, read 2026-12-08). Nobody
// here has the CLI or an account: these check Prompter's side of the protocol, not the CLI's.
const { spawn } = require('child_process');
const FIX = path.join(__dirname, 'fixtures');
const TURN = path.join(__dirname, '..', 'src', 'server', 'agent', 'turn.js');
const FAKE = { file: process.execPath, args: [path.join(FIX, 'fake-codex-app-server.js')] };
const childEnv = extra => { const e = { ...process.env, ...extra }; delete e.NODE_TEST_CONTEXT; return e; };
const END = Symbol('end of input');
/** One bridge turn against the stand-in: its events and what the stand-in was sent. */
function runTurn(spec, { env = {}, push = [], endAt = 0, react = null } = {}) {
  const log = path.join(fs.mkdtempSync(path.join(tmp, 'bridge-')), 'log.jsonl');
  const child = spawn(process.execPath, [TURN], { env: childEnv({ FAKE_LOG: log, ...env }), stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.write(JSON.stringify({ bridge: 'codex', label: 'Codex CLI', command: FAKE, cwd: os.tmpdir(), ...spec }) + '\n');
  for (const p of push) setTimeout(() => child.stdin.write(p.line), p.at);
  setTimeout(() => child.stdin.end(), endAt);
  let out = '', err = '', seen = 0;
  child.stdout.on('data', d => {
    out += d;
    if (!react) return;
    // `react(event)`: a line to write when an event comes, END to close the input, or nothing.
    const lines = out.split('\n'); lines.pop();
    for (const l of lines.slice(seen)) { const w = react(JSON.parse(l)); if (w === END) child.stdin.end(); else if (w) child.stdin.write(w); }
    seen = lines.length;
  });
  child.stderr.on('data', d => { err += d; });
  return new Promise(resolve => child.on('close', code => {
    const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    resolve({ code, err, events: out.split('\n').filter(Boolean).map(l => JSON.parse(l)), logged, got: logged.filter(x => x.got).map(x => x.got) });
  }));
}
/** A provider whose `codex` is the stand-in (a shell script, so not on Windows). */
function fakeCli(state = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'cli-'));
  const bin = path.join(dir, 'codex'), log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi\nFAKE_LOG="${log}" exec "${process.execPath}" "${FAKE.args[0]}" "$@"\n`, { mode: 0o755 });
  const store = { state, saved: 0, save() { this.saved++; } };
  const env = process.env.NODE_TEST_CONTEXT; delete process.env.NODE_TEST_CONTEXT; // the stand-in exits under it; cleanEnv copies process.env
  test.after(() => { if (env) process.env.NODE_TEST_CONTEXT = env; });
  const p = codex.create({ dataDir: dir, store, config: () => ({ bin }), agentCommand: () => ({ command: process.execPath, args: [TURN] }) });
  return { p, store, dir, got: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.got).map(x => x.got) : []) };
}
const UNIX = { skip: process.platform === 'win32' };
const rec = (type, payload, ts = '2026-12-02T10:00:00.000Z') => ({ timestamp: ts, type, payload });
function rollout(id, recs, day = '02') {
  const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', day);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-${day}T10-00-00-${id}.jsonl`);
  fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}
const userMsg = text => rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const tokens = (input, cached, output, ts) => rec('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output }, last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output }, model_context_window: 272000 } }, ts);

test('Codex cache expiry follows login changes even for an unchanged rollout', UNIX, async t => {
  const { decide } = require('../src/server/autocompact');
  const id = '0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeef';
  const file = rollout(id, [rec('session_meta', { id }), rec('turn_context', { model: 'gpt-5.6' }), userMsg('hello'), tokens(60000, 0, 500)]);
  t.after(() => fs.rmSync(file));
  const bin = path.join(tmp, 'login-status');
  const p = codex.create({ dataDir, config: () => ({ bin }) });
  for (const [status, ttl] of [['API key configured', 1800000], ['Logged in using ChatGPT', null], ['Unknown', null], ['API key configured', 1800000]]) {
    fs.writeFileSync(bin, `#!/bin/sh
[ "$*" = "login status" ] || exit 1
echo "${status}" >&2
`, { mode: 0o755 });
    p.onAuthChanged();
    await p.prepareSessionMeta();
    const meta = p.sessionMeta(file);
    assert.strictEqual(meta.cacheTtlMs, ttl);
    assert.strictEqual(p.listSessions(50).find(s => s.id === id).cacheTtlMs, ttl);
    assert.strictEqual(p.transcript(file).meta.cacheTtlMs, ttl);
    assert.strictEqual(meta.contextTokens, 60500);
    assert.strictEqual(decide(meta, 180000, meta.lastApiAt + 28 * 60000), ttl ? 'now' : 'never');
  }
});

test('sub-agents, live: a spawned thread\'s steps show inside its Agent step, with a task row', async () => {
  const r = await runTurn({ text: 'go', model: 'gpt-6.2-sol' }, { env: { FAKE_MODE: 'subagent' } });
  assert.strictEqual(r.code, 0, r.err);
  const ev = r.events;
  // The spawn is an Agent step of the reply.
  const agent = ev.filter(e => e.type === 'assistant').flatMap(e => e.message.content).find(b => b.type === 'tool_use' && b.id === 'col1');
  assert.deepStrictEqual(agent, { type: 'tool_use', id: 'col1', name: 'Agent', input: { description: 'Check the tests', prompt: 'Check the tests\nAll of them', subagent_type: 'agent', model: 'gpt-6-luna' } });
  // What the sub-agent did goes into it: also the step that came before the spawn named its thread.
  const subs = ev.filter(e => e.type === 'sub');
  assert.ok(subs.length === 3 && subs.every(s => s.parent === 'col1'), JSON.stringify(subs));
  assert.deepStrictEqual(subs[0].message.content, [{ type: 'tool_use', id: 'k-c1', name: 'Bash', input: { command: 'npm test' } }]);
  assert.deepStrictEqual(subs[1].message.content, [{ type: 'tool_result', tool_use_id: 'k-c1', content: 'ok\n', is_error: false }]);
  assert.deepStrictEqual(subs[2].message.content, [{ type: 'text', text: 'All tests pass.', itemId: 'k-m1' }]);
  assert.strictEqual(subs[0].message.model, 'gpt-6-luna');
  assert.notStrictEqual(subs[0].message.id, subs[2].message.id); // the window tells a sub-agent's messages apart by id
  assert.ok(ev.some(e => e.type === 'tooloutput' && e.tool === 'k-c1' && e.append === 'ok\n'));
  // Nothing of it leaks into the reply itself, and its turn's end does not end the session's.
  const mainText = ev.filter(e => e.type === 'assistant').flatMap(e => e.message.content).filter(b => b.type === 'text').map(b => b.text);
  assert.deepStrictEqual(mainText, ['Done: go']);
  assert.strictEqual(ev.filter(e => e.type === 'result').length, 1);
  assert.ok(ev.findIndex(e => e.type === 'sub') < ev.findIndex(e => e.type === 'result'));
  // The row above the message box: started, what it does, ended; and how many still run.
  const tasks = ev.filter(e => e.type === 'task');
  assert.deepStrictEqual(tasks.map(t => t.status), ['started', 'progress', 'completed']);
  assert.deepStrictEqual([tasks[0].id, tasks[0].tool, tasks[0].kind, tasks[0].agent, tasks[0].description], ['th-kid1', 'col1', 'local_agent', 'scout', 'Check the tests']);
  assert.strictEqual(tasks[1].description, 'npm test');
  assert.deepStrictEqual(ev.filter(e => e.type === 'bgtasks').map(e => e.count), [1, 0]);
  // The "wait" step reports what the sub-agent answered.
  const waited = ev.filter(e => e.type === 'user').flatMap(e => e.message.content).find(b => b.tool_use_id === 'col2');
  assert.strictEqual(waited.content, 'All tests pass.');
  // The sub-agent's tokens are in the turn's cost (800 in + 100 out on gpt-6-luna, with the session's own).
  const res = ev.find(e => e.type === 'result');
  const own = (200 * 2 + 1000 * 0.1 + 300 * 10) / 1e6, kid = (800 * 0.1 + 100 * 0.5) / 1e6;
  assert.ok(Math.abs(res.cost - (own + kid)) < 1e-12, String(res.cost));
});

test('sub-agents, live: one announced by its activity gets a step of its own, and is waited for after the reply', async () => {
  const r = await runTurn({ text: 'go' }, { env: { FAKE_MODE: 'activity' } }); // stdin ends at once: nothing more will be sent
  assert.strictEqual(r.code, 0, r.err);
  const ev = r.events, at = t => ev.findIndex(t);
  const step = ev.filter(e => e.type === 'assistant').flatMap(e => e.message.content).find(b => b.id === 'act1');
  assert.deepStrictEqual(step, { type: 'tool_use', id: 'act1', name: 'Agent', input: { description: 'checker', prompt: '', subagent_type: 'checker', model: 'gpt-6-luna' } });
  // The reply ended while it still ran: the bridge stayed (ending it would end the CLI and the sub-agent).
  const sub = ev.find(e => e.type === 'sub');
  assert.deepStrictEqual([sub.parent, sub.message.content[0].text], ['act1', 'Checked.']);
  assert.ok(at(e => e.type === 'result') < at(e => e.type === 'sub'));
  assert.deepStrictEqual(ev.filter(e => e.type === 'bgtasks').map(e => e.count), [1, 0]);
  assert.deepStrictEqual(ev.filter(e => e.type === 'task').map(t => [t.status, t.agent]), [['started', 'checker'], ['completed', 'checker']]);
  assert.ok(ev.some(e => e.type === 'user' && e.message.content[0].tool_use_id === 'act1' && e.message.content[0].content === 'Checked.'));
  assert.strictEqual(ev.filter(e => e.type === 'result').length, 1);
});

test('sub-agents, saved: their rollouts are attached to the step that started them, and counted in the cost', () => {
  const P = '0199b000-0000-7000-8000-00000000000a', K1 = '0199b000-0000-7000-8000-00000000000b', K2 = '0199b000-0000-7000-8000-00000000000c';
  const kidRecs = (id, text, extra = {}) => [
    rec('session_meta', { id, parent_thread_id: P, cwd: '/w', agent_nickname: 'scout', source: { subagent: { thread_spawn: { parent_thread_id: P, depth: 1 } } }, ...extra }),
    rec('turn_context', { cwd: '/w', model: 'gpt-6-luna', turn_id: 'kt' }),
    userMsg('Check ' + text),
    rec('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm test"}', call_id: 'k_' + text }),
    rec('response_item', { type: 'function_call_output', call_id: 'k_' + text, output: 'ok' }),
    tokens(1000, 0, 100),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: text + ' pass.' }] }),
  ];
  rollout(K1, kidRecs(K1, 'tests'));
  rollout(K2, kidRecs(K2, 'lint'));
  const file = rollout(P, [
    rec('session_meta', { id: P, cwd: '/w' }),
    rec('event_msg', { type: 'task_started', turn_id: 'pt1' }),
    rec('turn_context', { cwd: '/w', model: 'gpt-6.2-sol', turn_id: 'pt1' }),
    userMsg('Check everything'),
    rec('response_item', { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ message: 'Check lint\nwith care', agent_type: 'worker' }), call_id: 'sp_lint' }),
    // A legacy rollout keeps no link: the result that names the thread tells which step started it.
    rec('response_item', { type: 'function_call_output', call_id: 'sp_lint', output: JSON.stringify({ agent_id: K2 }) }),
    rec('response_item', { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ message: 'Check tests' }), call_id: 'sp_tests' }),
    rec('response_item', { type: 'function_call_output', call_id: 'sp_tests', output: 'started' }),
    // A paginated thread keeps the turn's item, which names the thread itself.
    rec('event_msg', { type: 'item_completed', thread_id: P, turn_id: 'pt1', item: { type: 'CollabAgentToolCall', id: 'sp_tests', tool: 'spawn_agent', status: 'completed', sender_thread_id: P, receiver_thread_ids: [K1] } }),
    tokens(2000, 1000, 500),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Both pass.' }] }),
    rec('event_msg', { type: 'task_complete', turn_id: 'pt1' }),
  ]);
  assert.deepStrictEqual(provider.listSessions(50).map(m => m.id).filter(id => [P, K1, K2].includes(id)), [P]); // sub-agents are not sessions of their own
  const { messages, cost } = provider.transcript(file);
  const uses = messages.filter(m => m.type === 'assistant').flatMap(m => m.message.content).filter(b => b.type === 'tool_use');
  assert.deepStrictEqual(uses[0], { type: 'tool_use', id: 'sp_lint', name: 'Agent', input: { description: 'Check lint', prompt: 'Check lint\nwith care', subagent_type: 'worker' } });
  const subs = messages.filter(m => m.type === 'sub');
  const of = call => subs.filter(s => s.parent === call).map(s => s.message.content[0]);
  assert.deepStrictEqual(of('sp_lint').map(b => b.type), ['tool_use', 'tool_result', 'text']);
  assert.strictEqual(of('sp_lint')[2].text, 'lint pass.');
  assert.strictEqual(of('sp_tests')[2].text, 'tests pass.');
  assert.strictEqual(subs.length, 6);
  assert.ok(!subs.some(s => JSON.stringify(s.message).includes('Check tests'))); // its prompt is the step's brief
  assert.strictEqual(new Set(subs.filter(s => s.message.id).map(s => s.message.id)).size, 4); // ids differ between sub-agents
  // They come right after the message with their step.
  assert.ok(messages.findIndex(m => m.type === 'sub') > messages.findIndex(m => m.type === 'assistant'));
  // Cost: the session's own calls, and the sub-agents' apart.
  const main = (1000 * 2 + 1000 * 0.1 + 500 * 10) / 1e6, sub = 2 * (1000 * 0.1 + 100 * 0.5) / 1e6;
  assert.ok(Math.abs(cost.main - main) < 1e-12 && Math.abs(cost.subagents - sub) < 1e-12 && Math.abs(cost.total - main - sub) < 1e-12, JSON.stringify(cost));
  assert.strictEqual(cost.subagentFiles, 2);
  assert.deepStrictEqual(Object.keys(cost.byModel).sort(), ['gpt-6-luna', 'gpt-6.2-sol']);
});

test('costs: each call priced at the API\'s rates, per reply, per day, and unpriced models named', () => {
  const S = '0199c000-0000-7000-8000-000000000001';
  const file = rollout(S, [
    rec('session_meta', { id: S, cwd: '/w' }),
    rec('turn_context', { cwd: '/w', model: 'gpt-6.2-sol', turn_id: 't1' }),
    userMsg('One'),
    rec('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'c1' }),
    tokens(10000, 0, 1000, '2026-12-02T10:00:05.000Z'),
    rec('response_item', { type: 'function_call_output', call_id: 'c1', output: 'a' }),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }),
    tokens(21000, 10000, 1500, '2026-12-02T10:00:09.000Z'),
    tokens(21000, 10000, 1500, '2026-12-02T10:00:10.000Z'), // the CLI repeats a total: not a call
    rec('turn_context', { cwd: '/w', model: 'some-local-model', turn_id: 't2' }),
    userMsg('Two'),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Again.' }] }),
    tokens(30000, 10000, 2000, '2026-12-03T09:00:00.000Z'),
  ]);
  const c = provider.sessionCost(file);
  const first = (10000 * 2 + 1000 * 10) / 1e6, second = (1000 * 2 + 10000 * 0.1 + 500 * 10) / 1e6;
  assert.ok(Math.abs(c.total - first - second) < 1e-12, String(c.total));
  assert.deepStrictEqual(c.unpriced, ['some-local-model']);
  assert.deepStrictEqual({ ...c.byModel['gpt-6.2-sol'], usd: 0 }, { usd: 0, replies: 2, inp: 11000, out: 1500, cr: 10000, cw: 0, priced: true });
  assert.strictEqual(c.byModel['some-local-model'].priced, false);
  assert.strictEqual(Object.keys(c.byDay).length, 2);
  // Per reply, by the id the transcript gives each assistant message.
  const t = provider.transcript(file);
  const ids = t.messages.filter(m => m.type === 'assistant').map(m => m.message.id);
  assert.strictEqual(new Set(ids).size, 3);
  assert.ok(Math.abs(t.cost.perReply[ids[0]] - first) < 1e-12 && Math.abs(t.cost.perReply[ids[1]] - second) < 1e-12);
  assert.strictEqual(t.cost.perReply[ids[2]], undefined); // no price, no figure
  assert.deepStrictEqual(Object.keys(c), ['total', 'main', 'subagents', 'subagentFiles', 'byModel', 'byDay', 'unpriced', 'perReply']); // the Claude provider's shape
  // The lifetime stats read the same figures.
  assert.strictEqual(require('../src/server/providers/codex/sessions').sessionUsage(file).byModel['gpt-6.2-sol'].replies, 2);
  const prices = require('../src/server/providers/codex/prices');
  assert.strictEqual(prices.costOf('gpt-5.5-2026-04-23', { input: 1e5, cached: 0, output: 0 }), 0.5); // a dated snapshot is its model
  assert.strictEqual(prices.costOf('gpt-6.2-sol', { input: 1e5, cached: 0, output: 0 }, true), 0.4); // Fast tier: twice Standard ...
  assert.deepStrictEqual(prices.priceFor('gpt-5.5', { fast: true }), { inputTokens: 12.5, promptCacheReadTokens: 1.25, outputTokens: 75 }); // ... where the page does not say otherwise
  assert.deepStrictEqual(prices.priceFor('gpt-5-mini', { fast: true }), { inputTokens: 0.45, promptCacheReadTokens: 0.045, outputTokens: 3.6 });
  // A request above 272k input tokens: the long-context price, for the models that have one.
  assert.deepStrictEqual(prices.priceFor('gpt-6.2-sol', { inputTokens: 300000 }), { inputTokens: 4, promptCacheReadTokens: 0.2, outputTokens: 15 });
  assert.strictEqual(prices.costOf('gpt-5.5', { input: 1e6, cached: 0, output: 0 }), 10);
  assert.deepStrictEqual(prices.priceFor('gpt-5.4-mini', { inputTokens: 300000 }), prices.priceFor('gpt-5.4-mini'));
  assert.deepStrictEqual(prices.priceFor('gpt-5.5', { fast: true, inputTokens: 300000 }), prices.priceFor('gpt-5.5', { fast: true })); // no long-context Fast price on the page
  assert.deepStrictEqual(provider.priceTable()['gpt-6-luna'], { inputTokens: 0.1, promptCacheReadTokens: 0.01, outputTokens: 0.5 }); // for the lifetime stats
  assert.strictEqual(prices.costOf('who-knows', { input: 1, cached: 0, output: 1 }), null);
});

test('images: a message\'s image files go to Codex as localImage items, in a turn and when steering', async () => {
  const dataDir = fs.mkdtempSync(path.join(tmp, 'img-'));
  const att = path.join(dataDir, 'attachments'); fs.mkdirSync(att);
  const png = path.join(att, 'shot.png'), txt = path.join(att, 'notes.txt'), outside = path.join(tmp, 'outside.png');
  for (const f of [png, txt, outside]) fs.writeFileSync(f, 'x');
  const block = files => `\n\n<attachments>\nFiles attached to this message (open them with the Read tool when you need to see them):\n${files.map((f, i) => `[image-${i + 1}]: ${f}`).join('\n')}\n</attachments>`;
  const text = 'What is this?' + block([png, txt, outside]);
  const steer = JSON.stringify({ type: 'user', text: 'And this' + block([png]) }) + '\n';
  // Sent when the turn's command writes its first line, not after a fixed wait: on a busy machine a timer fires before the turn has started, and the message becomes the next turn instead.
  let sent = false;
  const r = await runTurn({ text, dataDir }, { react: ev => (!sent && JSON.stringify(ev).includes('a.txt') ? (sent = true, steer) : null), endAt: 4000, env: { FAKE_LONG: '1500' } });
  assert.strictEqual(r.code, 0, r.err);
  const start = r.got.find(m => m.method === 'turn/start').params.input;
  // The text as written (its paths are how the chat shows the files), then the image inside the attachments folder only.
  assert.deepStrictEqual(start, [{ type: 'text', text, text_elements: [] }, { type: 'localImage', path: png }]);
  const steered = r.got.find(m => m.method === 'turn/steer').params.input;
  assert.deepStrictEqual(steered.map(i => i.type), ['text', 'localImage']);
  assert.strictEqual(steered[1].path, png);
  // Without a data dir (an older turn spec) nothing is added.
  const plain = await runTurn({ text });
  assert.deepStrictEqual(plain.got.find(m => m.method === 'turn/start').params.input.map(i => i.type), ['text']);
});

test('images, saved: a rollout\'s image tags become the message\'s files, inline images its image blocks', () => {
  const S = '0199c000-0000-7000-8000-000000000002';
  const file = rollout(S, [
    rec('session_meta', { id: S, cwd: '/w' }),
    rec('turn_context', { cwd: '/w', model: 'gpt-6.2-sol' }),
    // As the CLI writes a local image: an open tag with its path, the image, a close tag (models.rs local_image_content_items).
    rec('response_item', { type: 'message', role: 'user', content: [
      { type: 'input_text', text: 'Look at this' },
      { type: 'input_text', text: '<image name=[Image #1] path="/pics/a b.png">' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' }, { type: 'input_text', text: '</image>' },
    ] }),
    // One given by URL has no file: the picture itself is kept.
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<image>' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,QUJD' }, { type: 'input_text', text: '</image>' }, { type: 'input_text', text: 'and this' }] }),
    // One Prompter sent names its files already.
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Mine\n\n<attachments>\nFiles attached to this message:\n[image-1]: /d/x.png\n</attachments>' }, { type: 'input_text', text: '<image name=[Image #1] path="/d/x.png">' }, { type: 'input_image', image_url: 'data:image/png;base64,BBBB' }, { type: 'input_text', text: '</image>' }] }),
  ]);
  const m = provider.transcript(file).messages;
  assert.strictEqual(m[0].message.content, 'Look at this\n\n<attachments>\nAttached files:\n[image-1]: /pics/a b.png\n</attachments>');
  assert.deepStrictEqual(m[1].message.content, [{ type: 'text', text: 'and this' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }]);
  assert.strictEqual(m[2].message.content, 'Mine\n\n<attachments>\nFiles attached to this message:\n[image-1]: /d/x.png\n</attachments>');
  assert.strictEqual(provider.sessionMeta(file).title, 'Look at this'); // the tags are not part of the title
});

test('question cards: what the agent asks reaches the user, and the answers go back by question id', async () => {
  const mcp = answers => ({ fake: { command: process.execPath, args: [path.join(FIX, 'fake-question-mcp.js')], env: { FAKE_ANSWERS: answers } } });
  const r = await runTurn({ text: 'x', permissionMode: 'bypassPermissions', mcpServers: mcp(JSON.stringify({ 'Which files?': 'Changed', 'Which files? (2)': ' because ', 'Not asked': 'x' })), approveTool: 'mcp__fake__approve' }, { env: { FAKE_MODE: 'question' } });
  assert.strictEqual(r.code, 0, r.err);
  const asked = r.logged.find(x => x.asked).asked;
  // The card the approve tool shows for AskUserQuestion; a secret is not asked for, two questions with one text are told apart.
  assert.strictEqual(asked.tool_name, 'AskUserQuestion');
  assert.deepStrictEqual(asked.input.questions, [
    { question: 'Which files?', header: 'Scope', options: [{ label: 'All', description: 'Every file' }, { label: 'Changed', description: 'Only what changed' }], multiSelect: false },
    { question: 'Which files? (2)', header: 'Why', options: [], multiSelect: false },
  ]);
  // ToolRequestUserInputResponse: { answers: { <id>: { answers: [text] } } }. Asked even in Full access.
  assert.deepStrictEqual(r.logged.find(x => x.answered).answered, { answers: { scope: { answers: ['Changed'] }, why: { answers: ['because'] } } });
  // Skipped, or nobody to ask: no answers, and the turn goes on.
  const skipped = await runTurn({ text: 'x', mcpServers: mcp('skip'), approveTool: 'mcp__fake__approve' }, { env: { FAKE_MODE: 'question' } });
  assert.deepStrictEqual(skipped.logged.find(x => x.answered).answered, { answers: {} });
  const nobody = await runTurn({ text: 'x' }, { env: { FAKE_MODE: 'question' } });
  assert.deepStrictEqual(nobody.logged.find(x => x.answered).answered, { answers: {} });
  assert.strictEqual(nobody.events.find(e => e.type === 'result').result, 'Done: x');
});

test('slash commands: compact, review and the folder\'s skills; a skill and /review go to Codex its own way', async () => {
  const r = await runTurn({ text: '/release-notes since v1' });
  assert.strictEqual(r.code, 0, r.err);
  // What the turn says it runs, for GET /api/commands (the bridge parser passes it on).
  const cmds = r.events.find(e => e.type === 'commands').commands;
  assert.deepStrictEqual(cmds.map(c => c.name), ['compact', 'review', 'release-notes']); // a skill that is turned off is left out
  assert.deepStrictEqual(cmds[2], { name: 'release-notes', description: 'Write release notes', argumentHint: '' });
  assert.deepStrictEqual(r.got.find(m => m.method === 'skills/list').params, { cwds: [os.tmpdir()] });
  // The skill: named in the text the CLI's way, with its skill item (UserInput::Skill { name, path }).
  assert.deepStrictEqual(r.got.find(m => m.method === 'turn/start').params.input, [{ type: 'text', text: '$release-notes since v1', text_elements: [] }, { type: 'skill', name: 'release-notes', path: '/skills/release-notes/SKILL.md' }]);
  // A slash that is no skill stays an ordinary message.
  const plain = await runTurn({ text: '/unknown thing' });
  assert.deepStrictEqual(plain.got.find(m => m.method === 'turn/start').params.input, [{ type: 'text', text: '/unknown thing', text_elements: [] }]);
  // /review is review/start, never a message to the model; the review is the reply.
  const rev = await runTurn({ text: '/review' });
  assert.deepStrictEqual(rev.got.find(m => m.method === 'review/start').params, { threadId: 'th-0199', target: { type: 'uncommittedChanges' } });
  assert.ok(!rev.got.some(m => m.method === 'turn/start'));
  assert.strictEqual(rev.events.find(e => e.type === 'result').result, 'No issues found.');
  // Once: the CLI repeats the review as a message, and what the reviewer wrote before it is not shown.
  assert.deepStrictEqual(rev.events.filter(e => e.type === 'assistant').map(e => e.message.content[0].text), ['No issues found.']);
  assert.ok(!rev.events.some(e => e.type === 'delta' && e.kind === 'text'));
  assert.strictEqual(rev.code, 0);
  const custom = await runTurn({ text: '/review the error handling' });
  assert.deepStrictEqual(custom.got.find(m => m.method === 'review/start').params.target, { type: 'custom', instructions: 'the error handling' });
  // The provider's parser hands the list to the back end.
  const parse = require('../src/server/agent/bridge').createBridgeParser(() => () => ({ events: [] }));
  const parsed = r.events.map(e => parse(JSON.stringify(e)));
  assert.deepStrictEqual(parsed.find(p => p.commands).commands.map(c => c.name), ['compact', 'review', 'release-notes']);
});

test('result: the turn\'s cost, and Fast mode as the service tier', async () => {
  const r = await runTurn({ text: 'x', model: 'gpt-6.2-sol', fast: true });
  const res = r.events.find(e => e.type === 'result');
  // 200 new + 1000 cached in, 300 out, at twice the standard rates.
  assert.ok(Math.abs(res.cost - 2 * (200 * 2 + 1000 * 0.1 + 300 * 10) / 1e6) < 1e-12, String(res.cost));
  assert.strictEqual(r.got.find(m => m.method === 'turn/start').params.serviceTier, 'priority');
  assert.strictEqual(r.got.find(m => m.method === 'thread/start').params.serviceTier, 'priority');
  assert.strictEqual(r.events.find(e => e.type === 'init').fastMode, 'on');
  // A model without a price: no figure rather than a wrong one.
  const odd = await runTurn({ text: 'x', model: 'my-own-model' });
  assert.ok(!('cost' in odd.events.find(e => e.type === 'result')));
  assert.ok(!('serviceTier' in odd.got.find(m => m.method === 'turn/start').params));
});

test('compaction: the summary the rollout keeps shows under the divider, live', async () => {
  // The thread's rollout, with the record the CLI writes when it compacts (CompactedItem.message).
  const S = '0199c000-0000-7000-8000-000000000003';
  rollout(S, [rec('session_meta', { id: S, cwd: '/w' }), userMsg('Hi'), rec('compacted', { message: 'Goal: fix utils.\nDone so far: nothing.' }, new Date().toISOString())]);
  const r = await runTurn({ text: '/compact', sessionId: S }, { env: { CODEX_HOME: process.env.CODEX_HOME } });
  assert.strictEqual(r.code, 0, r.err);
  const types = r.events.map(e => e.type);
  assert.ok(types.indexOf('divider') >= 0 && types.indexOf('compact') > types.indexOf('divider') && types.indexOf('compact') < types.indexOf('result'), String(types));
  assert.deepStrictEqual(r.events.find(e => e.type === 'compact'), { type: 'compact', text: 'Goal: fix utils.\nDone so far: nothing.' });
  // An old summary (of an earlier compaction) is not shown again.
  const O = '0199c000-0000-7000-8000-000000000004';
  rollout(O, [rec('session_meta', { id: O, cwd: '/w' }), userMsg('Hi'), rec('compacted', { message: 'old' }, '2026-01-01T00:00:00.000Z')]);
  const old = await runTurn({ text: '/compact', sessionId: O }, { env: { CODEX_HOME: process.env.CODEX_HOME } });
  assert.ok(old.events.some(e => e.type === 'divider') && !old.events.some(e => e.type === 'compact'));
});

test('message ids and edit diffs: turns give messages their fork points, patches their line numbers', () => {
  const S = '0199c000-0000-7000-8000-000000000005';
  const T1 = '0199d000-0000-7000-8000-0000000000a1', T2 = '0199d000-0000-7000-8000-0000000000a2';
  const file = rollout(S, [
    rec('session_meta', { id: S, cwd: '/w' }),
    userMsg('<environment_context>\n<cwd>/w</cwd>\n</environment_context>'),
    userMsg('First'), // written before its turn's id
    rec('event_msg', { type: 'task_started', turn_id: T1 }),
    rec('turn_context', { cwd: '/w', model: 'gpt-6.2-sol', turn_id: T1 }),
    rec('response_item', { type: 'custom_tool_call', call_id: 'p1', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: a.js\n@@\n-a\n+b\n*** End Patch' }),
    rec('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'c1' }),
    // Legacy threads keep the patch as an event (PatchApplyEndEvent.changes: path -> FileChange).
    rec('event_msg', { type: 'patch_apply_end', call_id: 'p1', success: true, changes: { '/w/a.js': { type: 'update', unified_diff: '@@ -7,2 +7,2 @@\n keep\n-a\n+b\n', move_path: null }, '/w/new.txt': { type: 'add', content: 'one\ntwo\n' } } }),
    rec('response_item', { type: 'custom_tool_call_output', call_id: 'p1', output: 'Success' }),
    rec('response_item', { type: 'function_call_output', call_id: 'c1', output: 'a.js' }),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Patched.' }] }),
    userMsg('Also this'), // sent into the running turn
    rec('event_msg', { type: 'task_complete', turn_id: T1 }),
    rec('event_msg', { type: 'task_started', turn_id: T2 }),
    userMsg('Second'),
    rec('response_item', { type: 'custom_tool_call', call_id: 'p2', name: 'apply_patch', input: '*** Begin Patch\n*** Delete File: old.txt\n*** End Patch' }),
    rec('response_item', { type: 'custom_tool_call_output', call_id: 'p2', output: 'Success' }),
    // Paginated threads keep the turn's item instead (TurnItem::FileChange), here after the result.
    rec('event_msg', { type: 'item_completed', thread_id: S, turn_id: T2, item: { type: 'FileChange', id: 'p2', changes: { '/w/old.txt': { type: 'delete', content: 'gone\n' } }, status: 'completed' } }),
    rec('event_msg', { type: 'task_complete', turn_id: T2 }),
  ]);
  const m = provider.transcript(file).messages;
  const users = m.filter(x => x.type === 'user' && typeof x.message.content === 'string');
  assert.deepStrictEqual(users.map(u => [u.message.content, u.uuid, u.parentUuid]), [
    ['First', `u-${T1}`, null],
    ['Also this', `u2-${T1}`, null],
    ['Second', `u-${T2}`, `e-${T1}`], // resending it forks at the end of the turn before
  ]);
  assert.strictEqual(new Set(users.map(u => u.uuid)).size, 3); // the window tells user messages apart by id
  assert.ok(m.filter(x => x.type === 'assistant').every(x => x.uuid === `e-${T1}` || x.uuid === `e-${T2}`));
  assert.ok(m.every(x => !x.uuid || /^[\w-]{1,100}$/.test(x.uuid))); // what the fork route accepts
  const { turnOfUuid } = require('../src/server/providers/codex/sessions');
  assert.deepStrictEqual([`e-${T1}`, `u-${T2}`, `u2-${T1}`, 'nonsense', '', null].map(turnOfUuid), [T1, T2, T1, null, null, null]);
  // The patch of each file change, with its line numbers, on a result message of its own.
  const withDetail = m.filter(x => x.detail);
  assert.strictEqual(withDetail.length, 2);
  assert.deepStrictEqual(withDetail[0].message.content.map(b => b.tool_use_id), ['p1']);
  assert.deepStrictEqual(withDetail[0].detail.files, [
    { path: '/w/a.js', kind: 'update', hunks: [{ oldStart: 7, newStart: 7, lines: [' keep', '-a', '+b'] }] },
    { path: '/w/new.txt', kind: 'add', hunks: [{ oldStart: 1, newStart: 1, lines: ['+one', '+two'] }] },
  ]);
  assert.deepStrictEqual(withDetail[1].detail.files, [{ path: '/w/old.txt', kind: 'delete', hunks: [{ oldStart: 1, newStart: 1, lines: ['-gone'] }] }]);
  // The other result keeps its own message, without a patch.
  assert.ok(m.some(x => !x.detail && Array.isArray(x.message?.content) && x.message.content.some(b => b.tool_use_id === 'c1')));
  assert.ok(m.every(x => !('toolResults' in x) && !('solo' in x)));
});

test('a fork that continues another rollout shows the history it inherits', () => {
  const A = '0199c000-0000-7000-8000-000000000006', B = '0199c000-0000-7000-8000-000000000007';
  const base = [
    { ...rec('session_meta', { id: A, cwd: '/w', history_mode: 'paginated' }), ordinal: 0 },
    { ...userMsg('Start here'), ordinal: 1 },
    { ...rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Kept.' }] }), ordinal: 2 },
    { ...userMsg('Later, not in the fork'), ordinal: 3 },
  ];
  rollout(A, base);
  const file = rollout(B, [
    { ...rec('session_meta', { id: B, cwd: '/w', forked_from_id: A, history_mode: 'paginated', history_base: { thread_id: A, end_ordinal_exclusive: 3, end_byte_offset: 1 } }), ordinal: 3 },
    { ...userMsg('And on'), ordinal: 4 },
  ], '03');
  const m = provider.transcript(file).messages;
  assert.deepStrictEqual(m.map(x => (typeof x.message.content === 'string' ? x.message.content : x.message.content[0].text)), ['Start here', 'Kept.', 'And on']);
  // Listed, and named after the session it continues, though its own file starts with no message... it has one here.
  assert.strictEqual(provider.sessionMeta(file).title, 'And on');
  const C = '0199c000-0000-7000-8000-000000000008';
  const bare = rollout(C, [rec('session_meta', { id: C, cwd: '/w', forked_from_id: A, history_base: { thread_id: A, end_ordinal_exclusive: 3, end_byte_offset: 1 } })], '03');
  assert.strictEqual(provider.sessionMeta(bare).title, 'Start here');
  assert.ok(provider.listSessions(100).some(s => s.id === C));
});

test('folder trust: config.toml gets the CLI\'s own record, and the rest of the file stays as it is', () => {
  const { trustProject } = require('../src/server/providers/codex/toml');
  const mine = 'model = "gpt-6.2-sol"   # my pick\r\n\r\n[projects."/work/a"]\r\ntrust_level = "untrusted"\r\n\r\n[mcp_servers.x]\r\ncommand = "y"\r\n';
  const out = trustProject(mine, '/work/b');
  assert.ok(out.startsWith(mine.trimEnd())); // nothing of the user's file is touched
  assert.ok(out.endsWith('\r\n\r\n[projects."/work/b"]\r\ntrust_level = "trusted"\r\n')); // the form the CLI writes, in the file's line endings
  assert.strictEqual(trustProject(out, '/work/b'), null); // already there
  assert.strictEqual(trustProject(mine, '/work/a'), null); // the user said untrusted: it stays
  assert.strictEqual(trustProject("[projects.'C:\\work']\n", 'C:\\work'), "[projects.'C:\\work']\ntrust_level = \"trusted\"\n"); // a table without a level, literal key
  assert.strictEqual(trustProject('', 'C:\\a "b"'), '[projects."C:\\\\a \\"b\\""]\ntrust_level = "trusted"\n');
  // Forms that can't be edited a line at a time are left alone rather than broken.
  for (const odd of ['projects = { "/x" = { trust_level = "trusted" } }\n', '[projects]\n"/x" = { trust_level = "trusted" }\n', 'projects."/x".trust_level = "trusted"\n']) assert.strictEqual(trustProject(odd, '/y'), null, odd);

  // The provider: writes the user's config.toml, keeps its mode, and says whether it changed.
  const file = path.join(process.env.CODEX_HOME, 'config.toml');
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  fs.writeFileSync(file, 'model = "gpt-6.2-sol"\n');
  fs.chmodSync(file, 0o600);
  assert.strictEqual(provider.trustFolder('/work/proj'), true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'model = "gpt-6.2-sol"\n\n[projects."/work/proj"]\ntrust_level = "trusted"\n');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(provider.trustFolder('/work/proj'), false);
  assert.strictEqual(provider.trustFolder('relative'), false);
  assert.strictEqual(provider.trustFolder('/a\nb'), false);
  assert.ok(!fs.readdirSync(process.env.CODEX_HOME).some(n => n.endsWith('.tmp')));
  fs.unlinkSync(file);
});

test('model list: the CLI\'s own (model/list), with efforts and Fast per model; the seed until then', UNIX, async () => {
  const models = require('../src/server/providers/codex/models');
  // The seed: what a CLI too old for the app-server gets.
  const seed = models.listModels({ models: ['my-model'] }, null);
  assert.strictEqual(seed.source, 'seed');
  const sol = seed.models.find(m => m.id === 'gpt-6.2-sol');
  assert.deepStrictEqual([sol.contextWindow, sol.catalog.supportedEffortLevels.length, sol.catalog.supportsFastMode, sol.pricing.inputTokens, sol.pricing.fast.outputTokens], [500000, 6, true, 2, 20]);
  assert.strictEqual(seed.models.find(m => m.id === 'my-model').catalog, null);

  const { p, store, got } = fakeCli();
  const l = await p.listModels({});
  assert.strictEqual(l.source, 'cli');
  // Both pages, without the hidden model; a model the seed has never heard of is there.
  assert.deepStrictEqual(l.models.map(m => m.id), ['gpt-7-nova', 'gpt-6.2-sol']);
  assert.deepStrictEqual(got().filter(m => m.method === 'model/list').map(m => m.params), [{ limit: 100 }, { limit: 100, cursor: 'p2' }]);
  const live = l.models.find(m => m.id === 'gpt-6.2-sol');
  // The description is what keeps the picker from marking it "unlisted".
  assert.deepStrictEqual(live.catalog, { value: 'gpt-6.2-sol', description: 'Fast, go-to model.', supportsEffort: true, supportedEffortLevels: ['low', 'high'], supportsFastMode: true });
  assert.strictEqual(live.label, 'GPT-6.2-Sol');
  assert.strictEqual(live.contextWindow, 500000); // not in model/list: from the bundled catalog
  assert.strictEqual(l.models[0].catalog.supportsFastMode, false);
  assert.deepStrictEqual(l.defaultModel, { resolvedModel: 'gpt-6.2-sol' }); // the one the CLI marks as its default
  // Kept in Prompter's state, so the next call (and the next start) does not ask again.
  assert.strictEqual(store.state.codex.models.list.length, 2);
  assert.ok(store.saved >= 1);
  const before = got().length;
  assert.strictEqual((await p.listModels({})).source, 'cli');
  assert.strictEqual(got().length, before);
  await p.listModels({ recheck: true });
  assert.ok(got().length > before);
  // Fast mode reaches a turn only for a model that has the tier.
  const first = async o => JSON.parse((await p.buildTurn({ text: 'x', cwd: tmp, ...o }, {})).liveInput.first);
  assert.strictEqual((await first({ model: 'gpt-6.2-sol', fast: true })).fast, true);
  assert.strictEqual((await first({ model: 'gpt-7-nova', fast: true })).fast, false);
  assert.strictEqual((await first({ model: 'gpt-6.2-sol' })).fast, false);
  assert.strictEqual((await first({})).dataDir.length > 0, true); // where pasted images are, for the bridge
});

test('rename, auto-title and fork go through the CLI\'s own requests', UNIX, async () => {
  const S = '0199c000-0000-7000-8000-000000000009', T1 = '0199d000-0000-7000-8000-0000000000b1';
  const file = rollout(S, [rec('session_meta', { id: S, cwd: '/w' }), rec('event_msg', { type: 'task_started', turn_id: T1 }), rec('turn_context', { cwd: '/w', model: 'gpt-6.2-sol', turn_id: T1 }), userMsg('Fix the failing test in utils please')]);
  const { p, got } = fakeCli();
  assert.strictEqual(p.sessionMeta(file).title, 'Fix the failing test in utils please');

  // Auto-title: one small turn on a thread that is never saved, then the CLI's own rename.
  assert.strictEqual(await p.autoTitle(file, S), 'Fix Utils Test');
  const sent = got();
  const start = sent.find(m => m.method === 'thread/start').params;
  assert.strictEqual(start.ephemeral, true);
  assert.deepStrictEqual([start.approvalPolicy, start.sandbox, start.model], ['never', 'read-only', 'gpt-6.2-sol']);
  assert.strictEqual(start.baseInstructions, require('../src/server/providers/title').TITLE_PROMPT);
  const turn = sent.find(m => m.method === 'turn/start').params;
  assert.deepStrictEqual([turn.threadId, turn.input[0].text, turn.effort], ['th-eph', 'First message:\nFix the failing test in utils please', 'low']);
  assert.deepStrictEqual(sent.find(m => m.method === 'thread/name/set').params, { threadId: S, name: 'Fix Utils Test' });
  // The name is the CLI's own record (session_index.jsonl), which the session list reads.
  assert.deepStrictEqual([p.sessionMeta(file).title, p.sessionMeta(file).named], ['Fix Utils Test', true]);
  assert.strictEqual(p.listSessions(100).find(s => s.id === S).title, 'Fix Utils Test');
  assert.strictEqual(await p.autoTitle(file, S), null); // named: not asked again
  assert.strictEqual(got().filter(m => m.method === 'turn/start').length, 1);

  // Rename: thread/name/set; the newest name wins.
  await p.renameSession(file, S, 'Utils: inverted compare');
  assert.strictEqual(p.sessionMeta(file).title, 'Utils: inverted compare');
  assert.strictEqual(got().filter(m => m.method === 'thread/name/set').pop().params.name, 'Utils: inverted compare');

  // Fork: the whole session, or through the turn a message belongs to; the fork gets its title.
  assert.deepStrictEqual(await p.forkSession(file, { title: 'Utils (fork)' }), { sessionId: '0199f0f0-0000-7000-8000-00000000f0f0' });
  assert.deepStrictEqual(got().filter(m => m.method === 'thread/fork').pop().params, { threadId: S, excludeTurns: true });
  assert.deepStrictEqual(got().filter(m => m.method === 'thread/name/set').pop().params, { threadId: '0199f0f0-0000-7000-8000-00000000f0f0', name: 'Utils (fork)' });
  const uuid = p.transcript(file).messages.find(m => m.type === 'user').uuid;
  assert.strictEqual(uuid, `u-${T1}`);
  // At the session's first message: nothing before it to fork through, so the cut is "before its
  // turn" (experimental, opted in to for this request), and the message is appended to the fork.
  await p.forkSession(file, { atUuid: uuid });
  assert.deepStrictEqual(got().filter(m => m.method === 'thread/fork').pop().params, { threadId: S, excludeTurns: false, beforeTurnId: T1 });
  assert.strictEqual(got().filter(m => m.method === 'initialize').pop().params.capabilities.experimentalApi, true);
  assert.deepStrictEqual(got().filter(m => m.method === 'thread/inject_items').pop().params, { threadId: '0199f0f0-0000-7000-8000-00000000f0f0', items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the failing test in utils please' }] }] });
  // A CLI that does not know the cut hands back every turn: noticed, and nothing is appended to that.
  process.env.FAKE_OLD_FORK = '1';
  try { await p.forkSession(file, { atUuid: uuid }); } finally { delete process.env.FAKE_OLD_FORK; }
  assert.strictEqual(got().filter(m => m.method === 'thread/inject_items').length, 1);
  await p.forkSession(file, { atUuid: `e-${T1}` });
  assert.deepStrictEqual(got().filter(m => m.method === 'thread/fork').pop().params, { threadId: S, excludeTurns: true, lastTurnId: T1 });
  assert.strictEqual(got().filter(m => m.method === 'initialize').pop().params.capabilities.experimentalApi, false); // stable requests stay stable
  // At a later user message: through the turn before it (stable), then the message itself.
  const S2 = '0199c000-0000-7000-8000-00000000000a', T2 = '0199d000-0000-7000-8000-0000000000b2';
  const two = rollout(S2, [rec('session_meta', { id: S2, cwd: '/w' }), rec('event_msg', { type: 'task_started', turn_id: T1 }), userMsg('First'), rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'One.' }] }), rec('event_msg', { type: 'task_complete', turn_id: T1 }),
    rec('event_msg', { type: 'task_started', turn_id: T2 }), userMsg('Second, differently'), rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two.' }] }), rec('event_msg', { type: 'task_complete', turn_id: T2 })]);
  const injected = () => got().filter(m => m.method === 'thread/inject_items');
  const before = injected().length;
  await p.forkSession(two, { atUuid: `u-${T2}` });
  assert.deepStrictEqual(got().filter(m => m.method === 'thread/fork').pop().params, { threadId: S2, excludeTurns: true, lastTurnId: T1 });
  assert.deepStrictEqual([injected().length, injected().pop().params.items[0].content[0].text], [before + 1, 'Second, differently']);
  await p.forkSession(two, { atUuid: `u2-${T2}` }); // a message sent into a running turn: a turn is not cut inside
  assert.deepStrictEqual(got().filter(m => m.method === 'thread/fork').pop().params, { threadId: S2, excludeTurns: true, lastTurnId: T2 });
  assert.strictEqual(injected().length, before + 1);
  await assert.rejects(p.forkSession(file, { atUuid: 'not-an-id' }), /message not found/);
  await assert.rejects(p.forkSession(file, { atUuid: 'e-no-such-turn' }), /turn not found/); // the CLI's own refusal is passed on
  // A caller that does not wait for a rename is not brought down when it fails.
  const old = codex.create({ dataDir, store: { state: {}, save() {} }, config: () => ({ bin: path.join(tmp, 'no-such-codex') }) });
  const failing = old.renameSession(file, S, 'x');
  await assert.rejects(failing, /newer Codex CLI/);
});

test('catalog: the chat\'s slash commands are Codex\'s own, with the user\'s skills', UNIX, async () => {
  const { p, got } = fakeCli();
  const cat = await p.catalog();
  assert.deepStrictEqual(cat.commands.map(c => c.name), ['compact', 'review']); // at once
  await cat.skillsLoaded;
  assert.deepStrictEqual((await p.catalog()).commands.map(c => c.name), ['compact', 'review', 'release-notes']);
  assert.ok(cat.commands.every(c => typeof c.description === 'string' && typeof c.argumentHint === 'string'));
  assert.ok(!('skillsLoaded' in JSON.parse(JSON.stringify(cat))));
  assert.deepStrictEqual(got().find(m => m.method === 'skills/list').params, { cwds: [os.homedir()] });
});

// ---------------------------------------------------------------- provider parity (docs/PROVIDERS.md)

test('parity: every capability is there or has its reason; links, the MCP line and the flag list are the CLI\'s own', async () => {
  const { CAPABILITIES } = require('../src/server/providers');
  const lacking = Object.keys(CAPABILITIES).filter(k => !provider.capabilities[k]);
  assert.deepStrictEqual(lacking.sort(), ['apiKey', 'customInstructions', 'modelProbe']);
  for (const k of lacking) assert.ok(typeof provider.missing[k] === 'string' && provider.missing[k].length > 20, k);
  for (const k of Object.keys(provider.missing)) assert.ok(!provider.capabilities[k], k);
  // Each capability has the member behind it.
  for (const [cap, member] of [['settingsFile', 'readSettings'], ['settingsFile', 'setSettingKeys'], ['settingsFile', 'saveSettingsText'], ['contextUsage', 'sessionUsage'], ['planLimits', 'plan'], ['capturedPrompts', 'capturedPrompts'], ['instructions', 'sessionPrompt'], ['advancedFlags', 'flags']]) assert.ok(provider.capabilities[cap] && typeof provider[member] === 'function', member);
  assert.deepStrictEqual([provider.runOptions, provider.purePreview], [['env', 'extraFlags'], true]);
  assert.strictEqual(provider.mcpAddCommand('prompter', '/x/prompter --mcp'), 'codex mcp add prompter -- /x/prompter --mcp');
  assert.deepStrictEqual(provider.links.map(l => l.id), ['docs', 'usage', 'site']);
  for (const l of provider.links) assert.match(l.url, /^https:\/\//);
  const flags = await provider.flags();
  const f = n => flags.find(x => x.flag === n);
  assert.deepStrictEqual([f('--config').aliases, f('--config').variadic, f('--config').ui.type, f('--search').takesValue, f('--model').managed, f('--remote').blocked], [['-c'], true, 'list', 'none', true, true]);
  for (const x of flags) assert.ok(typeof x.flag === 'string' && Array.isArray(x.aliases) && ['none', 'required', 'optional'].includes(x.takesValue) && typeof x.managed === 'boolean' && typeof x.blocked === 'boolean' && !('how' in x), x.flag);
});

test('settings file: config.toml is read and saved as text, one key at a time, with a backup next to it', () => {
  const file = path.join(process.env.CODEX_HOME, 'config.toml'), backup = file + '.prompter-backup';
  const text = '# mine\nmodel = "gpt-6-luna" # small\nmodel_reasoning_effort = "low"\nnotify = ["say",\n  "done"]\n\n[profiles.x]\nmodel = "other"\n\n[mcp_servers.docs]\ncommand = "npx"\nenv = { TOKEN = "s3cret" }\n';
  fs.writeFileSync(file, text, { mode: 0o600 });
  const r = provider.readSettings();
  assert.deepStrictEqual([r.path, r.text, r.json], [file, text, { model: 'gpt-6-luna', model_reasoning_effort: 'low' }]); // top-level scalars only: [profiles.x] has its own model
  assert.deepStrictEqual(provider.settingsEditor.fields.map(x => x.key).slice(0, 2), ['model', 'model_reasoning_effort']);
  assert.strictEqual(provider.settingsEditor.format, 'text');
  // One key: its line changes, the comment after it and everything else stays.
  let next = provider.setSettingKeys({ model: 'gpt-6.2-sol' });
  assert.strictEqual(next, text.replace('"gpt-6-luna"', '"gpt-6.2-sol"'));
  assert.strictEqual(fs.readFileSync(backup, 'utf8'), text);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  // A new key goes with the other top-level keys, before the first table; clearing one removes its line.
  next = provider.setSettingKeys({ web_search: 'live', model_reasoning_effort: null });
  assert.ok(next.includes('notify = ["say",\n  "done"]\nweb_search = "live"\n\n[profiles.x]') && !/^model_reasoning_effort/m.test(next), next);
  assert.strictEqual(provider.readSettings().json.web_search, 'live');
  assert.ok(next.includes('[profiles.x]\nmodel = "other"')); // a table's key of the same name is not the top-level one
  assert.throws(() => provider.setSettingKeys({ notify: 'x' }), /not a simple value/);
  assert.throws(() => provider.setSettingKeys({ 'a.b': 'x' }), /bad key/);
  assert.throws(() => provider.setSettingKeys({ model: { a: 1 } }), /bad value/);
  assert.throws(() => provider.setSettingKeys({ model: 'a\nb' }), /bad value/);
  // The whole file, as text: checked for the shape of TOML lines before it replaces the user's.
  const mine = 'model = "gpt-5.5"\ninstructions = """\nseveral\nlines = fine\n"""\n[tui]\ntheme = \'dark\'\n';
  assert.strictEqual(provider.saveSettingsText(mine), mine);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), mine);
  assert.strictEqual(fs.readFileSync(backup, 'utf8'), next);
  for (const bad of ['model "gpt"', 'model = "open', 'x = [1, 2', '[tui\n', 'a = """\nnever closed']) assert.throws(() => provider.saveSettingsText(bad), /Not valid TOML/, bad);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), mine); // a refused save changes nothing
  fs.writeFileSync(file, 'model "broken"\n');
  assert.throws(() => provider.setSettingKeys({ model: 'x' }), /fix it in the editor first/);
  assert.strictEqual(provider.readSettings().json, null);
  fs.unlinkSync(file);
  assert.strictEqual(provider.setSettingKeys({ model: 'gpt-5.5' }), 'model = "gpt-5.5"\n'); // no file yet
  fs.unlinkSync(file); fs.unlinkSync(backup);
});

test('captured prompts, the session\'s prompt and the context by category come from the rollout', async () => {
  const A = '0199e000-0000-7000-8000-0000000000a1', B = '0199e000-0000-7000-8000-0000000000a2';
  const dev = rec('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'D'.repeat(320) }] });
  const agents = userMsg('# AGENTS.md instructions for /w\n' + 'A'.repeat(289));
  const file = rollout(A, [rec('session_meta', { id: A, cwd: '/w', originator: 'prompter', cli_version: '0.174.0', base_instructions: { text: 'You are Codex. ' + 'B'.repeat(625) } }), dev, agents,
    rec('turn_context', { cwd: '/w', model: 'gpt-6.2-sol', turn_id: 't1' }), userMsg('U'.repeat(640)),
    rec('response_item', { type: 'function_call', name: 'shell', call_id: 'c1', arguments: 'x'.repeat(315) }), rec('response_item', { type: 'function_call_output', call_id: 'c1', output: 'o'.repeat(960) }),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'R'.repeat(320) }] }), tokens(2000, 0, 100)]);
  rollout(B, [rec('session_meta', { id: B, cwd: '/w', originator: 'Codex Desktop', cli_version: '0.173.0', base_instructions: { text: 'Desktop base prompt.' } }), userMsg('hello from the app')], '03');
  require('../src/server/providers/codex/prompts').forget();
  // The session's own prompt: the base instructions, then what Codex put before the first message.
  const sp = provider.sessionPrompt(file);
  assert.deepStrictEqual([sp.version, sp.entrypoint, sp.blocks.length, sp.blocks[0].slice(0, 14), sp.blocks[1][0], sp.blocks[2].slice(0, 11)], ['0.174.0', 'prompter', 3, 'You are Codex.', 'D', '# AGENTS.md']);
  assert.strictEqual(provider.sessionMeta(file).entrypoint, 'prompter');
  // One captured prompt per app that started a session, the newest; the desktop app's can be chosen.
  const caps = provider.capturedPrompts();
  const desk = caps.find(c => c.entrypoint === 'Codex Desktop');
  assert.deepStrictEqual([desk.label, desk.blocks, desk.sessionId, desk.chars], ['Codex desktop app', ['Desktop base prompt.'], B, 20]);
  assert.ok(caps.some(c => c.entrypoint === 'prompter'));
  assert.deepStrictEqual([provider.promptSources['Codex Desktop'].pick, provider.promptSources.codex_cli_rs.own], [true, true]);
  // Chosen for a turn it is the thread's base instructions (exec and the terminal: a private file), the rest stays developer text.
  const t = await provider.buildTurn({ text: 'x', instructions: { mode: 'captured', source: 'Codex Desktop' }, appendSystemPrompt: 'Short answers.' });
  const arg = t.command.args.find(x => x.startsWith('model_instructions_file='));
  const baseFile = JSON.parse(arg.slice(arg.indexOf('=') + 1));
  assert.strictEqual(fs.readFileSync(baseFile, 'utf8'), 'Desktop base prompt.');
  assert.ok(t.command.args.includes('developer_instructions="Short answers."'));
  t.cleanup();
  assert.ok(!fs.existsSync(baseFile));
  await assert.rejects(provider.buildTurn({ text: 'x', instructions: { mode: 'captured', source: 'nobody' } }), /no captured instructions/);
  // The context: the CLI's count for the last call (2000 in + 100 out), split by an estimate from the file.
  const u = (await provider.sessionUsage(file, A)).data;
  assert.strictEqual(u.usage, null);
  const c = u.context, by = Object.fromEntries(c.categories.map(x => [x.id, x.tokens]));
  assert.deepStrictEqual([c.totalTokens, c.maxTokens, c.percentage, c.note], [2100, 272000, 1, 'total from the last reply, split estimated']);
  // 640 characters of base prompt, 320 + 320 of instructions, 640 + 320 of messages, 320 of calls, 960 of results, at 3.2 a token.
  assert.deepStrictEqual([by.system_prompt, by.memory_files, by.messages, by.skills, by.mcp_tools], [200, 200, 300, 100, 300]);
  assert.strictEqual(by.system_tools, 2100 - 1100); // what the file does not hold: tool definitions
  assert.strictEqual(by.free, 272000 - 2100);
  assert.strictEqual(c.categories.reduce((n, x) => n + (x.kind === 'free' ? 0 : x.tokens), 0), 2100);
});

test('plan: billing and plan type from account/read, windows with what 1% is worth from the rollouts', UNIX, async () => {
  const { p, got } = fakeCli();
  // A call inside the weekly window (it started 2026-12-08T02:00Z in the stand-in's answer), one before it.
  const W = '0199e000-0000-7000-8000-0000000000c1';
  const f = rollout(W, [rec('session_meta', { id: W, cwd: '/w' }), rec('turn_context', { cwd: '/w', model: 'gpt-6.2-sol', turn_id: 't1' }), userMsg('x'),
    tokens(1e5, 0, 0, '2026-12-01T00:00:00.000Z'), tokens(1e5 + 2e6, 0, 1e5, '2026-12-09T00:00:00.000Z')], '09');
  fs.utimesSync(f, new Date('2026-12-12T00:00:01Z'), new Date('2026-12-12T00:00:01Z'));
  const pl = await p.plan(true);
  assert.deepStrictEqual([pl.billing, pl.subscriptionType], ['subscription', 'plus']);
  assert.ok(!JSON.stringify(pl).includes('someone@example.com')); // the account's email goes nowhere
  const weekly = pl.limits.find(w => w.group === 'weekly'), five = pl.limits.find(w => w.group === 'session');
  assert.deepStrictEqual([weekly.percent, five.percent], [41, 12]);
  // 2M tokens in (a request above 272k: twice $2) and 100k out (1.5 x $10) since the window started: $9.50 for 41%.
  assert.ok(Math.abs(weekly.spentUsd - 9.5) < 1e-9 && Math.abs(weekly.usdPerPercent - 9.5 / 41) < 1e-9, JSON.stringify(weekly));
  assert.ok(pl.limits.some(w => w.label === 'Credits' && w.amount === 7.5));
  assert.deepStrictEqual(got().filter(m => m.method.startsWith('account/')).map(m => m.method), ['account/read', 'account/rateLimits/read']);
  assert.ok(!got().some(m => m.method === 'turn/start')); // no model call
  assert.strictEqual(await p.plan(false), pl); // cached
  // An API key is billed per token: no plan.
  const { billingOf } = require('../src/server/providers/codex/plan');
  assert.deepStrictEqual([billingOf({ type: 'apiKey' }), billingOf(null)], [{ billing: 'api', subscriptionType: null }, { billing: 'unknown', subscriptionType: null }]);
  fs.unlinkSync(f);
});

test('Prompter\'s settings in a turn: thinking text, sub-agents\' text, base instructions', async () => {
  const on = await runTurn({ text: 'go', summary: 'auto' });
  assert.strictEqual(on.got.find(m => m.method === 'turn/start').params.summary, 'auto');
  assert.strictEqual(on.got.find(m => m.method === 'initialize').params.capabilities.experimentalApi, true);
  assert.ok(on.events.some(e => e.type === 'assistant' && e.message.content[0].type === 'thinking'));
  // Thinking text off: no summaries asked for, none shown (one that still comes counts as output only).
  const off = await runTurn({ text: 'go', summary: 'none', baseInstructions: 'Desktop base prompt.', developerInstructions: 'Short answers.' });
  assert.strictEqual(off.got.find(m => m.method === 'turn/start').params.summary, 'none');
  assert.ok(!off.events.some(e => (e.type === 'assistant' && e.message.content[0].type === 'thinking') || (e.type === 'delta' && e.kind === 'thinking')));
  assert.ok(off.events.some(e => e.type === 'delta' && e.kind === 'tick'));
  const start = off.got.find(m => m.method === 'thread/start').params;
  assert.deepStrictEqual([start.baseInstructions, start.developerInstructions], ['Desktop base prompt.', 'Short answers.']);
  // Subagents off: a sub-agent's steps stay, what it writes does not.
  const sub = await runTurn({ text: 'go', subagentText: false }, { env: { FAKE_MODE: 'subagent' } });
  assert.deepStrictEqual(sub.events.filter(e => e.type === 'sub').map(e => e.message.content[0].type), ['tool_use', 'tool_result']);
  // What the provider puts in the turn's spec from the request.
  const { bridgeArgs } = require('../src/server/providers/codex/args');
  const t = o => bridgeArgs({ text: 'x', ...o }, {}, {}).turn;
  assert.deepStrictEqual([t({}).summary, t({}).subagentText, t({}).suggest, t({ sessionId: ID }).suggest], ['auto', true, false, true]);
  assert.deepStrictEqual([t({ thinkingSummaries: false }).summary, t({ subagentText: false }).subagentText, t({ sessionId: ID, promptSuggestions: false }).suggest], ['none', false, false]);
  const b = bridgeArgs({ text: 'x', extraFlags: [{ flag: '--search', value: '' }, { flag: '--strict-config', value: '' }, { flag: '--disable', value: 'shell_tool' }, { flag: '--add-dir', value: '/more' }] }, { addDirs: ['/att'] }, {});
  assert.deepStrictEqual(b.args, ['--disable', 'shell_tool', '-c', 'web_search="live"', 'app-server', '--strict-config']); // the app-server takes root flags; --search is its config key there
  assert.deepStrictEqual(b.turn.addDirs, ['/att', '/more']);
});

test('Codex progress updates ask for commentary separately from instructions, user text and summaries', async () => {
  const opts = { text: 'check the tests', appendSystemPrompt: 'Keep the answer short.', thinkingSummaries: false };
  const build = (mode, extra = {}, overrides = {}) => bridgeArgs({ ...opts, ...overrides }, extra, { progressUpdates: mode }).turn;
  for (const mode of [undefined, 'default', 'unexpected', 'constructor']) assert.strictEqual(build(mode).progressNote, null);
  assert.strictEqual(build('detailed', { noShell: true }).progressNote, null);
  for (const [mode, sessionId, match] of [['default', null, null], ['descriptive', null, /significant milestones/], ['detailed', ID, /frequent.*progress updates/]]) {
    const spec = build(mode, {}, { sessionId });
    const r = await runTurn({ ...spec, text: opts.text, suggest: false });
    assert.strictEqual(r.code, 0, r.err);
    const thread = r.got.find(m => m.method === (sessionId ? 'thread/resume' : 'thread/start')).params;
    assert.strictEqual(thread.developerInstructions, opts.appendSystemPrompt);
    const turn = r.got.find(m => m.method === 'turn/start').params;
    assert.strictEqual(turn.summary, 'none');
    assert.deepStrictEqual(turn.input, [{ type: 'text', text: opts.text, text_elements: [] }]);
    if (!match) assert.ok(!('additionalContext' in turn));
    else {
      assert.match(spec.progressNote, match);
      assert.deepStrictEqual(turn.additionalContext, { prompter_progress: { kind: 'application', value: spec.progressNote } });
    }
  }
});

test('suggested next message: a prediction fork of the thread, after a reply read from a warm cache', async () => {
  const r = await runTurn({ text: 'go', sessionId: ID, suggest: true }, { endAt: 5000, react: ev => (ev.type === 'suggestion' ? END : null) });
  assert.strictEqual(r.code, 0, r.err);
  const ev = r.events;
  assert.deepStrictEqual(ev.find(e => e.type === 'suggestion'), { type: 'suggestion', text: 'run the tests' }); // quotes dropped
  assert.ok(ev.findIndex(e => e.type === 'result') < ev.findIndex(e => e.type === 'suggestion'));
  const fork = r.got.find(m => m.method === 'thread/fork').params;
  assert.deepStrictEqual(fork, { threadId: ID, ephemeral: true, experimentalPredictionMode: true, excludeTurns: true });
  const ask = r.got.filter(m => m.method === 'turn/start').pop().params;
  assert.deepStrictEqual([ask.threadId, ask.approvalPolicy, ask.sandboxPolicy.type, ask.effort, ask.summary], ['th-pred', 'never', 'readOnly', 'low', 'none']);
  assert.match(ask.input[0].text, /most likely to send next/);
  // Nothing of the fork shows as a reply or a sub-agent, and there is one result.
  assert.deepStrictEqual([ev.filter(e => e.type === 'result').length, ev.filter(e => e.type === 'sub' || e.type === 'task').length], [1, 0]);
  assert.deepStrictEqual(ev.filter(e => e.type === 'assistant').flatMap(e => e.message.content).filter(b => b.type === 'text').map(b => b.text), ['Done: go']);
  // Off, or a first reply: not asked. An answer that is no one-line message: dropped. Input ended meanwhile: given up.
  for (const spec of [{ text: 'go', sessionId: ID }, { text: 'go', sessionId: ID, suggest: false }]) assert.ok(!(await runTurn(spec, { endAt: 400 })).got.some(m => m.method === 'thread/fork'));
  const long = await runTurn({ text: 'go', sessionId: ID, suggest: true }, { endAt: 1500, env: { FAKE_SUGGEST: 'First do this.\nThen that.' } });
  assert.ok(!long.events.some(e => e.type === 'suggestion'));
  const gone = await runTurn({ text: 'go', sessionId: ID, suggest: true }, { endAt: 2500, env: { FAKE_SUGGEST_MS: '9000' } });
  assert.ok(gone.code === 0 && !gone.events.some(e => e.type === 'suggestion') && gone.got.some(m => m.method === 'turn/interrupt' && m.params.threadId === 'th-pred'), gone.err);
});

test('suggested next message: the provider asks for the turn\'s input to stay open for it', UNIX, async () => {
  const { p } = fakeCli();
  assert.strictEqual((await p.buildTurn({ text: 'x', sessionId: ID })).liveInput.suggest, true);
  assert.ok(!(await p.buildTurn({ text: 'x' })).liveInput.suggest && !(await p.buildTurn({ text: 'x', sessionId: ID, promptSuggestions: false })).liveInput.suggest);
  // Variables from the Advanced options are in the CLI's environment for a bridge turn too.
  assert.strictEqual((await p.buildTurn({ text: 'x', env: { HTTPS_PROXY: 'http://p:1' } })).env.HTTPS_PROXY, 'http://p:1');
});

test('messaging a running sub-agent: straight to its thread, or through the session\'s agent when the CLI refuses', async () => {
  // The message as the window wraps it (src/web/app.js messageTask): the bridge must keep reading that form.
  const web = fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'app.js'), 'utf8');
  assert.ok(web.includes('(agent id ${id}):\\n\\n${text.trim()}\\n\\nPass this on to that agent now with '), 'the wrapping changed: update AGENT_MSG in codex/bridge.js');
  const wrapped = 'Message from me for the agent "checker" (agent id th-kid1):\n\nAlso check the lint.\n\nPass this on to that agent now with SendMessage (to: "th-kid1"), word for word. If it has already finished, that continues it. Then carry on with what you were doing.';
  const line = JSON.stringify({ type: 'user', text: wrapped }) + '\n';
  // While the sub-agent runs (after the reply, in the stand-in's "activity" mode): into its turn.
  const once = () => { let n = 0; return ev => (ev.type !== 'result' ? null : ++n === 1 ? line : END); }; // sent in when the reply has ended; the input closes after what follows
  const r = await runTurn({ text: 'go' }, { env: { FAKE_MODE: 'activity', FAKE_KID_MS: '900' }, react: once(), endAt: 4000 });
  assert.strictEqual(r.code, 0, r.err);
  const steer = r.got.find(m => m.method === 'turn/steer' && m.params.threadId === 'th-kid1');
  assert.ok(steer, JSON.stringify(r.got.map(m => m.method)));
  assert.deepStrictEqual([steer.params.expectedTurnId, steer.params.input[0].text], ['kt1', 'Also check the lint.']);
  assert.ok(r.events.some(e => e.type === 'user' && e.pushed && e.message.content[0].text === wrapped)); // taken up, as the window sent it
  assert.ok(r.events.some(e => e.type === 'sub' && e.message.role === 'user' && e.message.content[0].text === 'Also check the lint.'));
  assert.ok(!r.got.some(m => m.method === 'turn/steer' && m.params.threadId !== 'th-kid1') && r.got.filter(m => m.method === 'turn/start').length === 1); // the session's agent was not bothered
  // The reply had ended: the delivery is closed with a result of its own, so the turn's input can close when the sub-agent is done.
  const at = f => r.events.findIndex(f);
  assert.ok(r.events.filter(e => e.type === 'result').length === 2 && at(e => e.type === 'user' && e.pushed) < r.events.map(e => e.type).lastIndexOf('result'));
  // The v2 runtime refuses direct input: the session's agent gets it, told which of its tools pass it on.
  const v2 = await runTurn({ text: 'go' }, { env: { FAKE_MODE: 'activity', FAKE_KID_INPUT: 'refuse', FAKE_KID_MS: '900' }, react: once(), endAt: 4000 });
  const next = v2.got.filter(m => m.method === 'turn/start').pop().params;
  assert.strictEqual(next.threadId, 'th-0199');
  assert.match(next.input[0].text, /^Message from me for the agent "checker" \(thread id th-kid1, path \/root\/checker, name checker\):\n\nAlso check the lint\.\n\nPass this on to that agent now with your tool for messaging an agent \(send_message, followup_task or send_input\)/);
  assert.ok(v2.events.some(e => e.type === 'user' && e.pushed && e.message.content[0].text === wrapped));
});

test('compact at: the size set in Prompter is the CLI\'s auto-compact limit, unless the run sets its own', async () => {
  const { turnArgs, bridgeArgs } = require('../src/server/providers/codex/args');
  const limit = args => args.filter(a => /^model_auto_compact_token_limit=/.test(a));
  assert.deepStrictEqual(limit(turnArgs({ text: 'x' }, { compactAtTokens: 200000 }, {}).args), ['model_auto_compact_token_limit=200000']);
  assert.deepStrictEqual(limit(bridgeArgs({ text: 'x' }, { compactAtTokens: 200000 }, {}).args), ['model_auto_compact_token_limit=200000']);
  assert.deepStrictEqual(limit(turnArgs({ text: 'x' }, {}, {}).args), []); // the model's limit: the CLI's own 90% of the window
  assert.deepStrictEqual(limit(turnArgs({ text: 'x', extraFlags: [{ flag: '--config', value: 'model_auto_compact_token_limit=150000' }] }, { compactAtTokens: 200000 }, {}).args), ['model_auto_compact_token_limit=150000']);
});

test('a model\'s prices for the UI carry the long-request prices, which the large-chat warning uses', () => {
  const { pricing } = require('../src/server/providers/codex/prices');
  const p = pricing('gpt-6.2-sol', false);
  assert.deepStrictEqual(p.longPrompt, { abovePromptTokens: 272000, inputTokens: p.inputTokens * 2, promptCacheReadTokens: p.promptCacheReadTokens * 2, outputTokens: p.outputTokens * 1.5 });
});

test('code-mode exec in saved chats uses command rows and pairs interleaved output by call id', () => {
  const id = '0199a213-81c0-7800-8aa1-bbab2a035a99';
  const call = (call_id, input) => rec('response_item', { type: 'custom_tool_call', name: 'exec', namespace: 'functions', call_id, input });
  const output = (call_id, text) => rec('response_item', { type: 'custom_tool_call_output', call_id, output: [{ type: 'input_text', text }] });
  const file = rollout(id, [rec('session_meta', { id, cwd: '/w' }), userMsg('Check this'),
    call('a', 'await eval(load(""))(`cd src; rg "a\\\\b" index.js`)\n'),
    call('b', 'text((await tools.exec_command({cmd:"git status"})).output)'),
    output('b', 'Script failed\nWall time 0.1 seconds\nOutput:\nfailed'),
    output('a', 'Script completed\nWall time 0.0 seconds\nOutput:\n\nline 1\nline 2')]);
  const blocks = provider.transcript(file).messages.flatMap(m => m.message.content);
  assert.deepStrictEqual(blocks.filter(b => b.type === 'tool_use').map(b => [b.id, b.name, b.input.command]),
    [['a', 'Bash', 'cd src; rg "a\\b" index.js'], ['b', 'Bash', 'git status']]);
  assert.deepStrictEqual(blocks.filter(b => b.type === 'tool_result').map(b => [b.tool_use_id, b.content, b.is_error]),
    [['b', 'failed', true], ['a', '\nline 1\nline 2', false]]);
});

test('code-mode literal tools use native steps and unfamiliar scripts stay intact', () => {
  const { toolUseFromCall } = require('../src/server/providers/codex/tools');
  const use = input => toolUseFromCall({ type: 'custom_tool_call', name: 'exec', input });
  const patch = '*** Begin Patch\n*** Add File: test.js\n+hi\n*** End Patch';
  assert.deepStrictEqual(use('text(await tools.apply_patch(' + JSON.stringify(patch) + '))').input, { patch });
  assert.strictEqual(use('image(await tools.view_image({path:"a.png"}))').name, 'Read');
  assert.strictEqual(use('text(await tools.web__run({search_query:[{q:"docs"}]}))').input.query, 'docs');
  assert.strictEqual(use('const r = await tools.exec_command({cmd:"pwd"}); text(r.output)').input.command, 'pwd');
  for (const script of ['await eval(load("translate"))("hello")', 'await tools.exec_command({cmd:`echo ${x}`})', 'bad(', 'throw Error("never execute")']) {
    assert.strictEqual(use(script).name, 'JavaScript');
    assert.strictEqual(use(script).input.script, script);
  }
  assert.strictEqual(toolUseFromCall({ type: 'custom_tool_call', name: 'exec', namespace: 'mcp__srv', input: 'x' }).name, 'mcp__srv__exec');
});

test('code-mode live bridge shows the command once and ignores unrelated raw events', async () => {
  const r = await runTurn({ text: 'go' }, { env: { FAKE_MODE: 'exec' } });
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.got.find(m => m.method === 'thread/start').params.experimentalRawEvents, true);
  const blocks = r.events.flatMap(e => e.message?.content || []).filter(b => /^raw/.test(b.id || b.tool_use_id));
  assert.deepStrictEqual(blocks, [
    { type: 'tool_use', id: 'raw1', name: 'Bash', input: { command: 'ls' } },
    { type: 'tool_result', tool_use_id: 'raw1', content: 'a.txt', is_error: false },
  ]);
});

test('Codex rejoins an idle daemon writer once and never sends into a busy thread', async () => {
  const proxyCommand = { file: process.execPath, args: [path.join(FIX, 'fake-codex-proxy.js')] };
  for (const BUSY_AT of ['', 'thread/read', 'thread/resume']) {
    const r = await runTurn({ text: 'follow up', sessionId: ID, proxyCommand }, { env: { FAKE_MODE: 'writer', BUSY_AT } });
    const starts = r.got.filter(m => m.method === 'turn/start');
    assert.strictEqual(starts.length, BUSY_AT ? 0 : 1, JSON.stringify(r.events) + r.err);
    const result = r.events.find(e => e.type === 'result');
    if (BUSY_AT) assert.match(result.result, /busy in another client/);
    else {
      assert.strictEqual(starts[0].params.threadId, ID);
      assert.strictEqual(result.result, 'resumed');
      assert.ok(!JSON.stringify(r.events).includes('unrelated'));
    }
  }
});

test('Codex labels terminal polls, input, and shell helper calls', () => {
  const { execStep } = require('../src/server/providers/codex/exec');
  const poll = 'text(await tools.write_stdin({session_id:42,chars:"",yield_time_ms:1000}))';
  assert.deepStrictEqual(execStep(poll), { name: 'TerminalInput', input: { session: 42, chars: '' } });
  assert.strictEqual(execStep(poll.replace('""', '"ok"')).input.chars, 'ok');
  assert.match(execStep(poll + '\nawait eval(load("host"))("ls")').input.description, /ls .*waiting for terminal 42/);
  assert.strictEqual(execStep('store("test","npm test"); await eval(load("host"))(load("test"))').input.command, 'npm test');
});

// ---- behaviour recorded from a real CLI (0.177): the stand-in plays the same traffic
const sessions = require('../src/server/providers/codex/sessions');
const { bridgeArgs } = require('../src/server/providers/codex/args');

const APPROVE = answer => ({ mcpServers: { fake: { command: process.execPath, args: [path.join(__dirname, 'fixtures', 'fake-approve-mcp.js')], env: { FAKE_ANSWER: answer } } }, approveTool: 'mcp__fake__approve' });
const blocksOf = (evs, type) => evs.filter(e => e.type === (type === 'tool_result' ? 'user' : 'assistant')).flatMap(e => e.message.content).filter(b => b.type === type);

test('code mode, live: a script whose command reports as its own item shows that command once, not the script', async () => {
  const r = await runTurn({ text: 'hi' }, { env: { FAKE_MODE: 'script' } });
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(blocksOf(r.events, 'tool_use').filter(b => b.name === 'Bash').map(b => b.id), ['c1']);
  assert.ok(!blocksOf(r.events, 'tool_result').some(b => b.tool_use_id === 'scr1'));
});

test('questions asked while the work goes on are a question card; the answer goes into the running turn', async () => {
  const spec = APPROVE('allow');
  spec.mcpServers.fake.env.FAKE_ANSWERS = JSON.stringify({ 'Which colour?': 'Blue' });
  const r = await runTurn({ text: 'hi', ...spec }, { env: { FAKE_MODE: 'asyncq', FAKE_LONG: '600' } });
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(blocksOf(r.events, 'tool_use').find(b => b.id === 'aq1'), { type: 'tool_use', id: 'aq1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which colour?', header: '', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false }] } });
  assert.strictEqual(blocksOf(r.events, 'tool_result').find(b => b.tool_use_id === 'aq1').content, 'Blue');
  assert.ok(!r.events.some(e => e.type === 'assistant' && e.message.content[0].type === 'text' && /Which colour/.test(e.message.content[0].text))); // not as a message too
  assert.deepStrictEqual(r.got.find(m => m.method === 'turn/steer').params.input[0].text, 'Blue');
  assert.deepStrictEqual(r.events.filter(e => e.type === 'bgtasks').map(e => e.count), [1, 0]); // the turn's input stays open for the answer
});

test('Plan mode is the CLI\'s own: the plan is put to the user, and approved it is implemented in Workspace', async () => {
  const r = await runTurn({ text: 'add a file', model: 'gpt-6.2-sol', permissionMode: 'plan', ...APPROVE('allow') });
  assert.strictEqual(r.code, 0, r.err);
  const turns = r.got.filter(m => m.method === 'turn/start').map(m => m.params);
  assert.deepStrictEqual(turns[0].collaborationMode, { mode: 'plan', settings: { model: 'gpt-6.2-sol', reasoning_effort: null, developer_instructions: null } });
  assert.strictEqual(turns[0].sandboxPolicy.type, 'readOnly');
  assert.deepStrictEqual(blocksOf(r.events, 'tool_use').find(b => b.name === 'ExitPlanMode'), { type: 'tool_use', id: 'pl1', name: 'ExitPlanMode', input: { plan: '1. Look\n2. Fix' } });
  assert.deepStrictEqual(r.logged.find(x => x.asked).asked, { tool_name: 'ExitPlanMode', input: { plan: '1. Look\n2. Fix' }, scope: 'session', always: false, tool_use_id: 'pl1' });
  assert.strictEqual(blocksOf(r.events, 'tool_result').find(b => b.tool_use_id === 'pl1').content, 'Plan approved');
  // The thread is told to implement it, out of plan mode and out of the read-only sandbox.
  assert.strictEqual(turns[1].input[0].text, 'Implement the plan.');
  assert.strictEqual(turns[1].collaborationMode.mode, 'default');
  assert.strictEqual(turns[1].sandboxPolicy.type, 'workspaceWrite');
  assert.strictEqual(r.events.filter(e => e.type === 'result').length, 1); // one reply
  // Turned down with a reason: the reason goes back and the thread stays in plan mode.
  const no = APPROVE('deny'); no.mcpServers.fake.env.FAKE_DENY = 'The user denied this action and said: smaller steps';
  const d = await runTurn({ text: 'add a file', model: 'gpt-6.2-sol', permissionMode: 'plan', ...no }, { endAt: 1500 });
  const again = d.got.filter(m => m.method === 'turn/start').map(m => m.params);
  assert.deepStrictEqual([again[1].input[0].text, again[1].collaborationMode.mode], ['smaller steps', 'plan']);
  // An agent another agent started is only read-only: no plan mode.
  const sub = await runTurn({ text: 'look', model: 'gpt-6.2-sol', permissionMode: 'plan', planMode: false });
  assert.strictEqual(sub.got.find(m => m.method === 'turn/start').params.collaborationMode, undefined);
  assert.strictEqual(bridgeArgs({ text: 'x' }, { noShell: true }, {}).turn.planMode, false);
  assert.strictEqual(bridgeArgs({ text: 'x' }, {}, {}).turn.planMode, true);
});

test('"Always allow" for a command is the rule the CLI offers to keep, sent back as offered', async () => {
  const r = await runTurn({ text: 'x', permissionMode: 'default', ...APPROVE('always') }, { env: { FAKE_MODE: 'approve', FAKE_AMEND: '1' } });
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.logged.find(x => x.asked).asked, { tool_name: 'Bash', input: { command: 'ls -la', description: 'needs a look' }, scope: 'provider', rule: 'ls -la', tool_use_id: 'c1' });
  assert.deepStrictEqual(r.logged.find(x => x.approval).approval, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['ls', '-la'] } } });
  const once = await runTurn({ text: 'x', permissionMode: 'default', ...APPROVE('allow') }, { env: { FAKE_MODE: 'approve', FAKE_AMEND: '1' } });
  assert.deepStrictEqual(once.logged.find(x => x.approval).approval, { decision: 'accept' });
});

test('saved sessions show what the live turn showed (records as CLI 0.177 writes them)', () => {
  const rec = (type, payload) => ({ timestamp: '2026-12-13T03:00:00.000Z', type, payload });
  const item = it => rec('event_msg', { type: 'item_completed', item: it });
  const call = (id, name, args) => rec('response_item', { type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
  const outp = (id, output) => rec('response_item', { type: 'function_call_output', call_id: id, output });
  const msgs = sessions.loadTranscript(null, [
    rec('event_msg', { type: 'task_started', turn_id: 't1' }),
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'do it' }] }),
    // A script around one command and one patch: the items are the steps.
    rec('response_item', { type: 'custom_tool_call', call_id: 'scr1', name: 'exec', input: 'text(await tools.exec_command({cmd:"ls"}))' }),
    item({ type: 'CommandExecution', id: 'exec-1', command: ['/bin/bash', '-lc', 'ls'], status: 'completed', aggregated_output: 'a.txt\n', exit_code: 2 }),
    item({ type: 'FileChange', id: 'exec-2', status: 'completed', changes: { '/p/a.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new\n', move_path: null } } }),
    item({ type: 'McpToolCall', id: 'exec-3', server: 'prompter', tool: 'git_repos', arguments: {}, status: 'completed', result: { content: [{ type: 'text', text: '[]' }] } }),
    item({ type: 'Extension', kind: 'web.search', id: 'exec-4', query: '', action: { type: 'other' }, results: [{ title: 'Node.js', url: 'https://nodejs.org/en/' }] }),
    rec('response_item', { type: 'custom_tool_call_output', call_id: 'scr1', output: [{ type: 'input_text', text: 'Script completed\nWall time 0.0 seconds\nOutput:\n' }, { type: 'input_text', text: '{}' }] }),
    // A script nothing reported for keeps its own row; a lone command's answer is unwrapped.
    rec('response_item', { type: 'custom_tool_call', call_id: 'scr2', name: 'exec', input: 'text(await tools.exec_command({cmd:"pwd"}))' }),
    rec('response_item', { type: 'custom_tool_call_output', call_id: 'scr2', output: 'Script completed\nWall time 0.0 seconds\nOutput:\n{"chunk_id":"1","exit_code":1,"output":"/p\\n"}' }),
    // A sub-agent whose brief is encrypted, a wait, a question, a message, a sleep, a plan.
    call('sp1', 'spawn_agent', { task_name: 'count', message: 'gAAAAABrHgywpx8PXnXZQI_4aXbRbMcrDPf1yJwvHjprt38TyX4gpNGfspwu6BC2R_72bbvyY7xg==' }), outp('sp1', '{"task_name":"/root/count"}'),
    call('q1', 'request_user_input_async', { questions: [{ title: 'Which?', options: ['A', 'B'] }] }), outp('q1', '{"accepted":true}'),
    call('m1', 'send_message_to_user_async', { message: 'Heads up.' }), outp('m1', '{"accepted":true}'),
    call('s1', 'sleep', { duration_ms: 60000 }), outp('s1', 'Wall time: 60.0 seconds\nSleep completed.'),
    item({ type: 'Plan', id: 'pl1', text: '1. Look\n' }),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<proposed_plan>\n1. Look\n</proposed_plan>' }] }),
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Implement the plan.' }] }),
  ]);
  const uses = msgs.filter(m => m.type === 'assistant').flatMap(m => m.message.content).filter(b => b.type === 'tool_use');
  assert.deepStrictEqual(uses.map(b => [b.id, b.name]), [['exec-1', 'Bash'], ['exec-2', 'apply_patch'], ['exec-3', 'mcp__prompter__git_repos'], ['exec-4', 'WebSearch'], ['scr2', 'Bash'], ['sp1', 'Agent'], ['q1', 'AskUserQuestion'], ['s1', 'Sleep'], ['pl1', 'ExitPlanMode']]);
  assert.deepStrictEqual(uses[0].input, { command: 'ls' });
  assert.deepStrictEqual(uses[3].input, { query: 'https://nodejs.org/en/' }); // a page opened by reference is named by what it found
  assert.deepStrictEqual(uses[5].input, { description: 'count', prompt: '', subagent_type: 'count' });
  assert.deepStrictEqual(uses[6].input.questions[0].options, [{ label: 'A', description: '' }, { label: 'B', description: '' }]);
  assert.deepStrictEqual(uses[7].input, { seconds: 60 });
  const res = Object.fromEntries(msgs.filter(m => m.type === 'user' && Array.isArray(m.message.content)).flatMap(m => m.message.content.filter(b => b.type === 'tool_result').map(b => [b.tool_use_id, { content: b.content, err: b.is_error, detail: m.detail }])));
  assert.deepStrictEqual(res['exec-1'], { content: 'a.txt\n', err: true, detail: { exitNote: 'Exit code 2' } });
  assert.deepStrictEqual(res['exec-2'].detail.files[0].hunks[0].lines, ['-old', '+new']);
  assert.strictEqual(res.scr1, undefined);
  assert.deepStrictEqual([res.scr2.content, res.scr2.err], ['/p\n', true]);
  assert.strictEqual(res.q1.content, 'Asked');
  assert.strictEqual(res.pl1.content, 'Plan approved');
  assert.ok(msgs.some(m => m.type === 'assistant' && m.message.content.some(b => b.type === 'text' && b.text === 'Heads up.')));
  assert.ok(!msgs.some(m => m.type === 'assistant' && m.message.content.some(b => b.type === 'text' && /proposed_plan/.test(b.text))));
  // A review the user started: the request, and the reviewer's steps (no script around them).
  const rev = sessions.loadTranscript(null, [
    item({ type: 'EnteredReviewMode', id: 'r1', target: { type: 'custom', instructions: 'the error handling' }, user_facing_hint: 'the error handling' }),
    item({ type: 'CommandExecution', id: 'exec-9', command: ['/bin/bash', '-lc', 'git diff'], status: 'completed', aggregated_output: '', exit_code: 0 }),
    item({ type: 'ExitedReviewMode', id: 'r2' }),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fine.' }] }),
  ]);
  assert.strictEqual(rev[0].message.content, '/review the error handling');
  assert.strictEqual(rev[1].message.content[0].name, 'Bash');
});
