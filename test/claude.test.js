'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createTurnParser, toolDetail } = require('../src/server/providers/claude/stream');
const { parseHelp } = require('../src/server/providers/claude/flags');
const { escapeCmdArg } = require('../src/server/providers/claude/bin');
const { createProviders } = require('../src/server/providers');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('stream parser maps CLI events to UI events', () => {
  const parse = createTurnParser();
  const init = parse(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'm', slash_commands: ['/x'] }));
  assert.strictEqual(init.sessionId, 's1');
  assert.deepStrictEqual(init.commands, ['/x']);
  assert.strictEqual(init.events[0].type, 'init');
  const d = parse(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } }));
  assert.deepStrictEqual(d.events, [{ type: 'delta', kind: 'text', text: 'hi' }]);
  // For the live token counter: the API's own output count, and tool input as it is written.
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 42 } } })).events, [{ type: 'delta', kind: 'usage', output: 42 }]);
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } } })).events, [{ type: 'delta', kind: 'stop', reason: 'end_turn' }]);
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a":' } } })).events, [{ type: 'delta', kind: 'tick', chars: 5 }]);
  assert.deepStrictEqual(parse('not json').events, []);
  assert.strictEqual(parse(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { a: 1 } })).rateLimit, null);
  const rl = parse(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { utilization: 0.31, unifiedWindows: { seven_day: { utilization: 0.31, resetsAt: 1796583600 } } } }));
  assert.strictEqual(rl.rateLimit.windows[0].percent, 31); // fraction -> percent on ingest
  assert.strictEqual(rl.rateLimit.windows[0].resetsAt, 1796583600e3);
});

