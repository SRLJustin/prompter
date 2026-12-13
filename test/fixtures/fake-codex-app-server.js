'use strict';
// Not a test file: `node --test` picks up every .js file under test/ and runs it; this one exits then.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
// A stand-in for `codex app-server` (JSON-RPC lines on stdio, no "jsonrpc" member), playing one
// scripted turn the way the CLI's protocol describes it (codex-rs/app-server-protocol v2). Used by
// test/bridges.test.js and test/codex.test.js. FAKE_MODE=approve: the command waits for an approval
// first; question: the agent asks the user something (item/tool/requestUserInput); subagent: the
// turn spawns a sub-agent, whose thread reports on the same connection. Besides turns it answers
// what the provider asks a short-lived app-server: model/list, skills/list, thread/name/set (kept
// in $CODEX_HOME/session_index.jsonl, as the CLI does), thread/fork, review/start, and a turn on
// an ephemeral thread (the title request), account/read, thread/inject_items, a prediction fork
// (thread/fork experimentalPredictionMode, then a turn on it: the suggested next message) and
// input for a sub-agent's own thread (turn/steer, turn/start; FAKE_KID_INPUT=refuse: the v2
// multi-agent runtime's refusal). Experimental fields are refused without the opt-in, as the CLI does.
// As recorded from CLI 0.177: FAKE_MODE=script (a code-mode script around the command: the raw
// exec call, the command's own item, the raw output), asyncq (a question asked without waiting:
// an agentMessage with `questions`), a plan-mode turn (turn/start collaborationMode "plan": a plan
// item and nothing else), FAKE_AMEND (an approval that offers the CLI's own rule for the command),
// and a review that starts under another turn id than it ends with and repeats itself as a message.
// Every message it received is logged as JSON lines to the file FAKE_LOG names, for the test to check.
const log = x => { if (process.env.FAKE_LOG) require('fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(x) + '\n'); };

const out = m => process.stdout.write(JSON.stringify(m) + '\n');
const note = (method, params) => out({ method, params, emittedAtMs: Date.now() });
const wait = ms => new Promise(r => setTimeout(r, ms));
let T = 'th-0199'; // the thread in use (a resumed one keeps its id)
const TURN = 'turn-1', KID = 'th-kid1', FORK = '0199f0f0-0000-7000-8000-00000000f0f0';
const ephemeral = new Set();
const PRED = 'th-pred';
let experimental = false;
const thread = (id, extra) => ({ id, sessionId: id, forkedFromId: null, parentThreadId: null, preview: '', ephemeral: false, modelProvider: 'openai', model: null, createdAt: 0, updatedAt: 0, status: { type: 'idle' }, path: null, cwd: '/tmp', cliVersion: '0.174.0', source: 'appServer', agentNickname: null, agentRole: null, name: null, turns: [], ...extra });
let reqId = 1000, active = false, stopped = false, planned = 0;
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
  if (process.env.FAKE_MODE === 'exec') {
    const raw = item => note('rawResponseItem/completed', { ...base, item });
    raw({ type: 'custom_tool_call', call_id: 'raw1', name: 'exec', input: 'await eval(load("sh"))("ls")' });
    raw({ type: 'function_call', call_id: 'raw2', name: 'exec_command', arguments: '{"cmd":"pwd"}' });
    raw({ type: 'function_call_output', call_id: 'raw2', output: '/tmp' });
    raw({ type: 'custom_tool_call_output', call_id: 'raw1', output: 'Script completed\nWall time 0.1 seconds\nOutput:\na.txt' });
  }
  const script = process.env.FAKE_MODE === 'script';
  if (script) note('rawResponseItem/completed', { ...base, item: { type: 'custom_tool_call', call_id: 'scr1', name: 'exec', input: 'text(await tools.exec_command({cmd:"ls -la"}))\n' } });
  const cmd = { type: 'commandExecution', id: 'c1', command: "/bin/zsh -lc 'ls -la'", cwd: '/tmp', processId: null, source: 'agent', status: 'inProgress', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null };
  note('item/started', { ...base, item: cmd });
  if (process.env.FAKE_MODE === 'question') {
    const r = await ask('item/tool/requestUserInput', { ...base, itemId: 'q1', isBlocking: true, questions: [
      { id: 'scope', header: 'Scope', question: 'Which files?', isOther: true, isSecret: false, options: [{ label: 'All', description: 'Every file' }, { label: 'Changed', description: 'Only what changed' }] },
      { id: 'why', header: 'Why', question: 'Which files?', isOther: true, isSecret: false, options: null },
      { id: 'token', header: 'Token', question: 'API token?', isOther: false, isSecret: true, options: null },
    ] });
    log({ answered: r });
  }
  if (process.env.FAKE_MODE === 'subagent') {
    // The spawn, then the new thread and what it does: all on this connection, under its own thread id.
    const kid = { threadId: KID, turnId: 'kt1' };
    const spawn = { type: 'collabAgentToolCall', id: 'col1', tool: 'spawnAgent', status: 'inProgress', senderThreadId: T, receiverThreadIds: [], prompt: 'Check the tests\nAll of them', model: 'gpt-6-luna', reasoningEffort: null, agentsStates: {} };
    note('item/started', { ...base, item: spawn });
    note('thread/started', { thread: thread(KID, { parentThreadId: T, agentNickname: 'scout', agentRole: 'explorer', model: 'gpt-6-luna' }) });
    note('turn/started', { threadId: KID, turn: { id: 'kt1', status: 'inProgress', items: [] } });
    // Its first step comes before the spawn's own item says which thread it started.
    const kc = { type: 'commandExecution', id: 'k-c1', command: "/bin/zsh -lc 'npm test'", cwd: '/tmp', processId: null, source: 'agent', status: 'inProgress', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null };
    note('item/started', { ...kid, item: kc });
    note('item/completed', { ...base, item: { ...spawn, status: 'completed', receiverThreadIds: [KID], agentsStates: { [KID]: { status: 'running', message: null } } } });
    note('item/commandExecution/outputDelta', { ...kid, itemId: 'k-c1', delta: 'ok\n' });
    note('item/completed', { ...kid, item: { ...kc, status: 'completed', aggregatedOutput: 'ok\n', exitCode: 0, durationMs: 5 } });
    note('thread/tokenUsage/updated', { ...kid, tokenUsage: { total: { totalTokens: 900, inputTokens: 800, cachedInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 }, last: { totalTokens: 900, inputTokens: 800, cachedInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 }, modelContextWindow: 272000 } });
    note('item/agentMessage/delta', { ...kid, itemId: 'k-m1', delta: 'All ' });
    note('item/completed', { ...kid, item: { type: 'agentMessage', id: 'k-m1', text: 'All tests pass.', phase: 'final_answer' } });
    await wait(40);
    note('turn/completed', { threadId: KID, turn: { id: 'kt1', status: 'completed', items: [], error: null, durationMs: 40 } });
    const waitItem = { type: 'collabAgentToolCall', id: 'col2', tool: 'wait', status: 'inProgress', senderThreadId: T, receiverThreadIds: [KID], prompt: null, model: null, reasoningEffort: null, agentsStates: {} };
    note('item/started', { ...base, item: waitItem });
    note('item/completed', { ...base, item: { ...waitItem, status: 'completed', agentsStates: { [KID]: { status: 'completed', message: 'All tests pass.' } } } });
  }
  if (process.env.FAKE_MODE === 'asyncq') note('item/completed', { ...base, item: { type: 'agentMessage', id: 'aq1', text: 'Which colour?\n- Red\n- Blue', phase: 'final_answer', delivery: 'async', questions: [{ title: 'Which colour?', options: ['Red', 'Blue'] }] } });
  if (process.env.FAKE_MODE === 'approve') {
    const amend = process.env.FAKE_AMEND ? { proposedExecpolicyAmendment: ['ls', '-la'], availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['ls', '-la'] } }, 'cancel'] } : {};
    const r = await ask('item/commandExecution/requestApproval', { kind: 'command', ...base, itemId: 'c1', startedAtMs: Date.now(), command: "/bin/zsh -lc 'ls -la'", cwd: '/tmp', reason: 'needs a look', ...amend });
    log({ approval: r });
  }
  await wait(60);
  note('item/commandExecution/outputDelta', { ...base, itemId: 'c1', delta: 'a.txt\n' });
  await wait(60);
  note('item/commandExecution/outputDelta', { ...base, itemId: 'c1', delta: 'b.txt\n' });
  await wait(Number(process.env.FAKE_LONG) || 150); // room for a message sent into the turn (turn/steer), or a stop
  if (stopped) return;
  note('item/completed', { ...base, item: { ...cmd, status: 'completed', aggregatedOutput: 'a.txt\nb.txt\n', exitCode: 0, durationMs: 120 } });
  if (script) note('rawResponseItem/completed', { ...base, item: { type: 'custom_tool_call_output', call_id: 'scr1', output: [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text: '{"chunk_id":"1","exit_code":0,"output":"a.txt\\nb.txt\\n"}' }] } });
  const change = { type: 'fileChange', id: 'f1', changes: [{ path: '/tmp/a.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1,2 +1,2 @@\n keep\n-old\n+new\n' }], status: 'inProgress' };
  note('item/started', { ...base, item: change });
  note('item/completed', { ...base, item: { ...change, status: 'completed' } });
  note('turn/plan/updated', { ...base, explanation: null, plan: [{ step: 'Look', status: 'completed' }, { step: 'Fix', status: 'inProgress' }] });
  note('thread/tokenUsage/updated', { ...base, tokenUsage: { total: {}, last: { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 1000, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 50 }, modelContextWindow: 272000 } });
  note('item/started', { ...base, item: { type: 'agentMessage', id: 'm1', text: '', phase: null } });
  note('item/agentMessage/delta', { ...base, itemId: 'm1', delta: 'Done: ' });
  note('item/agentMessage/delta', { ...base, itemId: 'm1', delta: text });
  note('item/completed', { ...base, item: { type: 'agentMessage', id: 'm1', text: 'Done: ' + text, phase: 'final_answer' } });
  if (process.env.FAKE_MODE === 'activity') {
    // The newer multi-agent tools: no collab item, the sub-agent is announced by its activity
    // (ThreadItem::SubAgentActivity), and here it works on after the reply has ended.
    note('item/completed', { ...base, item: { type: 'subAgentActivity', id: 'act1', kind: 'started', agentThreadId: KID, agentPath: '/root/checker', model: 'gpt-6-luna', reasoningEffort: null } });
    note('turn/started', { threadId: KID, turn: { id: 'kt1', status: 'inProgress', items: [] } });
    setTimeout(() => {
      note('item/completed', { threadId: KID, turnId: 'kt1', item: { type: 'agentMessage', id: 'k-m1', text: 'Checked.', phase: 'final_answer' } });
      note('turn/completed', { threadId: KID, turn: { id: 'kt1', status: 'completed', items: [], error: null, durationMs: 300 } });
      note('item/completed', { ...base, item: { type: 'subAgentActivity', id: 'act2', kind: 'completed', agentThreadId: KID, agentPath: '/root/checker', model: null, reasoningEffort: null } });
    }, Number(process.env.FAKE_KID_MS) || 300);
  }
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
      case 'initialize': experimental = !!(m.params.capabilities && m.params.capabilities.experimentalApi); out({ id: m.id, result: { userAgent: 'codex_cli_rs/0.174.0', codexHome: '/tmp/.codex', platformFamily: 'unix', platformOs: 'macos' } }); break;
      case 'initialized': break;
      case 'thread/start': case 'thread/resume': {
        if (process.env.FAKE_MODE === 'writer') {
          out({ id: m.id, error: { code: -32600, message: 'thread ' + m.params.threadId + ' already has an active writer' } });
          break;
        }
        // An ephemeral thread is never written to disk (ThreadStartParams.ephemeral).
        const id = m.params.threadId || (m.params.ephemeral ? 'th-eph' : T);
        if (m.params.ephemeral) ephemeral.add(id); else T = id;
        out({ id: m.id, result: { thread: thread(id, { ephemeral: !!m.params.ephemeral }), model: m.params.model || 'gpt-5.5', modelProvider: 'openai', cwd: m.params.cwd, approvalPolicy: m.params.approvalPolicy, sandbox: { type: 'workspaceWrite' }, reasoningEffort: null } });
        break;
      }
      case 'turn/start':
        if (m.params.threadId === KID && process.env.FAKE_KID_INPUT === 'refuse') { out({ id: m.id, error: { code: -32600, message: 'direct app-server input is not allowed for multi-agent v2 sub-agents' } }); break; }
        out({ id: m.id, result: { turn: { id: TURN, status: 'inProgress', items: [] } } });
        if (m.params.threadId === PRED) {
          // The prediction: one line of text on the fork, nothing else.
          note('turn/started', { threadId: PRED, turn: { id: 'turn-p', status: 'inProgress', items: [] } });
          setTimeout(() => {
            note('item/completed', { threadId: PRED, turnId: 'turn-p', item: { type: 'agentMessage', id: 'p1', text: process.env.FAKE_SUGGEST || '"run the tests"', phase: 'final_answer' } });
            note('turn/completed', { threadId: PRED, turn: { id: 'turn-p', status: 'completed', items: [], error: null, durationMs: 5 } });
          }, Number(process.env.FAKE_SUGGEST_MS) || 20);
        } else if (m.params.threadId === KID) {
          // A message for the sub-agent itself: its next turn.
          note('turn/started', { threadId: KID, turn: { id: 'kt2', status: 'inProgress', items: [] } });
          note('item/completed', { threadId: KID, turnId: 'kt2', item: { type: 'agentMessage', id: 'k-m2', text: 'Got it.', phase: 'final_answer' } });
          note('turn/completed', { threadId: KID, turn: { id: 'kt2', status: 'completed', items: [], error: null, durationMs: 5 } });
        } else if (ephemeral.has(m.params.threadId)) {
          // The title request: one short answer, nothing else.
          note('turn/started', { threadId: m.params.threadId, turn: { id: TURN, status: 'inProgress', items: [] } });
          note('item/completed', { threadId: m.params.threadId, turnId: TURN, item: { type: 'agentMessage', id: 'm1', text: process.env.FAKE_TITLE || '**Title: "Fix Utils Test".**', phase: 'final_answer' } });
          note('turn/completed', { threadId: m.params.threadId, turn: { id: TURN, status: 'completed', items: [], error: null, durationMs: 5 } });
        } else if (m.params.collaborationMode && m.params.collaborationMode.mode === 'plan') {
          // Plan mode: the thread's settings say so, and the turn ends with a plan item.
          note('thread/settings/updated', { threadId: T, threadSettings: { collaborationMode: { mode: 'plan', settings: m.params.collaborationMode.settings }, effort: 'high' } });
          note('turn/started', { threadId: T, turn: { id: TURN, status: 'inProgress', items: [] } });
          if (planned++) note('item/completed', { threadId: T, turnId: TURN, item: { type: 'agentMessage', id: 'pm2', text: 'Understood.', phase: 'final_answer' } }); // the second time it only answers
          else {
            note('item/started', { threadId: T, turnId: TURN, item: { type: 'plan', id: 'pl1', text: '' } });
            note('item/plan/delta', { threadId: T, turnId: TURN, itemId: 'pl1', delta: '1. Look' });
            note('item/completed', { threadId: T, turnId: TURN, item: { type: 'plan', id: 'pl1', text: '1. Look\n2. Fix\n' } });
          }
          note('turn/completed', { threadId: T, turn: { id: TURN, status: 'completed', items: [], error: null, durationMs: 5 } });
        } else {
          if (m.params.collaborationMode) note('thread/settings/updated', { threadId: T, threadSettings: { collaborationMode: { mode: m.params.collaborationMode.mode, settings: m.params.collaborationMode.settings } } });
          playTurn(m.params.input[0].text);
        }
        break;
      case 'review/start':
        // Runs as a turn of the thread; the review itself is the exitedReviewMode item (v2/review.rs, item.rs).
        out({ id: m.id, result: { turn: { id: 'turn-r', status: 'inProgress', items: [] }, reviewThreadId: m.params.threadId } });
        note('item/started', { threadId: T, turnId: 'turn-r', item: { type: 'enteredReviewMode', id: 'rv1', review: 'current changes' } });
        // The reviewer's own turn: another id, the first as its root; its findings are written as JSON.
        note('turn/started', { threadId: T, turn: { id: 'turn-r2', rootTurnId: 'turn-r', status: 'inProgress', items: [] } });
        note('item/started', { threadId: T, turnId: 'turn-r', item: { type: 'agentMessage', id: 'rv-json', text: '', phase: 'final_answer' } });
        note('item/agentMessage/delta', { threadId: T, turnId: 'turn-r', itemId: 'rv-json', delta: '{"findings":[]}' });
        note('item/completed', { threadId: T, turnId: 'turn-r', item: { type: 'exitedReviewMode', id: 'rv2', review: 'No issues found.' } });
        note('item/completed', { threadId: T, turnId: 'turn-r', item: { type: 'agentMessage', id: 'rv-msg', text: 'No issues found.', phase: null } });
        note('turn/completed', { threadId: T, turn: { id: 'turn-r', rootTurnId: 'turn-r', status: 'completed', items: [], error: null, durationMs: 9 } });
        break;
      case 'model/list':
        // Two pages (v2/model.rs ModelListResponse { data, nextCursor }); a hidden model is not for the picker.
        if (!m.params.cursor) out({ id: m.id, result: { nextCursor: 'p2', data: [
          { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', upgrade: null, upgradeInfo: null, availabilityNux: null, displayName: 'GPT-6.2-Sol', description: 'Fast, go-to model.', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'high', description: 'Deep' }], defaultReasoningEffort: 'low', inputModalities: ['text', 'image'], supportsPersonality: false, multiAgentVersion: 'v2', additionalSpeedTiers: [], serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }], defaultServiceTier: null, isDefault: true },
          { id: 'codex-auto-review', model: 'codex-auto-review', displayName: 'Codex Auto Review', description: '', hidden: true, supportedReasoningEfforts: [], defaultReasoningEffort: 'medium', serviceTiers: [], isDefault: false },
        ] } });
        else out({ id: m.id, result: { nextCursor: null, data: [{ id: 'gpt-7-nova', model: 'gpt-7-nova', displayName: 'GPT-7 Nova', description: 'A model newer than the seed.', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }], defaultReasoningEffort: 'medium', serviceTiers: [], isDefault: false }] } });
        break;
      case 'skills/list':
        out({ id: m.id, result: { data: [{ cwd: (m.params.cwds || [])[0] || '/tmp', errors: [], skills: [
          { name: 'release-notes', description: 'Write release notes from the commits since the last tag. Long text.', shortDescription: 'Write release notes', path: '/skills/release-notes/SKILL.md', scope: 'user', enabled: true, pluginId: null },
          { name: 'off-skill', description: 'Turned off', path: '/skills/off/SKILL.md', scope: 'user', enabled: false, pluginId: null },
        ] }] } });
        break;
      case 'thread/name/set': {
        // The CLI appends the name to its session index (rollout/src/session_index.rs) and tells its clients.
        const home = process.env.CODEX_HOME;
        if (home) { require('fs').mkdirSync(home, { recursive: true }); require('fs').appendFileSync(require('path').join(home, 'session_index.jsonl'), JSON.stringify({ id: m.params.threadId, thread_name: m.params.name, updated_at: new Date().toISOString() }) + '\n'); }
        out({ id: m.id, result: {} });
        note('thread/name/updated', { threadId: m.params.threadId, threadName: m.params.name });
        break;
      }
      case 'thread/fork':
        // A persistent fork has its rollout at once; turns are left out on request (excludeTurns).
        if (m.params.lastTurnId === 'no-such-turn') { out({ id: m.id, error: { code: -32600, message: 'turn not found: no-such-turn' } }); break; }
        for (const k of ['beforeTurnId', 'experimentalPredictionMode']) if (m.params[k] && !experimental) { out({ id: m.id, error: { code: -32600, message: `thread/fork.${k} requires experimentalApi capability` } }); m.params = null; break; }
        if (!m.params) break;
        if (m.params.experimentalPredictionMode) {
          // source: needs `ephemeral: true`, a loaded parent, no overrides and no cutoff.
          if (!m.params.ephemeral || m.params.lastTurnId || m.params.model || m.params.threadId !== T) { out({ id: m.id, error: { code: -32600, message: '`experimentalPredictionMode` requires `ephemeral: true`' } }); break; }
          out({ id: m.id, result: { thread: thread(PRED, { forkedFromId: m.params.threadId, ephemeral: true }), model: 'gpt-5.5', modelProvider: 'openai', cwd: '/tmp' } });
          note('thread/started', { thread: thread(PRED, { forkedFromId: m.params.threadId, ephemeral: true }) });
          break;
        }
        // With turns asked for, a cut before the first turn leaves none (FAKE_OLD_FORK: a CLI that ignores the cut).
        out({ id: m.id, result: { thread: thread(FORK, { forkedFromId: m.params.threadId, turns: m.params.excludeTurns || (m.params.beforeTurnId && !process.env.FAKE_OLD_FORK) ? [] : [{ id: 'turn-old', status: 'completed', items: [] }] }), model: 'gpt-5.5', modelProvider: 'openai', cwd: '/tmp' } });
        note('thread/started', { thread: thread(FORK, { forkedFromId: m.params.threadId }) });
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
      case 'thread/inject_items': out({ id: m.id, result: {} }); break;
      case 'account/read':
        // source: GetAccountResponse { account: { type: "chatgpt", email, planType } | { type: "apiKey" } | null, requiresOpenaiAuth }.
        out({ id: m.id, result: { account: process.env.FAKE_ACCOUNT === 'apiKey' ? { type: 'apiKey' } : { type: 'chatgpt', email: 'someone@example.com', planType: 'plus', workspaceName: null }, userId: null, requiresOpenaiAuth: true } });
        break;
      case 'turn/steer':
        if (m.params.threadId === KID) {
          if (process.env.FAKE_KID_INPUT === 'refuse') out({ id: m.id, error: { code: -32600, message: 'direct app-server input is not allowed for multi-agent v2 sub-agents' } });
          else out({ id: m.id, result: { turnId: m.params.expectedTurnId } });
        } else if (!active) out({ id: m.id, error: { code: -32600, message: 'no active turn to steer' } });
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
