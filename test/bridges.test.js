'use strict';
// Codex (app-server) and Gemini (ACP) chat turns through the bridge (src/server/agent/bridge.js),
// run as the real turn process (src/server/agent/turn.js) against stand-ins for the CLIs that
// speak their protocols (test/fixtures). Nobody here has a Codex or Gemini account: these check
// Prompter's side of the protocols as the CLIs' sources describe them.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const codexBridge = require('../src/server/providers/codex/bridge');
const geminiBridge = require('../src/server/providers/gemini/bridge');
const { createBridgeParser } = require('../src/server/agent/bridge');

const TURN = path.join(__dirname, '..', 'src', 'server', 'agent', 'turn.js');
const FIX = path.join(__dirname, 'fixtures');
const node = file => ({ file: process.execPath, args: [path.join(FIX, file)] });
// The test runner marks its own processes with NODE_TEST_CONTEXT; the stand-ins exit when they see
// it (see test/fixtures), so the turns started here must not pass it on.
const childEnv = extra => { const e = { ...process.env, ...extra }; delete e.NODE_TEST_CONTEXT; return e; };

/**
 * Runs a bridge turn; `push`: [{ at, line }] written to its stdin later; `react(event)`: a line to
 * write when an event comes (or nothing); stdin ends at `endAt`.
 */