test('stream parser passes on what an edit changed, subagent tool results and failed hooks', () => {
  const parse = createTurnParser();
  const result = (id, extra) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, ...extra });
  const hunk = { oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ['-a', '+b'] };
  // An edit: the patch with its line numbers, without the file's whole text.
  const edit = parse(result('t1', { tool_use_result: { filePath: '/p/a.js', oldString: 'a', newString: 'b', originalFile: 'x'.repeat(5000), structuredPatch: [hunk], userModified: false } })).events[0];
  assert.deepStrictEqual(edit.detail, { files: [{ path: '/p/a.js', hunks: [{ oldStart: 3, newStart: 3, lines: ['-a', '+b'] }] }] });
  // A shell command that changed files.
  const bash = parse(result('t2', { tool_use_result: { stdout: '', stderr: '', interrupted: false, bashEditDiff: { files: [{ filePath: '/p/b.js', hunks: [hunk] }], moreFiles: 2 } } })).events[0];
  assert.strictEqual(bash.detail.files[0].path, '/p/b.js');
  assert.strictEqual(bash.detail.moreFiles, 2);
  // A new file has no patch; a plain result has nothing to add.
  assert.deepStrictEqual(parse(result('t3', { tool_use_result: { type: 'create', filePath: '/p/c.js', content: 'hi', structuredPatch: [], originalFile: null } })).events[0].detail, { kind: 'create' });
  assert.strictEqual('detail' in parse(result('t4', { tool_use_result: { stdout: 'x', stderr: '', interrupted: false } })).events[0], false);
  assert.strictEqual(toolDetail('Error: nope'), null);
  // A subagent: its messages and its tool results, not its prompt.
  assert.strictEqual(parse(result('t5', { parent_tool_use_id: 'agent1' })).events[0].type, 'sub');
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'user', parent_tool_use_id: 'agent1', message: { role: 'user', content: [{ type: 'text', text: 'the brief' }] } })).events, []);
  // A message keeps its own time.
  assert.strictEqual(parse(result('t6', { timestamp: '2026-12-03T08:00:00.000Z' })).events[0].ts, '2026-12-03T08:00:00.000Z');
  // So does a subagent's (the start of its tool call, the arrival of the result: its row times each step by them),
  // with the API error behind a notice the CLI wrote for it (a usage limit).
  assert.strictEqual(parse(result('t7', { parent_tool_use_id: 'agent1', timestamp: '2026-12-03T08:00:05.000Z' })).events[0].ts, '2026-12-03T08:00:05.000Z');
  const limited = parse(JSON.stringify({ type: 'assistant', parent_tool_use_id: 'agent1', timestamp: '2026-12-03T08:01:00.000Z', error: 'rate_limit', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit" }] } })).events[0];
  assert.deepStrictEqual([limited.type, limited.ts, limited.error], ['sub', '2026-12-03T08:01:00.000Z', 'rate_limit']);
  assert.deepStrictEqual(Object.keys(parse(result('t8', { parent_tool_use_id: 'agent1' })).events[0]).sort(), ['message', 'parent', 'type']);
  // Tasks (subagents): started, getting on, ended.
  const task = o => parse(JSON.stringify({ type: 'system', task_id: 'a1', tool_use_id: 'agent1', ...o })).events[0];
  assert.deepStrictEqual(task({ subtype: 'task_started', description: 'Fix it', subagent_type: 'general-purpose', task_type: 'local_agent', is_backgrounded: false }),
    { type: 'task', id: 'a1', status: 'started', tool: 'agent1', kind: 'local_agent', agent: 'general-purpose', description: 'Fix it', background: false, tokens: undefined, tools: undefined });
  const prog = task({ subtype: 'task_progress', description: 'Reading c.txt', usage: { total_tokens: 18417, tool_uses: 1, duration_ms: 1551 } });
  assert.deepStrictEqual([prog.status, prog.description, prog.tokens, prog.tools], ['progress', 'Reading c.txt', 18417, 1]);
  assert.strictEqual(task({ subtype: 'task_updated', patch: { status: 'completed' } }).status, 'completed');
  assert.strictEqual(task({ subtype: 'task_notification', status: 'failed' }).status, 'failed');
  assert.strictEqual(task({ subtype: 'task_updated', patch: { end_time: 1 } }), undefined);
  // Hooks: only one that failed is reported.
  assert.deepStrictEqual(parse(JSON.stringify({ type: 'system', subtype: 'hook_response', hook_name: 'Stop', outcome: 'success', stdout: 'OK' })).events, []);
  const hook = parse(JSON.stringify({ type: 'system', subtype: 'hook_response', hook_name: 'PreToolUse:Bash', outcome: 'error', stderr: 'boom\n', exit_code: 2 })).events[0];
  assert.deepStrictEqual(hook, { type: 'note', kind: 'hook', bad: true, title: 'Hook error: PreToolUse:Bash', text: 'boom' });
  // A reply the API's safeguards stopped, answered again by another model.
  const refusal = parse(JSON.stringify({ type: 'system', subtype: 'model_refusal_fallback', original_model: 'claude-fable-5-2', fallback_model: 'claude-opus-4-8', api_refusal_category: 'cyber', content: 'Switched to Opus 4.8.' })).events[0];
  assert.deepStrictEqual(refusal, { type: 'note', kind: 'refusal', bad: true, title: "Reply stopped by the model's safeguards (cyber), retried with claude-opus-4-8", text: 'Switched to Opus 4.8.', from: 'claude-fable-5-2', to: 'claude-opus-4-8' });
  // The transcript's record of it (camelCase) gives the same note, so a reopened chat shows it too.
  assert.deepStrictEqual(require('../src/server/providers/claude/stream').refusalNote({ type: 'system', subtype: 'model_refusal_fallback', originalModel: 'claude-fable-5-2', fallbackModel: 'claude-opus-4-8', apiRefusalCategory: 'cyber', content: 'Switched to Opus 4.8.', uuid: 'u1' }), { ...refusal, uuid: 'u1' });
  // A workflow's progress: its phases and agents, cut down to what the window shows.
  const wf = parse(JSON.stringify({ type: 'system', subtype: 'task_progress', task_id: 'w1', tool_use_id: 'toolu_1', description: 'Map: read:a', usage: { total_tokens: 10, tool_uses: 1 }, workflow_progress: [{ type: 'workflow_phase', index: 1, title: 'Map' }, { type: 'workflow_agent', index: 1, label: 'read:a', phaseIndex: 1, state: 'progress', model: 'm', toolCalls: 2, lastToolName: 'Bash', promptPreview: 'long text' }], workflow_agent_tool_calls: [{ index: 1, toolCalls: 3 }] })).events[0];
  assert.deepStrictEqual(wf.wf, { phases: [{ index: 1, title: 'Map' }], agents: [{ index: 1, label: 'read:a', phase: 1, state: 'progress', model: 'm', tokens: undefined, tools: 2, ms: undefined, last: 'Bash' }] });
  assert.deepStrictEqual(wf.calls, [{ index: 1, tools: 3 }]);
});

test('a saved session carries edit patches and its subagents\' activity', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { loadTranscript } = require('../src/server/providers/claude/transcripts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-tr-'));
  try {
    const file = path.join(dir, 's.jsonl'), sub = path.join(dir, 's', 'subagents');
    const line = o => JSON.stringify(o) + '\n';
    const use = (id, name) => ({ role: 'assistant', id: 'm' + id, content: [{ type: 'tool_use', id, name, input: {} }] });
    const res = id => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] });
    const patch = { filePath: '/p/a.js', structuredPatch: [{ oldStart: 1, newStart: 1, lines: ['-a', '+b'] }] };
    fs.writeFileSync(file, line({ type: 'assistant', message: use('e1', 'Edit') }) + line({ type: 'user', message: res('e1'), toolUseResult: patch })
      + line({ type: 'assistant', message: use('a1', 'Agent') }) + line({ type: 'user', message: res('a1') }));
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-x.meta.json'), JSON.stringify({ toolUseId: 'a1' }));
    fs.writeFileSync(path.join(sub, 'agent-x.jsonl'), line({ type: 'user', isSidechain: true, message: { role: 'user', content: 'the brief' } })
      + line({ type: 'assistant', isSidechain: true, timestamp: '2026-12-03T08:00:00.000Z', message: use('s1', 'Edit') }) + line({ type: 'user', isSidechain: true, timestamp: '2026-12-03T08:00:04.000Z', apiError: 'usage_limit_reached', message: res('s1'), toolUseResult: patch }));
    const out = loadTranscript(file);
    // Each of a subagent's records keeps its time, and the API error the CLI recorded with it.
    assert.deepStrictEqual([out[3].ts, out[4].ts, out[3].error, out[4].error], ['2026-12-03T08:00:00.000Z', '2026-12-03T08:00:04.000Z', undefined, 'usage_limit_reached']);
    assert.deepStrictEqual(out.map(r => r.type), ['assistant', 'user', 'assistant', 'sub', 'sub', 'user']);
    assert.strictEqual(out[1].detail.files[0].path, '/p/a.js');
    assert.deepStrictEqual([out[3].parent, out[4].parent], ['a1', 'a1']);
    assert.strictEqual(out[4].detail.files[0].hunks[0].lines[1], '+b');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a reply that only read the prompt cache keeps the lifetime of the last one that wrote it', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { sessionMeta } = require('../src/server/providers/claude/transcripts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-ttl-'));
  try {
    const reply = (ts, usage) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'x' }], usage } }) + '\n';
    const wrote1h = { cache_creation_input_tokens: 600, cache_read_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 600, ephemeral_5m_input_tokens: 0 } };
    const readOnly = { cache_creation_input_tokens: 0, cache_read_input_tokens: 1600, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } };
    const a = path.join(dir, 'a.jsonl'), b = path.join(dir, 'b.jsonl');
    fs.writeFileSync(a, reply('2026-12-03T08:23:18.000Z', wrote1h) + reply('2026-12-03T08:26:47.000Z', readOnly));
    const m = sessionMeta(a);
    assert.strictEqual(m.cacheTtlMs, 3600e3);
    assert.strictEqual(m.lastApiAt, Date.parse('2026-12-03T08:26:47.000Z'));
    // no reply in sight wrote to the cache: the short lifetime is assumed
    fs.writeFileSync(b, reply('2026-12-03T08:26:47.000Z', readOnly));
    assert.strictEqual(sessionMeta(b).cacheTtlMs, 300e3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a session compacted since its last reply has the size it was compacted to', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { sessionMeta } = require('../src/server/providers/claude/transcripts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-compacted-'));
  try {
    const reply = (ts, read) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'x' }], usage: { cache_read_input_tokens: read } } }) + '\n';
    const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-03T09:00:00.000Z', compactMetadata: { trigger: 'manual', preTokens: 772590, postTokens: 19000 } }) + '\n';
    const f = path.join(dir, 'a.jsonl');
    fs.writeFileSync(f, reply('2026-12-03T08:00:00.000Z', 772590) + boundary);
    assert.strictEqual(sessionMeta(f).contextTokens, 19000);
    // a reply after it counts again
    fs.writeFileSync(f, reply('2026-12-03T08:00:00.000Z', 772590) + boundary + reply('2026-12-03T09:05:00.000Z', 21000));
    assert.strictEqual(sessionMeta(f).contextTokens, 21000);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('help parser finds flags and marks managed ones', () => {
  const help = 'Usage: claude\n\nOptions:\n  -d, --debug [filter]   Enable debug\n  --model <model>        Model\n  --add-dir <dirs...>    Extra dirs\n\nCommands:\n  auth\n';
  const flags = parseHelp(help);
  assert.strictEqual(flags.length, 3);
  assert.strictEqual(flags.find(f => f.flag === '--model').managed, true);
  assert.strictEqual(flags.find(f => f.flag === '--add-dir').variadic, true);
  assert.strictEqual(flags.find(f => f.flag === '--debug').takesValue, 'optional');
});

