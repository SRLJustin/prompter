'use strict';
// Not a test file: `node --test` picks up every .js file under test/ and runs it; this one exits then.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
// A stand-in for `codex app-server` (JSON-RPC lines on stdio, no "jsonrpc" member), playing one
// scripted turn the way the CLI's protocol describes it (codex-rs/app-server-protocol v2). Used by
// test/bridges.test.js. FAKE_MODE=approve: the command waits for an approval first.
// Every message it received is logged as JSON lines to the file FAKE_LOG names, for the test to check.
const log = x => { if (process.env.FAKE_LOG) require('fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(x) + '\n'); };

const out = m => process.stdout.write(JSON.stringify(m) + '\n');
const note = (method, params) => out({ method, params, emittedAtMs: Date.now() });
const wait = ms => new Promise(r => setTimeout(r, ms));
const T = 'th-0199', TURN = 'turn-1';
let reqId = 1000, active = false, stopped = false;
const answers = new Map();
function ask(method, params) { const id = reqId++; out({ id, method, params }); return new Promise(r => answers.set(id, r)); }

async function playTurn(text) {
  active = true;
  const base = { threadId: T, turnId: TURN };
  note('turn/started', { threadId: T, turn: { id: TURN, status: 'inProgress', items: [] } });
  note('item/started', { ...base, item: { type: 'reasoning', id: 'r1', summary: [], content: [] } });
  note('item/reasoning/summaryTextDelta', { ...base, itemId: 'r1', delta: 'Looking ', summaryIndex: 0 });
  note('item/reasoning/summaryTextDelta', { ...base, itemId: 'r1', delta: 'around.', summaryIndex: 0 });
  note('item/completed', { ...base, item: { type: 'reasoning', id: 'r1', summary: ['Looking around.'], content: [] } });
  const cmd = { type: 'commandExecution', id: 'c1', command: "/bin/zsh -lc 'ls -la'", cwd: '/tmp', processId: null, source: 'agent', status: 'inProgress', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null };
  note('item/started', { ...base, item: cmd });
  if (process.env.FAKE_MODE === 'approve') {
    const r = await ask('item/commandExecution/requestApproval', { kind: 'command', ...base, itemId: 'c1', startedAtMs: Date.now(), command: "/bin/zsh -lc 'ls -la'", cwd: '/tmp', reason: 'needs a look' });
    log({ approval: r });
  }
  await wait(60);
  note('item/commandExecution/outputDelta', { ...base, itemId: 'c1', delta: 'a.txt\n' });
  await wait(60);
  note('item/commandExecution/outputDelta', { ...base, itemId: 'c1', delta: 'b.txt\n' });
  await wait(Number(process.env.FAKE_LONG) || 150); // room for a message sent into the turn (turn/steer), or a stop
  if (stopped) return;
  note('item/completed', { ...base, item: { ...cmd, status: 'completed', aggregatedOutput: 'a.txt\nb.txt\n', exitCode: 0, durationMs: 120 } });
  const change = { type: 'fileChange', id: 'f1', changes: [{ path: '/tmp/a.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1,2 +1,2 @@\n keep\n-old\n+new\n' }], status: 'inProgress' };
  note('item/started', { ...base, item: change });
  note('item/completed', { ...base, item: { ...change, status: 'completed' } });
  note('turn/plan/updated', { ...base, explanation: null, plan: [{ step: 'Look', status: 'completed' }, { step: 'Fix', status: 'inProgress' }] });
  note('thread/tokenUsage/updated', { ...base, tokenUsage: { total: {}, last: { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 1000, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 50 }, modelContextWindow: 272000 } });
  note('item/started', { ...base, item: { type: 'agentMessage', id: 'm1', text: '', phase: null } });
  note('item/agentMessage/delta', { ...base, itemId: 'm1', delta: 'Done: ' });
  note('item/agentMessage/delta', { ...base, itemId: 'm1', delta: text });
  note('item/completed', { ...base, item: { type: 'agentMessage', id: 'm1', text: 'Done: ' + text, phase: 'final_answer' } });
  active = false;
  note('turn/completed', { threadId: T, turn: { id: TURN, status: 'completed', items: [], error: null, durationMs: 400 } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    log({ got: m });
    if (m.id != null && !m.method) { const r = answers.get(m.id); if (r) { answers.delete(m.id); r(m.result); } continue; }
    if (m.jsonrpc) { out({ id: m.id, error: { code: -32600, message: 'unexpected jsonrpc member' } }); continue; }
    switch (m.method) {
      case 'initialize': out({ id: m.id, result: { userAgent: 'codex_cli_rs/0.174.0', codexHome: '/tmp/.codex', platformFamily: 'unix', platformOs: 'macos' } }); break;
      case 'initialized': break;
      case 'thread/start': case 'thread/resume':
        out({ id: m.id, result: { thread: { id: m.params.threadId || T, turns: [] }, model: m.params.model || 'gpt-5.5', modelProvider: 'openai', cwd: m.params.cwd, approvalPolicy: m.params.approvalPolicy, sandbox: { type: 'workspaceWrite' }, reasoningEffort: null } });
        break;
      case 'turn/start':
        out({ id: m.id, result: { turn: { id: TURN, status: 'inProgress', items: [] } } });
        playTurn(m.params.input[0].text);
        break;
      case 'thread/compact/start':
        // Answers {} at once; the compaction then runs as a turn of its own (app-server README).
        out({ id: m.id, result: {} });
        (async () => {
          note('turn/started', { threadId: T, turn: { id: 'turn-c', status: 'inProgress', items: [] } });
          note('item/started', { threadId: T, turnId: 'turn-c', item: { type: 'contextCompaction', id: 'cc1' } });
          await wait(30);
          note('item/completed', { threadId: T, turnId: 'turn-c', item: { type: 'contextCompaction', id: 'cc1' } });
          note('thread/compacted', { threadId: T, turnId: 'turn-c' });
          note('turn/completed', { threadId: T, turn: { id: 'turn-c', status: 'completed', items: [], error: null, durationMs: 30 } });
        })();
        break;
      case 'account/rateLimits/read':
        out({ id: m.id, result: { rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1797000000 }, secondary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: 1797300000 }, credits: { hasCredits: true, unlimited: false, balance: '7.50' }, planType: 'plus' }, rateLimitsByLimitId: null } });
        break;
      case 'turn/steer':
        if (!active) out({ id: m.id, error: { code: -32600, message: 'no active turn to steer' } });
        else out({ id: m.id, result: { turnId: TURN } });
        break;
      case 'turn/interrupt':
        // The CLI answers once the turn has ended, which it reports as interrupted.
        stopped = true; active = false;
        note('item/completed', { threadId: T, turnId: TURN, item: { type: 'commandExecution', id: 'c1', command: "/bin/zsh -lc 'ls -la'", status: 'failed', aggregatedOutput: 'a.txt\n', exitCode: null } });
        note('turn/completed', { threadId: T, turn: { id: TURN, status: 'interrupted', items: [], error: null } });
        out({ id: m.id, result: {} });
        break;
      default: out({ id: m.id, error: { code: -32601, message: 'unknown ' + m.method } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