function runTurn(spec, { push = [], react = null, endAt = 0, env = {} } = {}) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-bridge-')), 'log.jsonl');
  const child = spawn(process.execPath, [TURN], { env: childEnv({ FAKE_LOG: log, ...env }), stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.write(JSON.stringify(spec) + '\n');
  for (const p of push) setTimeout(() => child.stdin.write(p.line), p.at);
  setTimeout(() => child.stdin.end(), endAt);
  let out = '', err = '';
  let seen = 0;
  child.stdout.on('data', d => {
    out += d;
    if (!react) return;
    const lines = out.split('\n'); lines.pop();
    for (const l of lines.slice(seen)) { const w = react(JSON.parse(l)); if (w) child.stdin.write(w); }
    seen = lines.length;
  });
  child.stderr.on('data', d => { err += d; });
  return new Promise(resolve => child.on('close', code => {
    const lines = out.split('\n').filter(Boolean);
    const events = lines.map(l => JSON.parse(l));
    const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    resolve({ code, events, lines, logged, err });
  }));
}
const approveServer = answer => ({ fake: { command: process.execPath, args: [path.join(FIX, 'fake-approve-mcp.js')], env: { FAKE_ANSWER: answer } } });
const uses = evs => evs.filter(e => e.type === 'assistant').flatMap(e => e.message.content).filter(b => b.type === 'tool_use');
const results = evs => evs.filter(e => e.type === 'user' && !e.pushed).flatMap(e => e.message.content.map(b => ({ ...b, detail: e.detail })));

test('codex bridge: a turn over the app-server, with live command output, diffs, plan and usage', async () => {
  const r = await runTurn({ bridge: 'codex', label: 'Codex CLI', command: node('fake-codex-app-server.js'), cwd: os.tmpdir(), text: 'hello', model: 'gpt-5.5', effort: 'high', permissionMode: 'acceptEdits', developerInstructions: 'Be brief.' });
  assert.strictEqual(r.code, 0, r.err);
  const ev = r.events;
  assert.deepStrictEqual(ev[0], { type: 'bridge', name: 'codex' });
  assert.deepStrictEqual(ev.find(e => e.type === 'init'), { type: 'init', sessionId: 'th-0199', model: 'gpt-5.5', cwd: os.tmpdir(), permissionMode: 'acceptEdits' });
  // Streamed reasoning and text, then the full messages.
  assert.ok(ev.some(e => e.type === 'delta' && e.kind === 'thinking' && e.text === 'Looking '));
  assert.ok(ev.some(e => e.type === 'delta' && e.kind === 'text' && e.text === 'Done: '));
  assert.ok(ev.some(e => e.type === 'assistant' && e.message.content[0].type === 'thinking' && e.message.content[0].thinking === 'Looking around.'));
  // The command, its output while it ran, its result.
  const u = uses(ev);
  assert.deepStrictEqual(u[0], { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls -la' } });
  assert.deepStrictEqual(ev.filter(e => e.type === 'tooloutput').map(e => e.append), ['a.txt\n', 'b.txt\n']);
  const res = results(ev);
  assert.strictEqual(res[0].tool_use_id, 'c1'); assert.strictEqual(res[0].content, 'a.txt\nb.txt\n'); assert.strictEqual(res[0].is_error, false);
  // The output comes before the result.
  assert.ok(ev.findIndex(e => e.type === 'tooloutput') < ev.findIndex(e => e.type === 'user'));
  // The file change as a patch and as diff hunks.
  assert.strictEqual(u[1].name, 'apply_patch');
  assert.match(u[1].input.patch, /^\*\*\* Update File: \/tmp\/a\.txt\n@@\n keep\n-old\n\+new$/);
  assert.deepStrictEqual(res[1].detail, { files: [{ path: '/tmp/a.txt', kind: 'update', hunks: [{ oldStart: 1, newStart: 1, lines: [' keep', '-old', '+new'] }] }] });
  // The plan, the answer and the turn's usage.
  assert.deepStrictEqual(u[2].input, { todos: [{ content: 'Look', status: 'completed' }, { content: 'Fix', status: 'in_progress' }] });
  const result = ev.find(e => e.type === 'result');
  assert.strictEqual(result.isError, false); assert.strictEqual(result.result, 'Done: hello');
  assert.deepStrictEqual(result.usage, { input_tokens: 200, output_tokens: 300, cache_read_input_tokens: 1000 });
  assert.strictEqual(result.modelUsage['gpt-5.5'].contextWindow, 272000);
  // What Codex was sent: no "jsonrpc" member, the thread's settings, the turn's overrides.
  const got = r.logged.filter(x => x.got).map(x => x.got);
  assert.ok(got.every(m => !('jsonrpc' in m)));
  assert.deepStrictEqual(got.map(m => m.method), ['initialize', 'initialized', 'thread/start', 'turn/start', 'account/rateLimits/read']);
  assert.deepStrictEqual(got[2].params, { cwd: os.tmpdir(), approvalPolicy: 'never', sandbox: 'workspace-write', approvalsReviewer: 'user', model: 'gpt-5.5', developerInstructions: 'Be brief.' });
  const t = got[3].params;
  assert.deepStrictEqual(t.input, [{ type: 'text', text: 'hello', text_elements: [] }]);
  assert.strictEqual(t.effort, 'high'); assert.strictEqual(t.sandboxPolicy.type, 'workspaceWrite'); assert.strictEqual(t.approvalPolicy, 'never'); // nobody to ask
  // The provider's parser passes the bridge's events on and learns the session id.
  const parse = createBridgeParser(() => () => ({ events: [{ type: 'wrong' }] }));
  const parsed = r.lines.map(parse);
  assert.deepStrictEqual(parsed[0].events, []);
  assert.ok(parsed.some(p => p.sessionId === 'th-0199'));
  assert.ok(parsed.flatMap(p => p.events).some(e => e.type === 'tooloutput'));
});

test('codex bridge: /compact is the CLI\'s own compaction (thread/compact/start), never a message to the model', async () => {
  const r = await runTurn({ bridge: 'codex', label: 'Codex CLI', command: node('fake-codex-app-server.js'), cwd: os.tmpdir(), text: '/compact', sessionId: 'th-0199', model: 'gpt-5.5', permissionMode: 'acceptEdits' });
  assert.strictEqual(r.code, 0, r.err);
  const methods = r.logged.filter(l => l.got && l.got.method).map(l => l.got.method);
  assert.ok(methods.includes('thread/resume'));
  assert.deepStrictEqual(r.logged.find(l => l.got && l.got.method === 'thread/compact/start').got.params, { threadId: 'th-0199' });
  assert.ok(!methods.includes('turn/start'));
  // One divider, although the CLI announces it twice (its item, and thread/compacted).
  assert.deepStrictEqual(r.events.filter(e => e.type === 'divider'), [{ type: 'divider', text: 'Conversation compacted' }]);
  const res = r.events.find(e => e.type === 'result');
  assert.strictEqual(res.isError, false); assert.strictEqual(res.result, 'Conversation compacted'); assert.strictEqual(res.sessionId, 'th-0199');
  // A new session has nothing to compact: no thread is compacted, and nothing goes to the model.
  const n = await runTurn({ bridge: 'codex', label: 'Codex CLI', command: node('fake-codex-app-server.js'), cwd: os.tmpdir(), text: '/compact', permissionMode: 'acceptEdits' });
  const nm = n.logged.filter(l => l.got && l.got.method).map(l => l.got.method);
  assert.ok(!nm.includes('turn/start') && !nm.includes('thread/compact/start'));
  assert.ok(n.events.find(e => e.type === 'result').isError);
});

test('codex bridge: approvals go to the user (approve tool) and come back as decisions', async () => {
  for (const [answer, decision] of [['allow', 'accept'], ['always', 'acceptForSession'], ['deny', 'decline']]) {
    const r = await runTurn({ bridge: 'codex', command: node('fake-codex-app-server.js'), cwd: os.tmpdir(), text: 'x', permissionMode: 'default', mcpServers: approveServer(answer), approveTool: 'mcp__fake__approve' }, { env: { FAKE_MODE: 'approve' } });
    assert.strictEqual(r.code, 0, r.err);
    const asked = r.logged.find(x => x.asked);
    assert.deepStrictEqual(asked.asked, { tool_name: 'Bash', input: { command: 'ls -la', description: 'needs a look' }, scope: 'session' });
    assert.deepStrictEqual(r.logged.find(x => x.approval).approval, { decision }, answer);
    const start = r.logged.find(x => x.got && x.got.method === 'thread/start').got.params;
    assert.strictEqual(start.approvalPolicy, 'untrusted'); // Ask
  }
});

test('codex bridge: a message sent into the running turn steers it; one after it is the next turn', async () => {
  let sent = 0;
  const react = e => {
    if (e.type === 'tooloutput' && !sent) { sent = 1; return JSON.stringify({ type: 'user', text: 'also this' }) + '\n'; }
    if (e.type === 'result' && sent === 1) { sent = 2; return JSON.stringify({ type: 'user', text: 'and later' }) + '\n'; }
    return null;
  };
  const r = await runTurn({ bridge: 'codex', command: node('fake-codex-app-server.js'), cwd: os.tmpdir(), text: 'first' }, { react, endAt: 2500 });
  assert.strictEqual(r.code, 0, r.err);
  const got = r.logged.filter(x => x.got).map(x => x.got);
  assert.deepStrictEqual(got.find(m => m.method === 'turn/steer').params, { threadId: 'th-0199', input: [{ type: 'text', text: 'also this', text_elements: [] }], expectedTurnId: 'turn-1' });
  assert.deepStrictEqual(got.filter(m => m.method === 'turn/start').map(m => m.params.input[0].text), ['first', 'and later']);
  assert.deepStrictEqual(r.events.filter(e => e.type === 'user' && e.pushed).map(e => e.message.content[0].text), ['also this', 'and later']);
  assert.deepStrictEqual(r.events.filter(e => e.type === 'result').map(e => e.result), ['Done: first', 'Done: and later']);
});

test('bridge: a CLI that cannot start, or dies, ends the turn with what it said', async () => {
  const r = await runTurn({ bridge: 'codex', label: 'Codex CLI', command: { file: process.execPath, args: ['-e', 'console.error("codex: not signed in"); process.exit(3)'] }, cwd: os.tmpdir(), text: 'x' });
  assert.strictEqual(r.code, 1);
  const res = r.events.find(e => e.type === 'result');
  assert.strictEqual(res.isError, true);
  assert.match(res.result, /Codex CLI ended unexpectedly \(exit code 3\)/);
  assert.match(res.result, /not signed in/);
  const r2 = await runTurn({ bridge: 'gemini', label: 'Gemini CLI', command: { file: path.join(os.tmpdir(), 'no-such-gemini'), args: [] }, cwd: os.tmpdir(), text: 'x' });
  assert.match(r2.events.find(e => e.type === 'result').result, /Gemini CLI could not be started/);
});

test('codex bridge: unified diffs, added files and patch text', () => {
  assert.deepStrictEqual(codexBridge.hunksOf('--- a/x\n+++ b/x\n@@ -3,2 +3,3 @@ fn\n a\n+b\n c\n', 'update'), [{ oldStart: 3, newStart: 3, lines: [' a', '+b', ' c'] }]);
  assert.deepStrictEqual(codexBridge.hunksOf('line1\nline2\n', 'add'), [{ oldStart: 1, newStart: 1, lines: ['+line1', '+line2'] }]);
  const files = codexBridge.filesOf([{ path: '/a', kind: { type: 'update', move_path: '/b' }, diff: '@@ -1 +1 @@\n-x\n+y\n' }]);
  assert.deepStrictEqual(files, [{ path: '/a', kind: 'update', moveTo: '/b', hunks: [{ oldStart: 1, newStart: 1, lines: ['-x', '+y'] }] }]);
  assert.strictEqual(codexBridge.patchText(files), '*** Update File: /a\n*** Move to: /b\n@@\n-x\n+y');
});

test('gemini bridge: a turn over ACP, with a permission asked in the chat, thinking, diffs and usage', async () => {
  const r = await runTurn({ bridge: 'gemini', label: 'Gemini CLI', command: node('fake-gemini-acp.js'), cwd: os.tmpdir(), text: 'hello', permissionMode: 'default', mcpServers: approveServer('always'), approveTool: 'mcp__fake__approve' });
  assert.strictEqual(r.code, 0, r.err);
  const ev = r.events;
  assert.deepStrictEqual(ev[0], { type: 'bridge', name: 'gemini' });
  assert.strictEqual(ev.find(e => e.type === 'init').sessionId, 'c0ffee00-1111-4222-8333-444455556666');
  assert.ok(ev.some(e => e.type === 'delta' && e.kind === 'thinking'));
  const u = uses(ev);
  assert.deepStrictEqual(u[0], { type: 'tool_use', id: 'run_shell_command-1', name: 'Bash', input: { command: 'ls -la', description: 'List files' } });
  // Asked, allowed for the session.
  assert.deepStrictEqual(r.logged.find(x => x.asked).asked, { tool_name: 'Bash', input: { command: 'ls -la', description: 'List files' }, scope: 'session' });
  assert.deepStrictEqual(r.logged.find(x => x.permission).permission, { outcome: { outcome: 'selected', optionId: 'proceed_always' } });
  const res = results(ev);
  assert.deepStrictEqual([res[0].tool_use_id, res[0].content, res[0].is_error], ['run_shell_command-1', 'a.txt\nb.txt', false]);
  // The edit shows with its result, as an Edit with the old and new text.
  assert.deepStrictEqual(u[1], { type: 'tool_use', id: 'replace-2', name: 'Edit', input: { file_path: '/tmp/a.txt', old_string: 'keep\nold\n', new_string: 'keep\nnew\n' } });
  // The text before the tool and after it are messages of their own.
  const texts = ev.filter(e => e.type === 'assistant').flatMap(e => e.message.content).filter(b => b.type === 'text').map(b => b.text);
  assert.deepStrictEqual(texts, ['Let me look.', 'Done: hello']);
  const result = ev.find(e => e.type === 'result');
  assert.strictEqual(result.result, 'Done: hello');
  assert.deepStrictEqual(result.usage, { input_tokens: 400, output_tokens: 200, cache_read_input_tokens: 600 });
  assert.deepStrictEqual(result.modelUsage, { 'gemini-2.5-pro': { inputTokens: 1000, outputTokens: 200 } });
  const got = r.logged.filter(x => x.got).map(x => x.got);
  assert.ok(got.every(m => m.jsonrpc === '2.0'));
  assert.deepStrictEqual(got.filter(m => m.method).map(m => m.method), ['initialize', 'session/new', 'session/prompt']); // already in default mode: no set_mode
  assert.deepStrictEqual(got[1].params.mcpServers, [{ name: 'fake', command: process.execPath, args: [path.join(FIX, 'fake-approve-mcp.js')], env: [{ name: 'FAKE_ANSWER', value: 'always' }] }]);
});

test('gemini bridge: denied, resumed sessions, the mode, and messages sent into the turn', async () => {
  const r = await runTurn({ bridge: 'gemini', command: node('fake-gemini-acp.js'), cwd: os.tmpdir(), text: 'x', sessionId: 'c0ffee00-1111-4222-8333-444455556666', permissionMode: 'acceptEdits', mcpServers: approveServer('deny'), approveTool: 'mcp__fake__approve' }, { push: [{ at: 50, line: JSON.stringify({ type: 'user', text: 'and then' }) + '\n' }], endAt: 400 });
  assert.strictEqual(r.code, 0, r.err);
  const ev = r.events;
  // The history session/load replays is not shown again.
  assert.ok(!ev.some(e => e.type === 'assistant' && e.message.content.some(b => b.text === 'old answer')));
  const got = r.logged.filter(x => x.got && x.got.method).map(x => x.got);
  assert.deepStrictEqual(got.map(m => m.method), ['initialize', 'session/load', 'session/set_mode', 'session/prompt', 'session/prompt']);
  assert.deepStrictEqual(got[2].params, { sessionId: 'c0ffee00-1111-4222-8333-444455556666', modeId: 'autoEdit' });
  assert.deepStrictEqual(r.logged.find(x => x.permission).permission, { outcome: { outcome: 'selected', optionId: 'cancel' } });
  assert.strictEqual(results(ev)[0].is_error, true);
  // The pushed message is the session's next prompt, after the first result.
  const pushed = ev.findIndex(e => e.type === 'user' && e.pushed);
  assert.ok(pushed > ev.findIndex(e => e.type === 'result'));
  assert.strictEqual(got[4].params.prompt[0].text, 'and then');
  assert.strictEqual(ev.filter(e => e.type === 'result').length, 2);
});

test('gemini bridge: a tool call rebuilt from its ACP kind, title and content', () => {
  const t = geminiBridge.toolUseOf;
  assert.deepStrictEqual(t({ kind: 'read', title: 'src/a.js', locations: [{ path: '/p/src/a.js' }] }), { name: 'Read', input: { file_path: '/p/src/a.js' } });
  assert.deepStrictEqual(t({ kind: 'execute', title: 'npm test' }), { name: 'Bash', input: { command: 'npm test' } });
  assert.deepStrictEqual(t({ kind: 'edit', title: 'new.txt', content: [{ type: 'diff', path: '/p/new.txt', oldText: null, newText: 'hi', _meta: { kind: 'add' } }] }), { name: 'Write', input: { file_path: '/p/new.txt', content: 'hi' } });
  assert.deepStrictEqual(t({ kind: 'other', title: 'query (docs MCP Server)', _meta: { 'gemini-cli': { mcp: { server_name: 'docs', tool_name: 'query' } } } }), { name: 'mcp__docs__query', input: { description: 'query (docs MCP Server)' } });
  assert.deepStrictEqual(geminiBridge.acpServers({ s: { command: 'x', args: ['--a'], env: { K: 'v', N: null } } }), [{ name: 's', command: 'x', args: ['--a'], env: [{ name: 'K', value: 'v' }] }]);
});

test('bridge: Stop interrupts the turn (turn/interrupt, session/cancel) and ends it as interrupted', async () => {
  for (const [bridge, fake, mode] of [['codex', 'fake-codex-app-server.js', 'acceptEdits'], ['gemini', 'fake-gemini-acp.js', 'bypassPermissions']]) {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-bridge-')), 'log.jsonl');
    const child = spawn(process.execPath, [TURN], { env: childEnv({ FAKE_LOG: log, FAKE_LONG: '5000' }), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.write(JSON.stringify({ bridge, command: node(fake), cwd: os.tmpdir(), text: 'x', permissionMode: mode }) + '\n');
    let out = '', sent = false;
    child.stdout.on('data', d => {
      out += d;
      // Stop once the command runs, as runs.js does (SIGINT).
      if (!sent && /"tool_use"/.test(out)) { sent = true; setTimeout(() => child.kill('SIGINT'), 50); }
    });
    const t0 = Date.now();
    const code = await new Promise(res => child.on('close', res));
    assert.ok(Date.now() - t0 < 4000, `${bridge} took ${Date.now() - t0}ms to stop`);
    const events = out.split('\n').filter(Boolean).map(l => JSON.parse(l));
    const res = events.filter(e => e.type === 'result');
    assert.strictEqual(res.length, 1, bridge);
    assert.strictEqual(res[0].subtype, 'interrupted', bridge);
    assert.strictEqual(code, 130, bridge);
    const got = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.got).map(x => x.got.method);
    assert.ok(got.includes(bridge === 'codex' ? 'turn/interrupt' : 'session/cancel'), `${bridge}: ${got}`);
  }
});

// The whole way: the provider's buildTurn (version check, spec), runs.js (a detached run, its input
// pipe, the parser) and a window's event stream, with fake `codex` / `gemini` executables.
test('providers: Codex and Gemini chat turns run through the bridge, end to end', { skip: process.platform === 'win32' }, async () => {
  const { createRuns } = require('../src/server/runs');
  for (const [id, fake, version, mode] of [['codex', 'fake-codex-app-server.js', 'codex-cli 0.174.0', 'acceptEdits'], ['gemini', 'fake-gemini-acp.js', '0.72.1', 'bypassPermissions']]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-e2e-'));
    const bin = path.join(dir, id);
    fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nexec "${process.execPath}" "${path.join(FIX, fake)}" "$@"\n`, { mode: 0o755 });
    const store = { state: { pins: [] }, setListFlag() {}, save() {} };
    const provider = require(`../src/server/providers/${id}`).create({ dataDir: dir, store, config: () => ({ bin }), knownFolders: () => [], agentCommand: () => ({ command: process.execPath, args: [TURN] }) });
    const spec = await provider.buildTurn({ text: 'hello', cwd: dir, permissionMode: mode }, {});
    spec.env = childEnv(spec.env);
    assert.deepStrictEqual(spec.command.args, [TURN], id);
    assert.ok(spec.liveInput && spec.liveInput.first.endsWith('\n'), id);
    const runs = createRuns({ store, activeBySession: new Map(), dataDir: dir, providerFor: () => provider, eofExitMs: 300 });
    const runId = runs.start(provider, { cwd: dir }, spec);
    const events = [];
    await new Promise(resolve => {
      const res = { writeHead() {}, write(d) { for (const part of String(d).split('\n\n').filter(Boolean)) { const ev = JSON.parse(part.slice(6)); events.push(ev); if (ev.type === 'end') resolve(); } }, end() { resolve(); } };
      runs.attach(runId, { on() {} }, res);
    });
    const types = events.map(e => e.type);
    assert.ok(types.includes('init') && types.includes('assistant') && types.includes('result'), `${id}: ${types}`);
    assert.ok(!types.includes('bridge'), id); // the parser's own marker, not a UI event
    const result = events.find(e => e.type === 'result');
    assert.strictEqual(result.isError, false, `${id}: ${result.result}`);
    assert.strictEqual(result.result, 'Done: hello', id);
    if (id === 'codex') assert.deepStrictEqual(events.filter(e => e.type === 'tooloutput').map(e => e.text), ['a.txt\n', 'a.txt\nb.txt\n']);
    // Codex's plan windows went to its own slot and out to the window, named by provider.
    if (id === 'codex') {
      assert.strictEqual(store.state.rateLimits.codex.windows[0].percent, 41);
      assert.ok(!store.state.rateLimit, 'Claude Code\'s slot is left alone');
      assert.deepStrictEqual(events.find(e => e.type === 'ratelimit').provider, 'codex');
    }
    assert.strictEqual(events.find(e => e.type === 'end').code, 0, id);
  }
});

test('codex limits: plan windows and credits from the app-server, after each turn, and from rollouts', async () => {
  const limits = require('../src/server/providers/codex/limits');
  // After the turn, before its result.
  const r = await runTurn({ bridge: 'codex', command: node('fake-codex-app-server.js'), cwd: os.tmpdir(), text: 'x' });
  const i = r.events.findIndex(e => e.type === 'ratelimits'), j = r.events.findIndex(e => e.type === 'result');
  assert.ok(i >= 0 && i < j, 'ratelimits before the result');
  assert.deepStrictEqual(r.events[i].windows.map(w => [w.label, w.percent, w.active]), [['Weekly', 41, true], ['Session (5h)', 12, false]]);
  const parsed = createBridgeParser(() => null)('{"type":"bridge"}');
  assert.deepStrictEqual(parsed.events, []);
  const p = createBridgeParser(() => null); p('{"type":"bridge"}');
  assert.deepStrictEqual(p(JSON.stringify(r.events[i])), { events: [], rateLimit: { windows: r.events[i].windows, source: 'codex' } });
  // A short-lived app-server.
  const got = await limits.fromAppServer({ file: process.execPath, args: [path.join(FIX, 'fake-codex-app-server.js')] }, { env: childEnv({}) });
  assert.deepStrictEqual(got.limits.map(w => [w.label, w.currency]), [['Weekly', undefined], ['Session (5h)', undefined], ['Credits', 'credits']]);
  assert.strictEqual(got.limits[2].amount, 7.5);
  assert.strictEqual(got.limits[0].resetsAt, 1797300000 * 1000);
  // The newest rollout's last snapshot (snake_case; resets_in_seconds in older CLIs).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-codex-rl-'));
  const old = path.join(dir, 'rollout-2026-12-01T10-00-00-0199aaaa-0000-7000-8000-000000000001.jsonl');
  const neu = path.join(dir, 'rollout-2026-12-08T10-00-00-0199aaaa-0000-7000-8000-000000000002.jsonl');
  fs.writeFileSync(old, JSON.stringify({ timestamp: '2026-12-01T10:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 99, window_minutes: 300 } } } }) + '\n');
  fs.writeFileSync(neu, [
    { timestamp: '2026-12-08T10:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 5, window_minutes: 300, resets_in_seconds: 3600 }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: 1797300000 } } } },
    { timestamp: '2026-12-08T10:05:00Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 6, window_minutes: 300, resets_in_seconds: 3000 }, secondary: { used_percent: 21, window_minutes: 10080, resets_at: 1797300000 }, credits: { has_credits: true, unlimited: true, balance: null } } } },
    { timestamp: '2026-12-08T10:06:00Z', type: 'response_item', payload: { type: 'message' } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  const now = Date.now(); fs.utimesSync(old, new Date(now - 60000), new Date(now - 60000));
  const rl = limits.fromRollouts(() => [{ file: old }, { file: neu }]);
  assert.deepStrictEqual(rl.limits.map(w => [w.label, w.percent]), [['Weekly', 21], ['Session (5h)', 6]]); // unlimited credits: no balance
  assert.strictEqual(rl.at, Date.parse('2026-12-08T10:05:00Z'));
  assert.strictEqual(rl.limits[1].resetsAt, Date.parse('2026-12-08T10:05:00Z') + 3000 * 1000);
});

test('limits store: each provider keeps its own figures; Claude Code\'s also in the old place', () => {
  const { setRateLimit, getRateLimit, clearRateLimit } = require('../src/server/limitsStore');
  const store = { state: { rateLimit: null }, saved: 0, save() { this.saved++; } };
  const w = p => ({ windows: [{ label: 'Weekly', percent: p }], source: 'x' });
  setRateLimit(store, 'claude', w(10));
  setRateLimit(store, 'codex', w(40));
  assert.strictEqual(getRateLimit(store, 'claude').windows[0].percent, 10);
  assert.strictEqual(getRateLimit(store, 'codex').windows[0].percent, 40);
  assert.strictEqual(store.state.rateLimit.windows[0].percent, 10); // not Codex's
  assert.strictEqual(getRateLimit(store, 'gemini'), null);
  clearRateLimit(store, 'claude');
  assert.strictEqual(getRateLimit(store, 'claude'), null);
  assert.strictEqual(getRateLimit(store, 'codex').windows[0].percent, 40);
  // A store from before: only state.rateLimit, Claude Code's.
  assert.strictEqual(getRateLimit({ state: { rateLimit: w(7) } }, 'claude').windows[0].percent, 7);
});