test('cmd.exe escaping quotes and carets metacharacters', () => {
  assert.strictEqual(escapeCmdArg('a b'), '^"a^ b^"');
  assert.strictEqual(escapeCmdArg('x&y'), '^"x^&y^"');
  assert.strictEqual(escapeCmdArg('say "hi"'), '^"say^ \\^"hi\\^"^"');
});

test('registry exposes the Claude provider with capabilities', () => {
  const store = { state: { modelStatus: {}, prefs: {} }, save() {} };
  const reg = createProviders({ dataDir: require('os').tmpdir(), store });
  const p = reg.default();
  assert.strictEqual(p.id, 'claude');
  assert.strictEqual(typeof p.buildTurn, 'function');
  assert.strictEqual(p.capabilities.terminal, true);
  assert.strictEqual(p.isValidSessionId('../etc'), false);
});

test('long system prompts go through a temp file that is removed afterwards', async () => {
  const fs = require('fs');
  const { settingArgs, removeTempFiles } = require('../src/server/providers/claude/args');
  const built = await settingArgs({ instructions: { mode: 'custom', text: 'x'.repeat(100001) } });
  assert.strictEqual(built.tempFiles.length, 1);
  assert.ok(built.args.includes('--system-prompt-file'));
  assert.ok(fs.existsSync(built.tempFiles[0]));
  removeTempFiles(built.tempFiles);
  await new Promise(r => setTimeout(r, 50));
  assert.ok(!fs.existsSync(built.tempFiles[0]));
});

