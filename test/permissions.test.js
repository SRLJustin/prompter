'use strict';
// Permission prompts of chat turns: the approve tool's contract with the agent CLI, the prompt's
// life in a run (asked, answered, denied when the turn stops or the connection goes), and the
// route the chat's card answers through.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMcp } = require('../src/server/mcp');
const { listenMcpSocket } = require('../src/server/mcp/socket');
const { mcpClient } = require('../src/server/mcp/client');
const { ruleFor, ruleText } = require('../src/server/mcp/permissionTools');
const { createRuns } = require('../src/server/runs');
const { createRouter } = require('../src/server/routes');
const { turnArgs, removeTempFiles } = require('../src/server/providers/claude/args');

// Routers here use the temp folder itself as their data folder: what auto-compact saves there
// (the turns these tests leave running) must not stay behind for the next run.
test.after(() => { try { require('fs').unlinkSync(require('path').join(require('os').tmpdir(), 'autocompact.json')); } catch {} });
// A run stamps each event with when it happened (`at`); the shapes below are without it.
const noAt = ({ at, ...e }) => e;

const TOKEN = 'app-token-for-tests-0123456789abcdef';

function tmpSocket() {
  if (process.platform === 'win32') return `\\\\.\\pipe\\prompter-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pperm-')), 's.sock');
}
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await tick(10); }
  throw new Error(`timed out waiting for ${what}`);
}

// Real runs (piped: no data dir) with a process that just waits, the real MCP module behind its
// real socket, and a turn's grant bound to that run, as routes.js does for a chat turn.
async function setup({ mode = null, autoAllowMs = 150 } = {}) {
  const activeBySession = new Map();
  const runs = createRuns({ store: { state: { prefs: {} }, save() {} }, activeBySession, autoAllowMs });
  // The process prints one line; the parser turns it into the CLI's init event with the turn's mode.
  const provider = { id: 'p', createTurnParser: () => () => ({ events: mode ? [{ type: 'init', sessionId: 'sess-1', permissionMode: mode }] : [] }) };
  const startRun = () => runs.start(provider, { sessionId: 'sess-1', cwd: os.tmpdir() }, { command: { file: process.execPath, args: ['-e', 'console.log("{}"); setTimeout(() => {}, 60000)'] }, cwd: os.tmpdir(), env: process.env, input: '' });
  const uiEvents = [];
  const mcp = createMcp({
    matchesAppToken: t => t === TOKEN, hooks: () => ({}), terms: { get: () => null }, startShell: () => { throw new Error('no shell'); },
    app: { name: 'Prompter', version: 'test' }, permissions: () => runs,
  });
  const emit = mcp.ui.emit; mcp.ui.emit = ev => { uiEvents.push(ev); return emit(ev); };
  const sock = await listenMcpSocket({ socketPath: tmpSocket(), authorize: t => mcp.authorize(t), protocol: mcp.protocol });
  mcp.setEndpoint({ socket: sock.path, bridge: { command: process.execPath, args: ['--mcp'] } });
  const clients = [];
  const client = async token => { const c = await mcpClient({ socket: sock.path, token }); clients.push(c); return c; };
  // A turn: its run, its grant, and a client connected the way the CLI's bridge is.
  const turn = async () => {
    const g = mcp.grant({ cwd: os.tmpdir(), sessionId: 'sess-1', provider: 'p' });
    const runId = startRun();
    g.bind(runId);
    return { runId, g, c: await client(g.servers.prompter.env.PROMPTER_MCP_TOKEN) };
  };
  // The run's event log as a window attached to it sees it.
  const watch = runId => {
    const events = [];
    const res = { writeHead() {}, write(d) { for (const m of String(d).split('\n\n')) if (m.startsWith('data: ')) events.push(JSON.parse(m.slice(6))); }, end() {} };
    assert.ok(runs.attach(runId, { on() {} }, res));
    return events;
  };
  const close = async () => { for (const c of clients) c.close(); runs.stopAll(); mcp.close(); await sock.close(); if (process.platform !== 'win32') fs.rmSync(path.dirname(sock.path), { recursive: true, force: true }); };
  return { runs, mcp, client, turn, watch, uiEvents, close };
}
const approve = (c, args) => c.rpc('tools/call', { name: 'approve', arguments: args });
const answerOf = r => JSON.parse(r.result.content[0].text);

test('the "Always allow" rule fits the call, and file tools get none', () => {
  const t = (tool, input) => { const r = ruleFor(tool, input); return r && ruleText(r); };
  assert.strictEqual(t('Bash', { command: 'curl -s https://example.com' }), 'Bash(curl:*)');
  assert.strictEqual(t('PowerShell', { command: 'curl.exe -s https://example.com' }), 'PowerShell(curl.exe:*)');
  assert.strictEqual(t('PowerShell', { command: 'Invoke-RestMethod https://example.com' }), 'PowerShell(Invoke-RestMethod:*)');
  assert.strictEqual(t('Bash', { command: 'git push origin main' }), 'Bash(git push:*)');
  // A wrapper's first word says nothing about what runs: only this exact command line.
  assert.strictEqual(t('Bash', { command: 'sudo rm -rf /tmp/x' }), 'Bash(sudo rm -rf /tmp/x)');
  assert.strictEqual(t('Bash', { command: 'cd /tmp && curl x' }), 'Bash(cd /tmp && curl x)');
  assert.strictEqual(t('Bash', { command: 'bash -c "rm *"' }), null); // "*" would be a wildcard
  assert.strictEqual(t('Bash', { command: 'echo a\necho b' }), null);
  assert.strictEqual(t('Bash', {}), null);
  assert.strictEqual(t('WebFetch', { url: 'https://example.com/a?b=1' }), 'WebFetch(domain:example.com)');
  assert.strictEqual(t('WebFetch', { url: 'file:///etc/passwd' }), null);
  assert.strictEqual(t('WebSearch', { query: 'x' }), 'WebSearch');
  assert.strictEqual(t('mcp__github__create_issue', {}), 'mcp__github__create_issue');
  for (const tool of ['Edit', 'Write', 'Read', 'NotebookEdit', 'Agent', '__proto__']) assert.strictEqual(t(tool, { file_path: '/x' }), null, tool);
});

test('approve asks in the turn and answers the CLI in its contract: allow once, always, deny', async () => {
  const s = await setup();
  try {
    const { runId, c } = await s.turn();
    const events = s.watch(runId);
    const input = { command: 'curl -s https://example.com', description: 'Fetch a page' };

    // Allow once: the input goes back unchanged, no rule.
    let call = approve(c, { tool_name: 'Bash', input, tool_use_id: 'toolu_1' });
    let ask = await until(() => events.find(e => e.type === 'permission'), 'the prompt');
    assert.strictEqual(ask.tool, 'Bash');
    assert.deepStrictEqual(ask.input, input);
    assert.strictEqual(ask.rule, 'Bash(curl:*)');
    assert.strictEqual(ask.toolUseId, 'toolu_1'); // the window puts the card at that call
    assert.strictEqual(s.runs.asking(runId), 1);
    assert.deepStrictEqual(s.uiEvents.at(-1), { type: 'permission', runId, sessionId: 'sess-1', tool: 'Bash', pending: true });
    assert.strictEqual(s.runs.answer(runId, ask.id, { allow: true }), true);
    let r = await call;
    assert.strictEqual(r.result.isError, undefined);
    assert.strictEqual(r.result.content.length, 1);
    assert.deepStrictEqual(answerOf(r), { behavior: 'allow', updatedInput: input });
    assert.deepStrictEqual(noAt(events.find(e => e.type === 'permission_result')), { type: 'permission_result', id: ask.id, behavior: 'allow' });
    assert.ok(events.find(e => e.type === 'permission_result').at > 0); // every event says when it happened
    assert.strictEqual(s.runs.asking(runId), 0);
    assert.strictEqual(s.uiEvents.at(-1).pending, false);
    // Answered once: a second answer finds nothing waiting.
    assert.strictEqual(s.runs.answer(runId, ask.id, { allow: false }), false);

    // Always allow: a rule for the folder's local settings, built by the server.
    call = approve(c, { tool_name: 'Bash', input });
    ask = await until(() => events.filter(e => e.type === 'permission')[1], 'the second prompt');
    s.runs.answer(runId, ask.id, { allow: true, always: true });
    assert.deepStrictEqual(answerOf(await call), {
      behavior: 'allow', updatedInput: input,
      updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'curl:*' }], behavior: 'allow', destination: 'localSettings' }],
    });
    assert.strictEqual(events.filter(e => e.type === 'permission_result')[1].always, true);

    // Always on a call that has no rule is a plain allow.
    call = approve(c, { tool_name: 'Edit', input: { file_path: '/x', old_string: 'a', new_string: 'b' } });
    ask = await until(() => events.filter(e => e.type === 'permission')[2], 'the third prompt');
    assert.strictEqual(ask.rule, null);
    s.runs.answer(runId, ask.id, { allow: true, always: true });
    assert.strictEqual(answerOf(await call).updatedPermissions, undefined);
    assert.strictEqual(events.filter(e => e.type === 'permission_result')[2].always, undefined);

    // Deny, with the user's reason for the model.
    call = approve(c, { tool_name: 'Bash', input });
    ask = await until(() => events.filter(e => e.type === 'permission')[3], 'the fourth prompt');
    s.runs.answer(runId, ask.id, { allow: false, always: true, message: 'The user denied this action and said: not on prod' });
    assert.deepStrictEqual(answerOf(await call), { behavior: 'deny', message: 'The user denied this action and said: not on prod' });
    assert.deepStrictEqual(noAt(events.filter(e => e.type === 'permission_result')[3]), { type: 'permission_result', id: ask.id, behavior: 'deny', message: 'The user denied this action and said: not on prod' });
  } finally { await s.close(); }
});

test('a waiting prompt does not hold the turn\'s other MCP calls back, and long input is cut for the card only', async () => {
  const s = await setup();
  try {
    const { runId, c } = await s.turn();
    const events = s.watch(runId);
    const input = { file_path: '/x', content: 'y'.repeat(50000) };
    const first = approve(c, { tool_name: 'Write', input });
    const second = approve(c, { tool_name: 'Bash', input: { command: 'ls' } });
    assert.deepStrictEqual((await c.rpc('ping')).result, {});
    const asks = await until(() => { const a = events.filter(e => e.type === 'permission'); return a.length === 2 && a; }, 'both prompts');
    assert.ok(asks[0].input.content.length < 21000);
    s.runs.answer(runId, asks[1].id, { allow: false });
    assert.strictEqual(answerOf(await second).behavior, 'deny');
    s.runs.answer(runId, asks[0].id, { allow: true });
    assert.strictEqual(answerOf(await first).updatedInput.content.length, 50000);
  } finally { await s.close(); }
});

test('approve only works through the grant of the turn it asks in', async () => {
  const s = await setup();
  try {
    const { runId, c } = await s.turn();
    const names = async cl => (await cl.rpc('tools/list')).result.tools.map(t => t.name);
    assert.ok((await names(c)).includes('approve'));
    // The app token (MCP clients the user connected) and a grant with no turn (a Terminal view):
    // not listed, and refused.
    const app = await s.client(TOKEN);
    const term = await s.client(s.mcp.grant({ cwd: os.tmpdir() }).servers.prompter.env.PROMPTER_MCP_TOKEN);
    for (const cl of [app, term]) {
      assert.ok(!(await names(cl)).includes('approve'));
      const r = await approve(cl, { tool_name: 'Bash', input: { command: 'ls' } });
      assert.strictEqual(r.result.isError, true);
      assert.match(r.result.content[0].text, /only answers permission prompts of the chat turn/);
    }
    assert.strictEqual(s.runs.asking(runId), 0);
    // Another turn's grant raises its prompt in its own run, never in this one.
    const other = await s.turn();
    const call = approve(other.c, { tool_name: 'Bash', input: { command: 'ls' } });
    await until(() => s.runs.asking(other.runId) === 1, 'the other turn\'s prompt');
    assert.strictEqual(s.runs.asking(runId), 0);
    s.runs.stop(other.runId);
    await call;
    // Bad arguments are refused before anything is asked.
    const bad = await approve(c, { tool_name: '', input: {} });
    assert.strictEqual(bad.result.isError, true);
    assert.strictEqual(s.runs.asking(runId), 0);
  } finally { await s.close(); }
});

test('Bypass permissions: by default nothing is asked, the call is allowed at once', async () => {
  const s = await setup({ mode: 'bypassPermissions', autoAllowMs: 0 });
  try {
    const t = await s.turn();
    const events = s.watch(t.runId);
    await until(() => events.find(e => e.type === 'init'), 'the init event');
    const a = answerOf(await approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } }));
    assert.strictEqual(a.behavior, 'allow');
    assert.strictEqual(events.find(e => e.type === 'permission').autoAt, undefined);
    assert.strictEqual(events.find(e => e.type === 'permission_result').auto, true);
    assert.strictEqual(s.runs.asking(t.runId), 0);
    assert.ok(!s.uiEvents.some(e => e.type === 'permission'), 'no "asks permission" toast for a prompt nobody has to answer');
  } finally { await s.close(); }
});

test('switching to Bypass permissions while a turn runs allows what is waiting and what comes', async () => {
  const s = await setup({ mode: 'acceptEdits', autoAllowMs: 0 });
  try {
    const t = await s.turn();
    const events = s.watch(t.runId);
    await until(() => events.find(e => e.type === 'init'), 'the init event');
    const call = approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } });
    await until(() => events.find(e => e.type === 'permission'), 'the prompt');
    assert.strictEqual(s.runs.asking(t.runId), 1);
    assert.ok(s.runs.setMode(t.runId, 'bypassPermissions'));
    assert.strictEqual(answerOf(await call).behavior, 'allow');
    assert.strictEqual(answerOf(await approve(t.c, { tool_name: 'Bash', input: { command: 'pwd' } })).behavior, 'allow');
    assert.strictEqual(s.runs.asking(t.runId), 0);
  } finally { await s.close(); }
});

test('"Allow all this turn" allows the prompts waiting and the ones that come, for this turn only', async () => {
  const s = await setup({ mode: 'default', autoAllowMs: 0 });
  try {
    const t = await s.turn();
    const events = s.watch(t.runId);
    await until(() => events.find(e => e.type === 'init'), 'the init event');
    const first = approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } });
    const second = approve(t.c, { tool_name: 'Bash', input: { command: 'pwd' } });
    const asks = await until(() => { const a = events.filter(e => e.type === 'permission'); return a.length === 2 && a; }, 'both prompts');
    assert.ok(s.runs.answer(t.runId, asks[0].id, { allow: true, turn: true }));
    assert.strictEqual(answerOf(await first).behavior, 'allow');
    assert.strictEqual(answerOf(await second).behavior, 'allow');
    assert.strictEqual(answerOf(await approve(t.c, { tool_name: 'Bash', input: { command: 'whoami' } })).behavior, 'allow');
    assert.strictEqual(events.filter(e => e.type === 'permission_result' && e.turn).length, 3);
    assert.strictEqual(s.runs.asking(t.runId), 0);
    // The next turn asks again.
    const next = await s.turn();
    const ev2 = s.watch(next.runId);
    const call = approve(next.c, { tool_name: 'Bash', input: { command: 'ls' } });
    await until(() => ev2.find(e => e.type === 'permission'), 'the next turn\'s prompt');
    assert.strictEqual(s.runs.asking(next.runId), 1);
    s.runs.stop(next.runId);
    await call;
  } finally { await s.close(); }
});

test('Bypass permissions: a prompt is allowed by itself after the wait, unless denied or held; questions wait', async () => {
  const s = await setup({ mode: 'bypassPermissions' });
  try {
    const t = await s.turn();
    const events = s.watch(t.runId);
    await until(() => events.find(e => e.type === 'init'), 'the init event');
    // Nobody answers: allowed, and the outcome says it was automatic.
    let a = answerOf(await approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } }));
    assert.strictEqual(a.behavior, 'allow');
    assert.ok(events.find(e => e.type === 'permission').autoAt > Date.now() - 5000);
    assert.strictEqual(events.find(e => e.type === 'permission_result').auto, true);
    // Denied in time.
    let call = approve(t.c, { tool_name: 'Bash', input: { command: 'rm x' } });
    let ask = await until(() => events.filter(e => e.type === 'permission')[1], 'the second prompt');
    assert.ok(s.runs.answer(t.runId, ask.id, { allow: false }));
    assert.strictEqual(answerOf(await call).behavior, 'deny');
    // Held: it waits past the deadline, then takes the user's answer.
    call = approve(t.c, { tool_name: 'Bash', input: { command: 'rm y' } });
    ask = await until(() => events.filter(e => e.type === 'permission')[2], 'the third prompt');
    assert.ok(s.runs.hold(t.runId, ask.id));
    await tick(300);
    assert.strictEqual(s.runs.asking(t.runId), 1);
    assert.ok(events.some(e => e.type === 'permission_hold' && e.id === ask.id));
    assert.ok(s.runs.answer(t.runId, ask.id, { allow: true }));
    assert.strictEqual(events.filter(e => e.type === 'permission_result')[2].auto, undefined);
    await call;
    // A question is never answered by itself.
    approve(t.c, { tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] } });
    ask = await until(() => events.filter(e => e.type === 'permission')[3], 'the question');
    assert.strictEqual(ask.autoAt, undefined);
    await tick(300);
    assert.strictEqual(s.runs.asking(t.runId), 1);
    assert.ok(!s.runs.hold(t.runId, 'nope'));
  } finally { await s.close(); }
});

test('other modes wait for the answer as long as it takes', async () => {
  const s = await setup({ mode: 'acceptEdits' });
  try {
    const t = await s.turn();
    const events = s.watch(t.runId);
    await until(() => events.find(e => e.type === 'init'), 'the init event');
    approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } });
    const ask = await until(() => events.find(e => e.type === 'permission'), 'the prompt');
    assert.strictEqual(ask.autoAt, undefined);
    await tick(300);
    assert.strictEqual(s.runs.asking(t.runId), 1);
  } finally { await s.close(); }
});

test('stopping the turn, the run ending and a lost connection deny what is waiting; a late window sees card and outcome', async () => {
  const s = await setup();
  try {
    // Stop.
    let t = await s.turn();
    let call = approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } });
    await until(() => s.runs.asking(t.runId) === 1, 'the prompt');
    // A window attaching now replays the waiting prompt.
    const late = s.watch(t.runId);
    assert.deepStrictEqual(late.map(e => e.type), ['permission', 'replayed']);
    s.runs.stop(t.runId);
    let a = answerOf(await call);
    assert.strictEqual(a.behavior, 'deny');
    assert.match(a.message, /stopped the turn/);
    assert.strictEqual(s.runs.asking(t.runId), 0);
    assert.strictEqual(s.runs.answer(t.runId, late[0].id, { allow: true }), false);
    // One attaching after the answer replays the prompt and its outcome.
    const after = s.watch(t.runId).filter(e => e.type.startsWith('permission'));
    assert.deepStrictEqual(after.map(e => [e.type, e.behavior]), [['permission', undefined], ['permission_result', 'deny']]);
    // A prompt for a run that has ended is denied at once.
    await s.runs.wait(t.runId);
    a = answerOf(await approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } }));
    assert.match(a.message, /turn ended/);

    // The run ends by itself (the CLI exits) while a prompt waits.
    t = await s.turn();
    const runId = t.runId;
    call = approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } });
    await until(() => s.runs.asking(runId) === 1, 'the prompt');
    const events = s.watch(runId);
    s.runs.stopAll(); // SIGTERM: not a user stop
    assert.match(answerOf(await call).message, /turn ended/);
    const types = events.map(e => e.type);
    assert.ok(types.indexOf('permission_result') < types.indexOf('end'));

    // The CLI's connection goes away (the bridge died): nothing is left waiting in the run.
    t = await s.turn();
    const ev3 = s.watch(t.runId);
    approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } });
    await until(() => s.runs.asking(t.runId) === 1, 'the prompt');
    t.c.close();
    const res = await until(() => ev3.find(e => e.type === 'permission_result'), 'the denial');
    assert.strictEqual(res.behavior, 'deny');
    assert.match(res.message, /connection to Prompter was lost/);
    assert.strictEqual(s.runs.asking(t.runId), 0);

    // Quitting Prompter (detachAll).
    t = await s.turn();
    call = approve(t.c, { tool_name: 'Bash', input: { command: 'ls' } });
    await until(() => s.runs.asking(t.runId) === 1, 'the prompt');
    s.runs.detachAll();
    assert.match(answerOf(await call).message, /Prompter was closed/);
  } finally { await s.close(); }
});

test('the answer route takes only a waiting prompt of that run, and never a rule from the request', async () => {
  const s = await setup();
  try {
    const provider = { id: 'p', displayName: 'P', capabilities: {}, isValidSessionId: () => true, findSession: () => null, listSessions: () => [{ id: 'sess-1', mtime: 1 }] };
    const activeBySession = new Map();
    const route = createRouter({
      providers: { default: () => provider, list: [provider] },
      store: { state: { pins: [], tops: [], archived: [], pinnedAt: {}, topAt: {}, prefs: {} }, save() {} },
      runs: s.runs, terms: {}, activeBySession, dataDir: os.tmpdir(), platformHooks: {}, app: { name: 'Prompter', version: 'test' },
    });
    const call = async (method, url, body) => {
      const req = { method, headers: {}, on(ev, fn) { if (ev === 'data' && body) fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
      const res = { status: 0, body: '', writeHead(code) { this.status = code; }, end(x) { this.body = x || ''; } };
      await route(req, res, new URL(url, 'http://localhost'));
      return { status: res.status, json: res.body ? JSON.parse(res.body) : null };
    };
    const a = await s.turn(), b = await s.turn();
    const events = s.watch(a.runId);
    const pending = approve(a.c, { tool_name: 'Edit', input: { file_path: '/x' } });
    const ask = await until(() => events.find(e => e.type === 'permission'), 'the prompt');
    const url = `/api/run/${a.runId}/permission`;

    // The sidebar's marker.
    activeBySession.set('sess-1', a.runId);
    assert.strictEqual((await call('GET', '/api/sessions')).json[0].asking, true);

    assert.strictEqual((await call('POST', url, { allow: true })).status, 400);
    assert.strictEqual((await call('POST', url, { id: ask.id })).status, 400);
    assert.strictEqual((await call('POST', url, { id: ask.id, allow: 'yes' })).status, 400);
    assert.strictEqual((await call('POST', url, { id: '../../etc', allow: true })).status, 400);
    assert.strictEqual((await call('POST', url, { id: ask.id, allow: false, message: { a: 1 } })).status, 400);
    // An id nobody asked, the right id through another run, an unknown run: nothing to answer.
    assert.strictEqual((await call('POST', url, { id: '00000000-0000-4000-8000-000000000000', allow: true })).status, 404);
    assert.strictEqual((await call('POST', `/api/run/${b.runId}/permission`, { id: ask.id, allow: true })).status, 404);
    assert.strictEqual((await call('POST', '/api/run/11111111-1111-4111-8111-111111111111/permission', { id: ask.id, allow: true })).status, 404);
    assert.strictEqual(s.runs.asking(a.runId), 1);

    // Allowed, with a rule smuggled into the request: the CLI gets none (Edit has no rule).
    assert.strictEqual((await call('POST', url, { id: ask.id, allow: true, always: true, rule: 'Bash', updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions' }] })).status, 200);
    assert.deepStrictEqual(answerOf(await pending), { behavior: 'allow', updatedInput: { file_path: '/x' } });
    assert.strictEqual((await call('POST', url, { id: ask.id, allow: true })).status, 404);
    assert.strictEqual((await call('GET', '/api/sessions')).json[0].asking, false);

    // A denial's reason is one line of at most 500 characters.
    const second = approve(a.c, { tool_name: 'Bash', input: { command: 'ls' } });
    const ask2 = await until(() => events.filter(e => e.type === 'permission')[1], 'the second prompt');
    assert.strictEqual((await call('POST', url, { id: ask2.id, allow: false, message: ' use\nthe staging box ' + 'x'.repeat(600) })).status, 200);
    const m = answerOf(await second).message;
    assert.ok(m.startsWith('The user denied this action and said: use the staging box x'));
    assert.ok(m.length < 560 && !m.includes('\n'));
  } finally { await s.close(); }
});

test('Claude turns name the approve tool only with the built-in server; delegated agents get it and nothing else', async () => {
  const servers = { prompter: { type: 'stdio', command: process.execPath, args: ['--mcp'], env: { PROMPTER_MCP_SOCKET: '/s', PROMPTER_MCP_TOKEN: 't' } } };
  const quiet = { thinkingSummaries: false, subagentText: false, permissionMode: 'default' };
  let built = await turnArgs(quiet, { mcpServers: servers, permissionPromptTool: 'mcp__prompter__approve' });
  removeTempFiles(built.tempFiles);
  const i = built.args.indexOf('--permission-prompt-tool');
  assert.strictEqual(built.args[i + 1], 'mcp__prompter__approve');
  assert.ok(built.args.includes('--permission-mode'));
  built = await turnArgs(quiet, { permissionPromptTool: 'mcp__prompter__approve' });
  assert.ok(!built.args.includes('--permission-prompt-tool'));
  built = await turnArgs(quiet, {});
  assert.ok(!built.args.includes('--permission-prompt-tool'));
  await assert.rejects(turnArgs(quiet, { mcpServers: servers, permissionPromptTool: '--dangerously-skip-permissions' }), /bad permission prompt tool/);

  // routes.js: the tool's name and the run binding go to providers with the capability, for
  // turns that got a grant; agent_run's delegates start without one.
  const seen = [], bound = [], granted = [];
  const mk = caps => ({
    id: 'p', displayName: 'P', capabilities: caps, isValidSessionId: () => true, findSession: () => null, defaultPermissionMode: 'acceptEdits',
    buildTurn: async (body, extras) => { seen.push(extras); return { command: {}, displayArgs: [], cleanup: () => {} }; },
  });
  let provider = mk({ mcp: true, permissionPrompts: true });
  const route = createRouter({
    providers: { default: () => provider, list: [provider], enabled: () => [provider] },
    store: { state: { pins: [], archived: [], prefs: {} }, save() {} },
    runs: { start: () => 'run-1', wait: async () => ({ events: [], sessionId: null }) }, terms: {}, activeBySession: new Map(), dataDir: os.tmpdir(), platformHooks: {},
    app: { name: 'Prompter', version: 'test' },
    mcp: { grant: c => { granted.push(c.only || null); return { servers, revoke() {}, approveTool: 'mcp__prompter__approve', bind: id => bound.push(id) }; } },
  });
  const send = async body => {
    const req = { method: 'POST', headers: {}, on(ev, fn) { if (ev === 'data') fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    await route(req, { writeHead() {}, end() {} }, new URL('/api/send', 'http://localhost'));
  };
  await send({ text: 'hi', permissionPromptTool: 'mcp__evil__approve' });
  assert.strictEqual(seen[0].permissionPromptTool, 'mcp__prompter__approve');
  assert.deepStrictEqual(bound, ['run-1']);
  await route.agents.run({ provider: 'p', prompt: 'review', cwd: os.tmpdir() });
  // A delegated agent can ask too, with a grant for the approve tool only; and it has no shell.
  assert.deepStrictEqual([seen[1].permissionPromptTool, seen[1].noShell, Object.keys(seen[1].mcpServers)], ['mcp__prompter__approve', true, ['prompter']]);
  assert.deepStrictEqual(granted, [null, ['approve']]);
  assert.deepStrictEqual(bound, ['run-1', 'run-1']);
  provider = mk({ mcp: true });
  await send({ text: 'hi' });
  assert.strictEqual(seen[2].permissionPromptTool, undefined);
  assert.deepStrictEqual(Object.keys(seen[2].mcpServers), ['prompter']);
  // One whose CLI cannot hand its prompts to a tool gets no built-in tools at all as a delegate.
  await route.agents.run({ provider: 'p', prompt: 'review', cwd: os.tmpdir() });
  assert.deepStrictEqual(seen[3], { noShell: true });
  assert.deepStrictEqual(bound, ['run-1', 'run-1']);
});

test('agent_run delegates edit in their provider\'s edit mode, or with full access when Settings allows it', async () => {
  const { createRouter } = require('../src/server/routes');
  const modes = [];
  const prefs = {};
  const provider = {
    id: 'p', displayName: 'P', capabilities: {}, isValidSessionId: () => true, findSession: () => null, defaultPermissionMode: 'acceptEdits',
    permissionModes: [{ id: 'plan' }, { id: 'acceptEdits' }, { id: 'bypassPermissions' }],
    buildTurn: async body => { modes.push(body.permissionMode); return { command: {}, displayArgs: [], cleanup: () => {} }; },
  };
  const route = createRouter({
    providers: { default: () => provider, list: [provider], enabled: () => [provider] },
    store: { state: { pins: [], archived: [], prefs }, save() {} },
    runs: { start: () => 'run-1', wait: async () => ({ events: [], sessionId: null }) }, terms: {}, activeBySession: new Map(), dataDir: os.tmpdir(), platformHooks: {},
    app: { name: 'Prompter', version: 'test' },
  });
  const run = readOnly => route.agents.run({ provider: 'p', prompt: 'x', cwd: os.tmpdir(), readOnly });
  await run(false); await run(true);
  prefs.agentFullAccess = true;
  await run(false); await run(true);
  // A provider without a full access mode keeps its edit mode.
  provider.permissionModes = ['plan', 'acceptEdits'];
  await run(false);
  assert.deepStrictEqual(modes, ['acceptEdits', 'plan', 'bypassPermissions', 'plan', 'acceptEdits']);
});

test('a question from the agent is asked as a question, and the answers go back in its input', async () => {
  const { questionsOf, questionResult } = require('../src/server/mcp/permissionTools');
  const input = { questions: [
    { question: 'Which refresh rate?', header: 'Next step', multiSelect: false, options: [{ label: '120 Hz', description: 'Stable' }, { label: '240 Hz', description: 'May flicker' }] },
    { question: 'Which screens?', header: 'Screens', multiSelect: true, options: [{ label: 'Left', description: '' }, { label: 'Right', description: '' }] },
  ] };
  assert.strictEqual(questionsOf('Bash', input), null);
  assert.strictEqual(questionsOf('AskUserQuestion', { questions: [] }), null);
  assert.strictEqual(questionsOf('AskUserQuestion', { questions: [{ header: 'x' }] }), null);
  assert.strictEqual(questionsOf('AskUserQuestion', input).length, 2);
  // Only answers to questions that were asked are passed on; an incomplete set is not an answer.
  assert.deepStrictEqual(questionResult(input, input.questions, { allow: true, answers: { 'Which refresh rate?': ' 120 Hz ', 'Which screens?': 'Left, Right', 'Injected?': 'x' } }),
    { behavior: 'allow', updatedInput: { ...input, answers: { 'Which refresh rate?': '120 Hz', 'Which screens?': 'Left, Right' } } });
  assert.strictEqual(questionResult(input, input.questions, { allow: true, answers: { 'Which refresh rate?': '120 Hz' } }).behavior, 'deny');
  assert.match(questionResult(input, input.questions, { allow: false, skipped: true, message: 'The user denied this action.' }).message, /skipped your questions/);
  assert.match(questionResult(input, input.questions, { allow: false, message: 'The user denied this action and said: neither, wait' }).message, /said instead: neither, wait$/);
  assert.match(questionResult(input, input.questions, { allow: false, message: 'Denied: the user stopped the turn before answering the permission prompt.' }).message, /^Denied: the user stopped/);

  const s = await setup();
  try {
    const { runId, c } = await s.turn();
    const events = s.watch(runId);
    let call = approve(c, { tool_name: 'AskUserQuestion', input, tool_use_id: 'toolu_q' });
    let ask = await until(() => events.find(e => e.type === 'permission'), 'the question');
    assert.strictEqual(ask.kind, 'question');
    assert.strictEqual(ask.rule, null);
    assert.strictEqual(s.uiEvents.at(-1).kind, 'question');
    const answers = { 'Which refresh rate?': '240 Hz', 'Which screens?': 'Left' };
    s.runs.answer(runId, ask.id, { allow: true, always: true, answers });
    assert.deepStrictEqual(answerOf(await call), { behavior: 'allow', updatedInput: { ...input, answers } });
    assert.deepStrictEqual(noAt(events.find(e => e.type === 'permission_result')), { type: 'permission_result', id: ask.id, behavior: 'allow', answers });

    // Skipped: the agent is told to carry on, not that an action was denied.
    events.length = 0;
    call = approve(c, { tool_name: 'AskUserQuestion', input, tool_use_id: 'toolu_q2' });
    ask = await until(() => events.find(e => e.type === 'permission'), 'the second question');
    s.runs.answer(runId, ask.id, { allow: false });
    const r = answerOf(await call);
    assert.strictEqual(r.behavior, 'deny');
    assert.match(r.message, /skipped your questions/);
    assert.strictEqual(events.find(e => e.type === 'permission_result').skipped, true);
  } finally { await s.close(); }
});