test('with the commit checks on, Claude Code is told not to add its credit lines', async () => {
  const { settingArgs } = require('../src/server/providers/claude/args');
  const of = async extras => { const { args } = await settingArgs({ fast: true }, extras); return JSON.parse(args[args.indexOf('--settings') + 1]); };
  assert.deepStrictEqual(await of({ noAiCredit: true }), { fastMode: true, attribution: { commit: '', pr: '', sessionUrl: false }, includeCoAuthoredBy: false });
  assert.deepStrictEqual(await of({}), { fastMode: true });
});

test('a run gets the whole context window, unless the user chose an auto-compact window', async () => {
  const { settingArgs } = require('../src/server/providers/claude/args');
  const { getFlags } = require('../src/server/providers/claude/flags');
  const fs = require('fs'), os = require('os'), path = require('path');
  const known = (await getFlags()).some(f => f.flag === '--autocompact');
  const full = async (o, cwd = os.tmpdir()) => (await settingArgs({ cwd, ...o })).args.includes('--autocompact=1000000');
  assert.strictEqual(await full({ model: 'claude-fable-5-2' }), known);
  if (!known) return;
  // The size set in Prompter (Compact at); the CLI takes 100k and up.
  const sized = async n => (await settingArgs({ cwd: os.tmpdir() }, { compactAtTokens: n })).args.filter(a => a.startsWith('--autocompact'));
  assert.deepStrictEqual([await sized(600000), await sized(20000)], [['--autocompact=600000'], ['--autocompact=100000']]);
  assert.deepStrictEqual((await settingArgs({ cwd: os.tmpdir(), extraFlags: [{ flag: '--autocompact', value: 'auto' }] })).args.filter(a => a.startsWith('--autocompact')), ['--autocompact=auto']);
  assert.strictEqual(await full({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' } }), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-acw-'));
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify({ autoCompactWindow: 300000 }));
  try { assert.strictEqual(await full({}, dir), false); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('get_usage limits normalize to 0..100 windows, scoped ones keyed by model', () => {
  const { fromGetUsage, fromRateLimitEvent } = require('../src/server/providers/claude/limits');
  const w = fromGetUsage({
    seven_day: { utilization: 32, resets_at: '2026-12-06T19:00:00Z' },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 32, resets_at: '2026-12-06T19:00:00Z', scope: null, is_active: false },
      { kind: 'weekly_scoped', group: 'weekly', percent: 56, resets_at: '2026-12-06T19:00:00Z', scope: { model: { id: null, display_name: 'Fable' } }, is_active: true },
    ],
  });
  assert.strictEqual(w.length, 2);
  assert.deepStrictEqual(w.map(x => [x.label, x.short, x.percent, x.scopeMatch, x.active]), [['Weekly', 'weekly', 32, null, false], [`Weekly ${String.fromCharCode(0xB7)} Fable`, 'weekly Fable', 56, 'fable', true]]);
  assert.strictEqual(w[0].resetsAt - w[0].startedAt, 7 * 86400e3);
  // A utilization of exactly 1 means 100% from the event and 1% from get_usage; never confused.
  assert.strictEqual(fromRateLimitEvent({ utilization: 1, rateLimitType: 'five_hour', resetsAt: 1 })[0].percent, 100);
  assert.strictEqual(fromGetUsage({ five_hour: { utilization: 1, resets_at: null } })[0].percent, 1);
  assert.strictEqual(fromGetUsage({ five_hour: { utilization: 1 } })[0].label, 'Session (5h)');
});

test('billing mode: only claude.ai logins on the first-party API are subscription-limited', () => {
  const { billingMode } = require('../src/server/providers/claude/plan');
  assert.strictEqual(billingMode({ authMethod: 'claude.ai', apiProvider: 'firstParty' }), 'subscription');
  assert.strictEqual(billingMode({ authMethod: 'claude.ai', apiProvider: 'bedrock' }), 'api');
  assert.strictEqual(billingMode({ authMethod: 'api_key', apiProvider: 'firstParty' }), 'api');
  assert.strictEqual(billingMode(null), 'unknown');
});

test('a generated name is used for a session until the user renames it', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const transcripts = require('../src/server/providers/claude/transcripts');
  const { cleanTitle } = require('../src/server/providers/title');
  const id = '11111111-2222-3333-4444-555555555555';
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-title-')), id + '.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'user', cwd: '/w', message: { role: 'user', content: 'please fix the flaky login test' }, timestamp: '2026-01-01T00:00:00Z' }) + '\n');
  assert.strictEqual(transcripts.sessionMeta(f).title, 'please fix the flaky login test');
  assert.strictEqual(transcripts.untitledPrompt(f), 'please fix the flaky login test');
  transcripts.setAiTitle(f, id, 'Fix flaky login test');
  assert.strictEqual(transcripts.sessionMeta(f).title, 'Fix flaky login test');
  assert.strictEqual(transcripts.untitledPrompt(f), null); // not asked for again
  transcripts.renameSession(f, id, 'Mine');
  assert.strictEqual(transcripts.sessionMeta(f).title, 'Mine');

  assert.strictEqual(cleanTitle('<think>hm</think>\n"Fix flaky login test."\nBecause...'), 'Fix flaky login test');
  assert.strictEqual(cleanTitle('## Title: Fix `login` test'), 'Fix `login` test');
  const { stripSync } = require('../src/server/providers/title');
  assert.strictEqual(stripSync('<prompter-sync>\nroeshare (main): pulled 5 new commit(s) from upstream.\n</prompter-sync>\n\nupdate the plugin'), 'update the plugin');
  assert.strictEqual(stripSync('no block here'), 'no block here');
  assert.strictEqual(cleanTitle('  \n '), null);
  assert.strictEqual(cleanTitle(null), null);
  assert.strictEqual(cleanTitle('word '.repeat(40)), 'word word word word word word word word'); // cut at a word, 40 characters at most
});

test('a task notice the CLI took up without repeating it shows once, before the reply it starts', async () => {
  const { createRuns } = require('../src/server/runs');
  const { createTurnParser } = require('../src/server/providers/claude/stream');
  const { recentNotices } = require('../src/server/providers/claude/transcripts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-notice-'));
  const now = new Date(Date.now() + 5000).toISOString(), note = ev => `<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "counts"</summary>\n<event>${ev}</event>\n</task-notification>`;
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', uuid: 'old', timestamp: '2020-01-01T00:00:00Z', message: { role: 'user', content: note('old') } },
    { type: 'user', uuid: 'n1', timestamp: now, message: { role: 'user', content: note('06:37') } },
    { type: 'user', uuid: 'side', isSidechain: true, timestamp: now, message: { role: 'user', content: note('sub') } },
    { type: 'user', uuid: 'n2', timestamp: now, message: { role: 'user', content: note('06:42') } },
    { type: 'user', uuid: 'u', timestamp: now, message: { role: 'user', content: 'hello' } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  assert.deepStrictEqual(recentNotices(file, Date.now() - 60000).map(n => n.uuid), ['n1', 'n2']);

  // n1 was repeated in the stream (and must not show twice); n2 was not, and shows at the next init.
  const lines = [
    { type: 'system', subtype: 'init', session_id: 's' },
    { type: 'user', isReplay: true, uuid: 'p0', message: { role: 'user', content: 'go' } },
    { type: 'result', subtype: 'success' },
    { type: 'user', isReplay: true, uuid: 'n1', message: { role: 'user', content: note('06:37') } },
    { type: 'system', subtype: 'init', session_id: 's' },
    { type: 'result', subtype: 'success' },
  ];
  const provider = { id: 'claude', createTurnParser, noticesSince: (sid, since) => recentNotices(file, since) };
  const runs = createRuns({ store: { state: { prefs: {} }, save() {} }, activeBySession: new Map(), providerFor: () => provider });
  const runId = runs.start(provider, { cwd: dir }, { command: { file: process.execPath, args: ['-e', `for (const l of ${JSON.stringify(lines)}) console.log(JSON.stringify(l))`] }, env: process.env, cwd: dir, input: '' });
  const events = [];
  await new Promise(resolve => runs.attach(runId, { on() {} }, { writeHead() {}, write(d) { for (const part of String(d).split('\n\n').filter(Boolean)) { const ev = JSON.parse(part.slice(6)); events.push(ev); if (ev.type === 'end') resolve(); } }, end() { resolve(); } }));
  const shown = events.filter(e => e.type === 'user').map(e => e.uuid);
  assert.deepStrictEqual(shown, ['n1', 'n2']);
  const kinds = events.map(e => (e.type === 'user' ? e.uuid : e.type)).filter(t => t !== 'end' && t !== 'bgtasks');
  assert.ok(kinds.lastIndexOf('n2') < kinds.lastIndexOf('init'), String(kinds));
  fs.rmSync(dir, { recursive: true, force: true });
});
