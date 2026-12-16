'use strict';
// A chat turn of the Codex CLI over its app-server protocol (`codex app-server`, JSON-RPC on
// stdio), driven by ../../agent/bridge.js. Written from the CLI's source (codex-rs/app-server-protocol
// v2, codex-rs/exec/src/lib.rs, the Python SDK; rust-v0.174, December 2026), then run against CLI
// 0.177 (December 2026): turns, resume, approvals, steering, stop, /compact, /review, sub-agents,
// the prediction fork, plan mode and questions were each tried there. Comments that say "seen
// with CLI 0.177" describe traffic that was recorded; "source" and "guess" as explained below.
//
// What the app-server gives over `codex exec --json` (which receives the same events in process
// and passes only some on):
//  - a shell command's output while it runs (item/commandExecution/outputDelta, plain text);
//  - replies and reasoning summaries as they are written (item/agentMessage/delta,
//    item/reasoning/summaryTextDelta);
//  - approvals: commands, file changes, extra permissions and MCP tool calls the approval policy
//    asks about are put to the user in the chat (exec answers every one of them with a refusal);
//  - the patch of each file change, the plan as it changes, token usage per model call;
//  - messages sent into a running turn steer it (turn/steer), or start the next turn;
//  - sub-agents: the threads a turn spawns (collab tools) report on this same connection (the
//    app-server attaches every thread it creates to its clients, app-server/src/lib.rs), so what
//    they write and do shows inside the Agent step that started them, as `sub` events;
//  - questions the agent puts to the user (item/tool/requestUserInput) as a question card;
//  - images of a message as localImage input items; /compact and /review as the CLI's own
//    requests; skills (skills/list) as slash commands;
//  - a suggested next message after a reply, and a message for one running sub-agent (below).
//
// The connection opts in to the experimental API (initialize capabilities.experimentalApi). What
// that changes, read in app-server/src (message_processor.rs, transport.rs,
// request_processors/initialize_processor.rs): experimental methods and fields are accepted
// instead of refused ("requires experimentalApi"), notifications marked experimental are sent
// (ignored here unless handled), and a command approval keeps its `additionalPermissions` field
// (strip_experimental_fields removes only that). Nothing else: human-approval checkpoints need
// `requiredHumanApproval` as well, and user verification only ever goes to the CLI's own clients
// ("codex-tui", "Codex Desktop"). It is needed for the prediction fork (suggest()).
//
// In the comments below "source" means read in the CLI's source (openai/codex main, 2026-12-08:
// app-server-protocol/src/protocol/v2/*.rs, common.rs); "guess" means behaviour the types do not
// settle, written to be harmless when wrong.
//
// The app-server leaves out JSON-RPC's "jsonrpc" member (app-server-protocol/src/rpc.rs). Thread ids
// are the rollout ids `codex resume <id>` takes, so sessions.js reads these sessions as before.

const { execResult } = require('./exec');
const { isExec, toolUseFromCall, toolResult, shellString, webSearchInput, itemText, asyncQuestions } = require('./tools');
const { limitsOf } = require('./limits');
const { costOf } = require('./prices');
const { FAST_TIER } = require('./models');
const { imagesIn } = require('../../attachments');

// What a chat message can start with a slash here. Everything else the CLI calls a slash command
// belongs to its terminal UI and is not offered in the chat.
const COMMANDS = [
  { name: 'compact', description: 'Summarize the conversation to free up context', argumentHint: '' },
  { name: 'review', description: 'Review the uncommitted changes, or what you describe', argumentHint: '[what to review]' },
];
// The suggested next message: the same request the built-in agent makes (src/server/agent/turn.js).
const SUGGEST_PROMPT = '[Not from the user] Suggest the message the user is most likely to send next, written as the user would type it: 2 to 12 words, the natural next step after what was just done (for example "run the tests" or "yes, go ahead"). Answer with that message only, without quotes or explanation, and with nothing at all if no next step is obvious. Do not call tools.';
const WARM_MAX_UNCACHED = 10000; // no suggestion when the last request was not mostly read from the prompt cache
// A message for one sub-agent, as the window wraps it for the session's agent (src/web/app.js
// messageTask): its title, its id (here: the sub-agent's thread id) and what the user wrote.
const AGENT_MSG = /^Message from me for the agent "([^\n]*)" \(agent id ([^)\n]+)\):\n\n([\s\S]*?)\n\nPass this on to that agent now with [^\n]*$/;
const IMPLEMENT = 'Implement the plan.'; // what the CLI's terminal sends when its plan is accepted (sessions.js reads it back)
const QUESTION_TOOL = 'AskUserQuestion'; // the approve tool shows it as a question card (mcp/permissionTools.js)
const ENDED = new Set(['completed', 'errored', 'shutdown', 'notFound', 'interrupted']); // CollabAgentStatus that is not running
// CollabAgentTool -> the tool's name in the rollout (sessions.js shows a saved session's calls under these).
const COLLAB = { wait: 'wait_agent', sendInput: 'send_input', sendMessage: 'send_message', followupTask: 'followup_task', closeAgent: 'close_agent', resumeAgent: 'resume_agent', interruptAgent: 'interrupt_agent', listAgents: 'list_agents' };
// Items a code-mode script's own tool calls report as (they are the steps shown; see onRaw).
const SCRIPT_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageView', 'imageGeneration']);
const EXEC_HOLD_MS = 1500; // how long a script waits for its first step before it is shown itself

// Prompter's permission modes -> sandbox and approval policy. Like the CLI's own presets: Read only
// and Workspace ask (on-request) when a command needs more than the sandbox allows, Ask also asks
// before any command not known to be safe (untrusted), Full access never asks.
// Plan is also the CLI's own plan mode (collaborationMode "plan", see proposePlan below).
const MODES = {
  plan: { sandbox: 'read-only', approval: 'on-request' },
  default: { sandbox: 'workspace-write', approval: 'untrusted' },
  acceptEdits: { sandbox: 'workspace-write', approval: 'on-request' },
  bypassPermissions: { sandbox: 'danger-full-access', approval: 'never' },
};
const STATUS = { pending: 'pending', inProgress: 'in_progress', in_progress: 'in_progress', completed: 'completed' };
const str = v => (typeof v === 'string' ? v : '');

/** A unified diff (FileUpdateChange.diff) -> hunks { oldStart, newStart, lines } for the chat's diff view. */
function hunksOf(diff, kind) {
  const text = str(diff);
  if (!/^@@ /m.test(text)) {
    // An added or deleted file may come as its plain content.
    const lines = text.replace(/\n$/, '').split('\n');
    if (!text) return [];
    return [{ oldStart: 1, newStart: 1, lines: lines.map(l => (kind === 'delete' ? '-' : '+') + l) }];
  }
  const hunks = []; let h = null;
  for (const line of text.split('\n')) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (m) { h = { oldStart: Number(m[1]), newStart: Number(m[2]), lines: [] }; hunks.push(h); continue; }
    if (!h || /^(---|\+\+\+) /.test(line)) continue;
    if (line === '') continue;
    if (/^[ +\-\\]/.test(line)) h.lines.push(line);
  }
  return hunks;
}
const kindOf = k => (k && typeof k === 'object' ? str(k.type) : str(k)) || 'update';
/** fileChange changes -> Prompter's diff files { path, hunks, kind, moveTo? }. */
function filesOf(changes) {
  return (Array.isArray(changes) ? changes : []).filter(c => c && typeof c === 'object').map(c => {
    const kind = kindOf(c.kind), moveTo = c.kind && typeof c.kind === 'object' ? str(c.kind.move_path) : '';
    return { path: str(c.path), kind, hunks: hunksOf(c.diff, kind), ...(moveTo ? { moveTo } : {}) };
  });
}
const KIND_WORD = { add: 'Add', delete: 'Delete', update: 'Update' };
/** The same changes as apply_patch text, which the chat renders as a diff (helpers.js parseApplyPatch). */
function patchText(files) {
  return files.map(f => [`*** ${KIND_WORD[f.kind] || 'Update'} File: ${f.path}`, ...(f.moveTo ? [`*** Move to: ${f.moveTo}`] : []), ...f.hunks.flatMap(h => ['@@', ...h.lines])].join('\n')).join('\n');
}

function createSession({ spec, rpc, emit, ask, signal }) {
  let threadId = spec.sessionId || null, turnId = null, model = spec.model || null, mode = MODES[spec.permissionMode] ? spec.permissionMode : 'acceptEdits';
  const askable = !!spec.approveTool; // without the approve tool nobody can answer: Codex is told never to ask
  let lastMessage = '', fatal = null, turnDone = null, resumed = false;
  const items = new Map();   // itemId -> latest item (a file change's diff, for its approval)
  const opened = new Set();  // tool_use ids shown
  const streamed = new Map(); // itemId -> { kind: 'text' | 'thinking', text } while it is written
  const planSeen = { json: null, n: 0 };
  const total = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  let ctxWindow = null;
  const queue = []; let inputDone = false, wake = null;
  // API-equivalent cost of what this process used (./prices.js): null once a model without a
  // price was used, so no figure is shown rather than a wrong one.
  let spent = 0, unpriced = false;
  function addCost(m, t) {
    const c = costOf(m || model, { input: Number(t.inputTokens) || 0, cached: Number(t.cachedInputTokens) || 0, output: Number(t.outputTokens) || 0 }, fast);
    if (c == null) unpriced = true; else spent += c;
  }
  // Fast mode is the service tier "priority" (models.json service_tiers), for models that have it.
  const fast = spec.fast === true;
  // Prompter's settings (args.js bridgeArgs): Thinking text off asks for no reasoning summaries
  // and shows none; Subagents off keeps a sub-agent's steps but not what it writes and thinks.
  const thinking = spec.summary !== 'none', subText = spec.subagentText !== false;
  let lastCall = null; // the session's last model call: { input, cached, output }, for the warm-cache test
  let skills = []; // [{ name, path }] of the folder (skills/list), for /<skill> messages

  // ---- sub-agents: thread id -> { parent (the tool_use its work shows in), running, started (its
  // row above the message box is up), tools, tokens, model, held (what it did before its step was known) }
  const kids = new Map();
  const kid = id => { let k = kids.get(id); if (!k) { k = { parent: null, running: false, started: false, endedAs: null, tools: 0, tokens: 0, model: null, agent: '', title: '', activity: '', held: [], n: 0, opened: new Set(), last: '' }; kids.set(id, k); } return k; };
  let bgCount = 0, kidsIdle = null;
  function bg() { const n = [...kids.values()].filter(k => k.running).length + asking; if (n !== bgCount) { bgCount = n; emit({ type: 'bgtasks', count: n }); } if (kidsIdle) kidsIdle(); }
  function task(id, status, extra) { const k = kid(id); if (k.parent) emit({ type: 'task', id, status, tool: k.parent, kind: 'local_agent', agent: k.agent || 'agent', tools: k.tools, tokens: k.tokens || undefined, ...extra }); }
  const rowUp = id => { const k = kid(id); if (k.parent && !k.started) { k.started = true; k.endedAs = null; task(id, 'started', { description: k.title || k.agent || 'Sub-agent' }); } };
  function kidStart(id) { kid(id).running = true; rowUp(id); bg(); }
  function kidStop(id, status) {
    const k = kids.get(id); if (!k) return;
    k.running = false;
    if (k.started) { k.started = false; task(id, status); } else if (!k.parent) k.endedAs = status;
    bg();
  }
  /** The sub-agent's work shows in this step from now on; what it did before is let through. */
  function adopt(id, parent, info) {
    const k = kid(id);
    if (info) { if (str(info.agent)) k.agent = info.agent; if (str(info.title)) k.title = info.title; if (str(info.model)) k.model = info.model; }
    if (k.parent || !parent) return;
    k.parent = parent;
    rowUp(id);
    for (const ev of k.held.splice(0)) emit({ ...ev, parent });
    if (k.tools) task(id, 'progress', { description: k.activity });
    if (k.endedAs) { k.started = false; task(id, k.endedAs); k.endedAs = null; } // it was done before its step said whose it is
  }
  const subEmit = (id, message, detail) => {
    const k = kid(id), ev = { type: 'sub', parent: k.parent, message, ...(detail ? { detail } : {}) };
    if (k.parent) emit(ev); else if (k.held.length < 2000) k.held.push(ev);
  };

  // A compaction is announced by its item (contextCompaction) and, in older CLIs, by
  // thread/compacted: one divider for both.
  let compactSeen = false;
  function compacted() { if (compactSeen) return; compactSeen = true; emit({ type: 'divider', text: 'Conversation compacted' }); summaryDue = true; compactSummary(); if (compactDone) compactDone(); }
  let compactDone = null;
  const assistant = block => emit({ type: 'assistant', message: { role: 'assistant', ...(model ? { model } : {}), content: [block] } });
  // Where a thread's items go: the session's own to the reply, a sub-agent's into its Agent step.
  const MAIN = { tid: null, assistant, user: (message, detail) => emit({ type: 'user', message, ...(detail ? { detail } : {}) }), opened };
  function sinkOf(tid) {
    if (!tid || tid === threadId) return MAIN;
    const k = kid(tid);
    return k.sink || (k.sink = {
      tid, opened: k.opened,
      assistant(block) {
        if (block.type === 'text') k.last = block.text; // its newest message: the answer its Agent step ends with
        if (!subText && (block.type === 'text' || block.type === 'thinking')) return;
        if (block.type === 'tool_use') { k.tools++; k.activity = block.name === 'Bash' ? str(block.input && block.input.command).slice(0, 120) : block.name; task(tid, 'progress', { description: k.activity }); }
        subEmit(tid, { role: 'assistant', id: `${tid}:${++k.n}`, ...(k.model || model ? { model: k.model || model } : {}), content: [block] });
      },
      user: (message, detail) => subEmit(tid, message, detail),
    });
  }
  const resultTo = (sink, id, content, isError, detail) => sink.user({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: String(content ?? ''), is_error: !!isError }] }, detail);
  function openIn(sink, id, name, input) { if (sink.opened.has(id)) return; sink.opened.add(id); sink.assistant({ type: 'tool_use', id, name, input }); }
  function stream(id, kind, delta) {
    let s = streamed.get(id);
    if (!s) { s = { kind, text: '' }; streamed.set(id, s); emit({ type: 'delta', kind: 'start', id }); }
    s.text += delta;
    emit({ type: 'delta', kind, text: delta });
  }

  function toolUseOf(item) {
    switch (item.type) {
      case 'commandExecution': return { name: 'Bash', input: { command: shellString(str(item.command)) } };
      case 'fileChange': { const files = filesOf(item.changes); return { name: 'apply_patch', input: { patch: patchText(files), changes: files.map(f => ({ path: f.path, kind: f.kind })) } }; }
      case 'mcpToolCall': return { name: `mcp__${str(item.server) || 'server'}__${str(item.tool) || 'tool'}`, input: item.arguments && typeof item.arguments === 'object' ? item.arguments : {} };
      case 'dynamicToolCall': return { name: `${str(item.namespace) ? item.namespace + '__' : ''}${str(item.tool) || 'tool'}`, input: item.arguments && typeof item.arguments === 'object' ? item.arguments : {} };
      case 'webSearch': return { name: 'WebSearch', input: webSearchInput(item.action, str(item.query), item.results) };
      case 'imageView': return { name: 'Read', input: { file_path: str(item.path) } };
      case 'imageGeneration': return { name: 'ImageGeneration', input: { prompt: str(item.revisedPrompt) } };
      case 'collabAgentToolCall': {
        if (item.tool === 'spawnAgent') return { name: 'Agent', input: { description: str(item.prompt).split('\n')[0] || 'Sub-agent', prompt: str(item.prompt), subagent_type: 'agent', model: str(item.model) || undefined } };
        // Waiting for, messaging or closing sub-agents is a step of its own, not another agent.
        const agents = (Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []).map(t => (kids.get(t) && (kids.get(t).agent || kids.get(t).title)) || '').filter(Boolean);
        return { name: COLLAB[item.tool] || str(item.tool) || 'agents', input: { ...(agents.length ? { agents } : {}), ...(str(item.prompt) ? { prompt: item.prompt } : {}) } };
      }
      case 'sleep': return { name: 'Sleep', input: { seconds: Math.round((Number(item.durationMs) || 0) / 1000) } };
      default: return null;
    }
  }

  // A sub-agent thread the session (or one of its sub-agents) started or talks to.
  // source: CollabAgentToolCall { tool, senderThreadId, receiverThreadIds ("In case of spawn
  // operation, this corresponds to the newly spawned agent"), prompt, model, agentsStates }.
  function onCollab(item, done) {
    const id = str(item.id), spawn = item.tool === 'spawnAgent';
    if (spawn) for (const t of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) if (str(t) && t !== threadId) adopt(t, id, { title: str(item.prompt).split('\n')[0], model: str(item.model) });
    if (!done) return;
    const states = item.agentsStates && typeof item.agentsStates === 'object' ? item.agentsStates : {};
    for (const [t, st] of Object.entries(states)) if (kids.has(t) && kids.get(t).parent && st && ENDED.has(str(st.status))) kidStop(t, st.status === 'completed' ? 'completed' : st.status === 'interrupted' || st.status === 'shutdown' ? 'stopped' : 'failed');
  }
  // source: SubAgentActivity { kind: started | interacted | interrupted | completed, agentThreadId,
  // agentPath, model }. guess: with the newer multi-agent tools there may be no collab item for
  // the spawn; then the activity itself opens the Agent step the sub-agent's work shows in.
  function onActivity(sink, item) {
    const t = str(item.agentThreadId), id = str(item.id); if (!t || t === threadId) return;
    const k = kid(t), name = str(item.agentPath).split('/').filter(Boolean).pop() || 'agent';
    if (str(item.agentPath)) k.path = item.agentPath;
    if (item.kind === 'started' || item.kind === 'interacted') {
      if (!k.parent) {
        // A spawn step still open in this thread is the one that started it.
        const pending = [...items.values()].find(x => x.type === 'collabAgentToolCall' && x.tool === 'spawnAgent' && x.status === 'inProgress' && (x.senderThreadId || threadId) === (sink.tid || threadId) && !(x.receiverThreadIds || []).length);
        if (pending) adopt(t, str(pending.id), { agent: name, model: str(item.model) });
        else { openIn(sink, id, 'Agent', { description: name, prompt: '', subagent_type: name, model: str(item.model) || undefined }); k.step = { sink, id }; adopt(t, id, { agent: name, model: str(item.model) }); }
      }
      kidStart(t);
    } else if (item.kind === 'completed' || item.kind === 'interrupted') {
      if (k.step) { resultTo(k.step.sink, k.step.id, item.kind === 'completed' ? k.last || 'Finished' : 'Interrupted', item.kind !== 'completed'); k.step = null; }
      kidStop(t, item.kind === 'completed' ? 'completed' : 'stopped');
    }
  }

  function onItem(phase, item, tid) {
    if (!item || typeof item !== 'object') return;
    const id = str(item.id), sink = sinkOf(tid), main = sink === MAIN;
    items.set(id, item);
    const done = phase === 'completed';
    const open = (i, name, input) => openIn(sink, i, name, input);
    const result = (i, content, isError, detail) => resultTo(sink, i, content, isError, detail);
    switch (item.type) {
      case 'agentMessage': {
        if (!done) return;
        const text = str(item.text) || (streamed.get(id) || {}).text || '';
        streamed.delete(id);
        // The review itself came with exitedReviewMode: the CLI then repeats it as a message.
        if (main && reviewed && text === reviewed) { reviewed = null; return; }
        // Questions put to the user while the work goes on (request_user_input_async).
        if (main && Array.isArray(item.questions) && item.questions.length && askAsync(id, item.questions, text)) return;
        if (text) { if (main) lastMessage = text; sink.assistant({ type: 'text', text, itemId: id }); }
        return;
      }
      case 'reasoning': {
        if (!done) return;
        const text = (Array.isArray(item.summary) && item.summary.length ? item.summary : Array.isArray(item.content) ? item.content : []).filter(t => typeof t === 'string' && t.trim()).join('\n\n') || (streamed.get(id) || {}).text || '';
        streamed.delete(id);
        if (text.trim() && thinking) sink.assistant({ type: 'thinking', thinking: text, itemId: id });
        return;
      }
      // The plan the CLI's plan mode ends with (seen with CLI 0.177: item plan { text }, written
      // through item/plan/delta): put to the user when the turn has ended (proposePlan).
      case 'plan': if (done && main && str(item.text).trim()) { streamed.delete(id); planDue = { id, text: item.text.trim() }; } return;
      case 'contextCompaction': if (done && main) compacted(); return;
      // The review a /review turn wrote (source: ExitedReviewMode { review }).
      // What the reviewer wrote before it (its findings as JSON) is not a message of the chat.
      case 'enteredReviewMode': if (main) reviewing = true; return;
      case 'exitedReviewMode':
        if (main) { reviewing = false; for (const [k, v] of streamed) if (v.kind === 'text') streamed.delete(k); }
        if (done && str(item.review).trim()) { if (main) { lastMessage = item.review; reviewed = item.review; } sink.assistant({ type: 'text', text: item.review }); }
        return;
      case 'subAgentActivity': onActivity(sink, item); return;
      case 'userMessage': case 'hookPrompt': case 'functionCallOutput': return;
      // A search is named when it ends: it starts without its query (seen with CLI 0.177).
      case 'webSearch': if (!done && !str(item.query) && !item.action) { covered(sink); return; } break;
      default:
    }
    const use = toolUseOf(item);
    if (!use) return;
    if (SCRIPT_ITEMS.has(item.type)) covered(sink);
    open(id, use.name, use.input);
    if (item.type === 'collabAgentToolCall') onCollab(item, done);
    if (!done) return;
    const failed = item.status === 'failed' || item.status === 'declined' || item.status === 'interrupted';
    switch (item.type) {
      case 'commandExecution': {
        const code = typeof item.exitCode === 'number' ? item.exitCode : null;
        const out = str(item.aggregatedOutput);
        result(id, item.status === 'declined' ? (out || 'The command was not approved.') : out, failed || (code != null && code !== 0), code != null && code !== 0 ? { exitNote: `Exit code ${code}` } : null);
        return;
      }
      case 'fileChange': {
        const files = filesOf(item.changes).filter(f => f.hunks.length);
        result(id, item.status === 'declined' ? 'The change was not approved.' : failed ? 'Patch failed' : 'Patch applied', failed, files.length ? { files } : null);
        return;
      }
      case 'mcpToolCall': {
        const r = item.result && typeof item.result === 'object' ? item.result : null;
        const text = item.error && str(item.error.message) ? item.error.message : r ? itemText(r.content) || (r.structuredContent != null ? JSON.stringify(r.structuredContent) : '') : '';
        // Images an MCP tool returned are kept as image blocks, so the chat shows them.
        const imgs = r && Array.isArray(r.content) ? r.content.filter(c => c && c.type === 'image' && typeof c.data === 'string').map(c => ({ type: 'image', source: { type: 'base64', media_type: str(c.mimeType) || 'image/png', data: c.data } })) : [];
        if (imgs.length) sink.user({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }, ...imgs], is_error: failed || !!item.error }] });
        else result(id, text, failed || !!item.error);
        return;
      }
      case 'dynamicToolCall': result(id, itemText(item.contentItems), failed || item.success === false); return;
      case 'webSearch': result(id, Array.isArray(item.results) ? item.results.map(r => (r && typeof r === 'object' ? [r.title, r.url].filter(Boolean).join('\n') : String(r))).join('\n\n') : '', false); return;
      case 'imageGeneration': result(id, str(item.savedPath) || str(item.failure) || '', failed || !!item.failure); return;
      case 'collabAgentToolCall': {
        const states = item.agentsStates && typeof item.agentsStates === 'object' ? Object.values(item.agentsStates).map(s => s && str(s.message)).filter(Boolean) : [];
        result(id, states.join('\n\n') || (item.tool === 'spawnAgent' && !failed ? 'Started' : item.tool === 'wait' && !failed ? 'Wait completed.' : str(item.status)), failed);
        return;
      }
      case 'sleep': result(id, 'Sleep completed.', false); return;
      default: result(id, '', failed);
    }
  }

  // A sub-agent's thread: its items go into its Agent step; its turns say whether it still runs.
  function onKid(tid, method, p) {
    const k = kid(tid);
    switch (method) {
      case 'item/started': onItem('started', p.item, tid); return;
      case 'item/completed': onItem('completed', p.item, tid); return;
      case 'item/commandExecution/outputDelta': if (str(p.delta)) emit({ type: 'tooloutput', tool: str(p.itemId), append: p.delta }); return;
      case 'item/fileChange/patchUpdated': { const it = items.get(str(p.itemId)); if (it) it.changes = p.changes; return; }
      case 'turn/started': k.turn = str(p.turn && p.turn.id) || null; kidStart(tid); return;
      case 'turn/completed': { const st = str(p.turn && p.turn.status); k.turn = null; kidStop(tid, st === 'failed' ? 'failed' : st === 'interrupted' ? 'stopped' : 'completed'); return; }
      case 'thread/closed': kidStop(tid, 'completed'); return;
      case 'thread/tokenUsage/updated': {
        const t = p.tokenUsage && p.tokenUsage.last;
        if (t) { addCost(k.model, t); k.tokens = Number(p.tokenUsage.total && p.tokenUsage.total.totalTokens) || k.tokens + (Number(t.totalTokens) || 0); }
        return;
      }
      default: // deltas, plans and the rest of a sub-agent's traffic are not shown
    }
  }

  // Code-mode exec (the model's JavaScript tool) has no ThreadItem of its own, but the tool calls
  // its script makes do (commandExecution, fileChange, mcpToolCall, webSearch: seen with CLI
  // 0.177, in the order call, items, output). Those items are the steps the chat shows, with live
  // output, exit code and diff. The script itself is shown only when nothing in it reported: a
  // moment after its call (a long script must not look like nothing happens), or with its result.
  const execs = new Map(); // call id -> { sink, use, shown, covered, timer }
  function covered(sink) { for (const e of execs.values()) if (e.sink === sink && !e.shown) { e.covered = true; clearTimeout(e.timer); } }
  function onRaw(item, tid) {
    const id = str(item?.call_id);
    if (!id) return;
    if ((item.type === 'custom_tool_call' || item.type === 'function_call') && isExec(item)) {
      const use = toolUseFromCall(item), sink = sinkOf(tid);
      const e = { sink, use, shown: false, covered: false, timer: null };
      e.timer = setTimeout(() => { if (!e.covered && !e.shown && execs.get(id) === e) { e.shown = true; openIn(sink, id, use.name, use.input); } }, EXEC_HOLD_MS);
      e.timer.unref();
      execs.set(id, e);
    } else if ((item.type === 'custom_tool_call_output' || item.type === 'function_call_output') && execs.has(id)) {
      const e = execs.get(id);
      execs.delete(id); clearTimeout(e.timer);
      if (e.covered && !e.shown) return;
      openIn(e.sink, id, e.use.name, e.use.input);
      const result = execResult(toolResult(item.output), e.use);
      resultTo(e.sink, id, result.content, result.is_error);
    }
  }

  // ---- questions asked while the work goes on (request_user_input_async; seen with CLI 0.177)
  // The tool answers the model at once ("accepted") and the question arrives as an agentMessage
  // { delivery: "async", questions: [{ title, options }] }; the model then works on or sleeps, and
  // "any reply arrives asynchronously as a new user message" (the tool's own description). Here
  // it is the question card the other providers show: the answer goes into the running turn
  // (turn/steer; a sleep "ends early when new input arrives"), or starts the next one.
  let asking = 0, reviewing = false, reviewed = null;
  function askAsync(id, list, text) {
    const qs = asyncQuestions(list);
    if (!qs.length || !askable || signal.aborted) return false;
    openIn(MAIN, id, QUESTION_TOOL, { questions: qs });
    lastMessage = text || lastMessage;
    asking++; bg(); // counted like a running sub-agent: the turn's input stays open for the answer
    ask(QUESTION_TOOL, { questions: qs }).then(async d => {
      const given = d && d.allow && d.input && d.input.answers && typeof d.input.answers === 'object' ? d.input.answers : null;
      const got = given ? qs.map(q => ({ q: q.question, a: Object.hasOwn(given, q.question) && typeof given[q.question] === 'string' ? given[q.question].trim() : '' })).filter(x => x.a) : [];
      if (ended) return;
      if (!got.length) { resultTo(MAIN, id, 'Not answered', false); return; }
      const answer = qs.length === 1 ? got[0].a : got.map(x => `${x.q}\n${x.a}`).join('\n\n');
      resultTo(MAIN, id, answer, false);
      if (turnDone && turnId) { try { await rpc.request('turn/steer', { threadId, input: inputOf(answer), expectedTurnId: turnId }); return; } catch {} }
      queue.push({ text: answer, quiet: true }); // shown as the question's answer, not as a message again
    }).catch(() => {}).finally(() => { asking--; if (!ended) bg(); if (!kidsIdle && wake) wake(); });
    return true;
  }
  let ended = false; // the bridge has given its exit code: nothing more is written

  // ---- Plan mode
  // Prompter's Plan mode is the CLI's own (source: turn/start `collaborationMode: { mode: "plan" |
  // "default", settings: { model, reasoning_effort, developer_instructions: null = the mode's
  // built-in instructions } }`, experimental; tried against CLI 0.177): the model explores
  // read-only, asks what it needs to know and ends its turn with a plan item. That plan is put to
  // the user like Claude Code's ExitPlanMode. Approved, the chat moves on to Workspace and the
  // thread is told to implement it, in the default mode, as the CLI's terminal does; rejected
  // with a reason, the reason goes back and the model plans again. Not for an agent another
  // agent started (spec.planMode false): that one is only read-only.
  let collab = null, effortNow = null, planDue = null;
  const planning = () => mode === 'plan' && spec.planMode !== false;
  function collabParam() {
    const want = planning() ? 'plan' : 'default', m = spec.model || model;
    if (!m || (want === 'default' && collab !== 'plan')) return {}; // nothing to switch
    return { collaborationMode: { mode: want, settings: { model: m, reasoning_effort: spec.effort || effortNow || null, developer_instructions: null } } };
  }
  const turnIds = new Set(); // the ids the running turn goes by
  // A turn can end before the request that started it has answered with its id (a review, whose
  // work runs under another id): its end is kept until the id is known.
  const endedEarly = new Map();
  function named(r) {
    const id = r && r.turn && str(r.turn.id); if (!id) return;
    turnIds.add(id); turnId = turnId || id;
    if (endedEarly.has(id) && turnDone) turnDone(endedEarly.get(id));
  }
  let autoTurn = null; // a turn the CLI started by itself (a sub-agent reported back): guess, see settle()
  function onNotification(method, p) {
    p = p && typeof p === 'object' ? p : {};
    // source: ThreadStartedNotification { thread }; Thread.parentThreadId "will only be set if this
    // thread is a subagent", agentNickname / agentRole name it.
    if (method === 'thread/started') {
      const th = p.thread && typeof p.thread === 'object' ? p.thread : {};
      if (str(th.id) && th.id !== threadId && str(th.parentThreadId)) { const k = kid(th.id); k.agent = str(th.agentNickname) || str(th.agentRole) || k.agent; k.model = str(th.model) || k.model; }
      return;
    }
    // The prediction fork (suggest()) is nobody's sub-agent: its traffic is its own.
    if (predicting && p.threadId === predicting.tid) { predicting.note(method, p); return; }
    if (method === 'rawResponseItem/completed') { onRaw(p.item, p.threadId); return; }
    // Another thread on this connection is a sub-agent's (collab tools): the bridge has one session.
    if (p.threadId && threadId && p.threadId !== threadId) { onKid(p.threadId, method, p); return; }
    switch (method) {
      case 'item/started': onItem('started', p.item); return;
      case 'item/completed': onItem('completed', p.item); return;
      // Tool input being written counts toward the live token counter, as Claude Code's does
      // (source: item/plan/delta { delta }, item/fileChange/outputDelta { delta }).
      case 'item/plan/delta': if (str(p.delta)) stream(str(p.itemId), 'text', p.delta); return; // the plan as it is written
      case 'item/fileChange/outputDelta': if (str(p.delta)) emit({ type: 'delta', kind: 'tick', chars: p.delta.length }); return;
      // The thread's settings as the CLI holds them: its collaboration mode stays until changed.
      case 'thread/settings/updated': {
        const ts = p.threadSettings && typeof p.threadSettings === 'object' ? p.threadSettings : {};
        if (ts.collaborationMode && str(ts.collaborationMode.mode)) collab = ts.collaborationMode.mode;
        if (str(ts.effort)) effortNow = ts.effort;
        return;
      }
      case 'item/reasoning/textDelta': if (str(p.delta)) emit({ type: 'delta', kind: 'tick', chars: p.delta.length }); return;
      case 'item/agentMessage/delta': if (str(p.delta)) { if (reviewing) emit({ type: 'delta', kind: 'tick', chars: p.delta.length }); else stream(str(p.itemId), 'text', p.delta); } return;
      case 'item/reasoning/summaryTextDelta': if (str(p.delta)) { if (thinking) stream(str(p.itemId), 'thinking', p.delta); else emit({ type: 'delta', kind: 'tick', chars: p.delta.length }); } return;
      case 'item/reasoning/summaryPartAdded': { const s = streamed.get(str(p.itemId)); if (s && s.text) stream(str(p.itemId), 'thinking', '\n\n'); return; }
      case 'item/commandExecution/outputDelta': if (str(p.delta)) emit({ type: 'tooloutput', tool: str(p.itemId), append: p.delta }); return;
      case 'item/mcpToolCall/progress': if (str(p.message)) emit({ type: 'tooloutput', tool: str(p.itemId), append: p.message + '\n' }); return;
      case 'item/fileChange/patchUpdated': { const it = items.get(str(p.itemId)); if (it) it.changes = p.changes; return; }
      case 'turn/plan/updated': {
        // Each change of the plan is a TodoWrite step, as in exec's todo_list.
        const todos = (Array.isArray(p.plan) ? p.plan : []).filter(s => s && typeof s === 'object').map(s => ({ content: str(s.step), status: STATUS[s.status] || 'pending' }));
        const json = JSON.stringify(todos);
        if (!todos.length || json === planSeen.json) return;
        const useId = `plan-${str(p.turnId)}-${planSeen.n++}`; planSeen.json = json;
        assistant({ type: 'tool_use', id: useId, name: 'TodoWrite', input: { todos } });
        resultTo(MAIN, useId, str(p.explanation) || 'Plan updated', false);
        return;
      }
      case 'thread/tokenUsage/updated': {
        const t = p.tokenUsage && p.tokenUsage.last;
        if (t) {
          addCost(model, t);
          const cached = Number(t.cachedInputTokens) || 0;
          lastCall = { input: Number(t.inputTokens) || 0, cached, output: Number(t.outputTokens) || 0 };
          total.input_tokens += Math.max(0, (Number(t.inputTokens) || 0) - cached);
          total.output_tokens += Number(t.outputTokens) || 0;
          total.cache_read_input_tokens += cached;
          if (Number(t.outputTokens) > 0) emit({ type: 'delta', kind: 'usage', output: Number(t.outputTokens) });
        }
        if (p.tokenUsage && Number(p.tokenUsage.modelContextWindow) > 0) ctxWindow = Number(p.tokenUsage.modelContextWindow);
        return;
      }
      case 'thread/compacted': compacted(); return;
      case 'model/rerouted': if (str(p.toModel)) { model = p.toModel; emit({ type: 'note', kind: 'retry', title: `Codex switched to ${p.toModel}`, text: str(p.reason) }); } return;
      case 'error': {
        const e = p.error || {}, msg = str(e.message) || 'Codex reported an error';
        if (p.willRetry) emit({ type: 'note', kind: 'retry', text: msg });
        else fatal = [msg, str(e.additionalDetails)].filter(Boolean).join('\n\n');
        return;
      }
      case 'warning': if (str(p.message)) emit({ type: 'note', kind: 'hook', title: 'Codex', text: p.message }); return;
      case 'turn/started':
        // A review runs as a turn of its own inside the one review/start answered with (seen with
        // CLI 0.177: started under a new id, completed under the first): both name this turn.
        if (turnDone) { if (p.turn && str(p.turn.id)) { turnId = p.turn.id; turnIds.add(turnId); } }
        else if (p.turn && str(p.turn.id)) autoTurn = { id: p.turn.id, started: Date.now() };
        return;
      case 'turn/completed': {
        const t = p.turn || {};
        if (turnDone && (!turnIds.size || !t.id || turnIds.has(t.id))) turnDone(t);
        else if (turnDone && str(t.id)) endedEarly.set(t.id, t); // maybe this one: its start has not answered yet (named())
        else if (autoTurn && (!t.id || t.id === autoTurn.id)) { const a = autoTurn; autoTurn = null; finish(t, a.started); if (kidsIdle) kidsIdle(); }
        return;
      }
      default:
    }
  }

  // ---- what Codex asks for
  const accepted = always => ({ decision: always ? 'acceptForSession' : 'accept' });
  async function decide(toolName, input, o) {
    if (MODES[mode].approval === 'never') return { allow: true, always: false }; // switched to Full access meanwhile
    if (signal.aborted) return null;
    return ask(toolName, input, o);
  }
  const argWord = a => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : "'" + a.replace(/'/g, "'\\''") + "'");
  async function onRequest(method, p) {
    p = p && typeof p === 'object' ? p : {};
    // The prediction fork only writes a line of text: whatever it asks for is refused, unasked.
    if (predicting && p.threadId === predicting.tid) {
      if (method === 'item/tool/requestUserInput') return { answers: {} };
      if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
      if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null, _meta: null };
      return { decision: 'decline' };
    }
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const net = p.networkApprovalContext && str(p.networkApprovalContext.host);
        const command = shellString(str(p.command)) || (items.get(str(p.itemId)) ? shellString(str(items.get(str(p.itemId)).command)) : '');
        // With the experimental API a command may ask for more than its sandbox in the same
        // request (additionalPermissions): accepting grants it, so the card says so.
        const more = p.additionalPermissions && typeof p.additionalPermissions === 'object' ? [p.additionalPermissions.network && p.additionalPermissions.network.enabled ? 'network access' : '', p.additionalPermissions.fileSystem ? 'more file access' : ''].filter(Boolean).join(' and ') : '';
        // "Always allow" is what the CLI offers to keep (availableDecisions; seen with CLI 0.177:
        // "accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: [words] } }, "cancel").
        // Its own rule for commands that start with those words (written to its rules, as its
        // terminal's "don't ask again" does) is sent back exactly as offered; without one, the
        // session-long accept where that is offered. acceptForSession alone was asked again for
        // the next command of the same kind.
        const avail = Array.isArray(p.availableDecisions) ? p.availableDecisions : null;
        const amend = avail ? avail.find(x => x && typeof x === 'object' && x.acceptWithExecpolicyAmendment && Array.isArray(x.acceptWithExecpolicyAmendment.execpolicy_amendment) && x.acceptWithExecpolicyAmendment.execpolicy_amendment.length && x.acceptWithExecpolicyAmendment.execpolicy_amendment.every(w => typeof w === 'string')) : null;
        const session = !avail || avail.includes('acceptForSession'), human = p.kind === 'humanCommand';
        const keep = human ? { noAlways: true } : amend ? { scope: 'provider', rule: amend.acceptWithExecpolicyAmendment.execpolicy_amendment.map(argWord).join(' ') } : session ? {} : { noAlways: true };
        const d = await decide('Bash', { command, description: [net && `Network access to ${net}`, more && `Asks for ${more}`, str(p.reason)].filter(Boolean).join(': ') || undefined }, { ...keep, toolUseId: str(p.itemId) });
        if (!d) return { decision: 'cancel' };
        if (!d.allow) return { decision: 'decline' };
        if (!d.always || human) return { decision: 'accept' };
        return amend ? { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: amend.acceptWithExecpolicyAmendment.execpolicy_amendment } } } : { decision: session ? 'acceptForSession' : 'accept' };
      }
      case 'item/fileChange/requestApproval': {
        const it = items.get(str(p.itemId)), files = filesOf(it && it.changes);
        const d = await decide('apply_patch', { patch: patchText(files), changes: files.map(f => ({ path: f.path, kind: f.kind })), ...(str(p.reason) ? { description: p.reason } : {}) }, { toolUseId: str(p.itemId) });
        return !d ? { decision: 'cancel' } : !d.allow ? { decision: 'decline' } : accepted(d.always);
      }
      case 'item/permissions/requestApproval': {
        const want = p.permissions && typeof p.permissions === 'object' ? p.permissions : {};
        const what = [want.network && want.network.enabled ? 'network access' : '', want.fileSystem ? 'file system access' : ''].filter(Boolean).join(' and ') || 'more permissions';
        const d = await decide('Permissions', { description: `Codex asks for ${what}${str(p.reason) ? ': ' + p.reason : ''}`, permissions: want });
        return d && d.allow ? { permissions: want, scope: d.always ? 'session' : 'turn' } : { permissions: {}, scope: 'turn' };
      }
      case 'mcpServer/elicitation/request': {
        // An MCP tool asking to be allowed (or a form). A form with fields to fill can't be answered here.
        const schema = p.requestedSchema && typeof p.requestedSchema === 'object' ? p.requestedSchema : null;
        const needs = schema && Array.isArray(schema.required) && schema.required.length;
        if (p.mode === 'url' || needs) return { action: 'decline', content: null, _meta: null };
        const d = await decide(`mcp__${str(p.serverName) || 'server'}`, { description: str(p.message) });
        return { action: d && d.allow ? 'accept' : d ? 'decline' : 'cancel', content: d && d.allow ? {} : null, _meta: null };
      }
      case 'item/tool/requestUserInput': return { answers: await askUser(p) };
      default: { const e = new Error(`Method not found: ${method}`); e.code = -32601; throw e; }
    }
  }

  // The agent asks the user something (source: ToolRequestUserInputParams { questions: [{ id,
  // header, question, isOther, isSecret, options: [{ label, description }] | null }], isBlocking };
  // the answer is ToolRequestUserInputResponse { answers: { <question id>: { answers: [text] } } }).
  // Shown as the question card Claude Code's AskUserQuestion gets; no answers when the user skips
  // it or nobody can be asked. A secret is not asked for here: what is typed into a card is kept
  // with the conversation.
  async function askUser(p) {
    const qs = (Array.isArray(p.questions) ? p.questions : []).filter(q => q && typeof q === 'object' && str(q.id) && str(q.question).trim() && q.isSecret !== true).slice(0, 20);
    if (!qs.length || signal.aborted) return {};
    // The card gives its answers by question text: two questions with one text are told apart.
    const texts = new Set(), card = [];
    for (const q of qs) {
      let text = q.question.trim();
      for (let i = 2; texts.has(text); i++) text = `${q.question.trim()} (${i})`;
      texts.add(text);
      const options = (Array.isArray(q.options) ? q.options : []).filter(o => o && str(o.label)).map(o => ({ label: o.label, description: str(o.description) }));
      card.push({ id: q.id, question: text, header: str(q.header).slice(0, 40), options, multiSelect: false });
    }
    const d = await ask(QUESTION_TOOL, { questions: card.map(({ id, ...q }) => q) });
    const given = d && d.allow && d.input && d.input.answers && typeof d.input.answers === 'object' ? d.input.answers : null;
    const answers = {};
    if (given) for (const q of card) { const a = Object.hasOwn(given, q.question) ? given[q.question] : null; if (typeof a === 'string' && a.trim()) answers[q.id] = { answers: [a.trim()] }; }
    return answers;
  }

  function policy() {
    const m = MODES[mode];
    return { approvalPolicy: askable ? m.approval : 'never', sandbox: m.sandbox };
  }
  function sandboxPolicy() {
    const m = MODES[mode];
    if (m.sandbox === 'read-only') return { type: 'readOnly', networkAccess: false };
    if (m.sandbox === 'danger-full-access') return { type: 'dangerFullAccess' };
    return { type: 'workspaceWrite', writableRoots: (spec.addDirs || []).filter(d => typeof d === 'string'), networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  }

  // A message as the protocol's input items (source: UserInput, tagged by "type": text { text,
  // text_elements }, localImage { path }, skill { name, path }). The images of its <attachments>
  // block go along as localImage, so the model sees them instead of having to open the files;
  // the text stays as it is (the paths in it are how the chat shows them).
  function inputOf(text) {
    const input = [];
    // "/<skill> ..." names one of the folder's skills: the CLI's own form is "$<skill>" in the
    // text with a skill item next to it (the item is source; the pairing with the text is a guess).
    const m = /^\/([\w:.-]+)(?=\s|$)/.exec(text), skill = m ? skills.find(s => s.name === m[1]) : null;
    input.push({ type: 'text', text: skill ? '$' + text.slice(1) : text, text_elements: [] });
    if (skill) input.push({ type: 'skill', name: skill.name, path: skill.path });
    let imgs = []; try { imgs = spec.dataDir ? imagesIn(spec.dataDir, text) : []; } catch {}
    for (const i of imgs) input.push({ type: 'localImage', path: i.path });
    return input;
  }

  /** The turn's result event; returns the exit code. */
  function finish(t, started) {
    const status = str(t.status);
    const err = t.error && str(t.error.message) ? [t.error.message, str(t.error.additionalDetails)].filter(Boolean).join('\n\n') : fatal;
    const usage = { ...total };
    const extra = { durationMs: Number(t.durationMs) > 0 ? Number(t.durationMs) : Date.now() - started, usage, sessionId: threadId, ...(unpriced ? {} : { cost: spent }), ...(model ? { modelUsage: { [model]: { inputTokens: usage.input_tokens + usage.cache_read_input_tokens, outputTokens: usage.output_tokens, cacheReadInputTokens: usage.cache_read_input_tokens, ...(ctxWindow ? { contextWindow: ctxWindow } : {}), ...(unpriced ? {} : { costUSD: spent }) } } } : {}) };
    if (status === 'interrupted' || signal.aborted) { emit({ type: 'result', isError: false, subtype: 'interrupted', result: lastMessage || 'Interrupted', ...extra }); return 130; }
    if (status === 'failed' || err) { emit({ type: 'result', isError: true, subtype: 'error', result: err || 'Codex reported an error', ...extra }); return 1; }
    emit({ type: 'result', isError: false, result: lastMessage, ...extra });
    return 0;
  }

  // The summary a compaction left (the rollout's `compacted` record: the protocol's item and
  // notice carry only ids), folded under the divider like Claude Code's.
  let summaryFrom = 0, summaryDue = false;
  function compactSummary() {
    if (!summaryDue) return;
    try {
      const sessions = require('./sessions'), file = sessions.findSessionFile(threadId), s = file ? sessions.lastCompactSummary(file) : null;
      if (s && s.at >= summaryFrom - 5000) { summaryDue = false; if (s.text) emit({ type: 'compact', text: s.text }); }
    } catch {}
  }

  async function turn(text) {
    const started = Date.now();
    lastMessage = ''; fatal = null; turnId = null; turnIds.clear(); endedEarly.clear(); compactSeen = false; summaryFrom = started; reviewing = false; reviewed = null;
    const done = new Promise(res => { turnDone = res; });
    // /compact is the CLI's own compaction (thread/compact/start; it answers {} at once and
    // reports through the usual turn/* and item/* notifications), not a message to the model.
    const compacting = /^\/compact\s*$/.test(text);
    if (compacting && !resumed) { turnDone = null; emit({ type: 'result', isError: true, result: 'There is nothing to compact yet.', durationMs: 0, usage: { ...total }, sessionId: threadId }); return 1; }
    // /review is the CLI's own review (source: review/start { threadId, target: { type:
    // "uncommittedChanges" } | { type: "custom", instructions } }; it runs as a turn of the thread).
    const review = /^\/review(?:\s+([\s\S]*))?$/.exec(text);
    const paramsFor = msg => ({
      threadId, input: inputOf(msg), cwd: spec.cwd, approvalPolicy: policy().approvalPolicy, approvalsReviewer: 'user', sandboxPolicy: sandboxPolicy(),
      ...(spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}), ...(fast ? { serviceTier: FAST_TIER } : {}),
      summary: thinking ? 'auto' : 'none', ...collabParam(),
      // Codex 0.177.3 delivers application context as a separate developer message
      // on both new and resumed chats. Omit the field entirely for Default.
      ...(spec.progressNote ? { additionalContext: { prompter_progress: { kind: 'application', value: spec.progressNote } } } : {}),
    });
    const params = compacting || review ? null : paramsFor(text);
    planDue = null;
    let r;
    try {
      r = compacting ? await rpc.request('thread/compact/start', { threadId })
        : review ? await rpc.request('review/start', { threadId, target: review[1] && review[1].trim() ? { type: 'custom', instructions: review[1].trim() } : { type: 'uncommittedChanges' } })
          : await rpc.request('turn/start', params);
      // A CLI that reports the compaction without a turn around it (not seen in the source, but
      // the turn must not wait for ever on one): the compaction's own notice ends it, a moment later.
      if (compacting) compactDone = () => { compactDone = null; setTimeout(() => turnDone && turnDone({ status: 'completed' }), 3000).unref(); };
    }
    catch (e) { turnDone = null; emit({ type: 'result', isError: true, result: String(e.message || e), durationMs: Date.now() - started, usage: { ...total }, sessionId: threadId }); return 1; }
    named(r);
    // Stopped: the CLI ends the turn as interrupted; one that does not say so in time is taken as ended.
    const onAbort = () => setTimeout(() => turnDone && turnDone({ status: 'interrupted' }), 8000).unref();
    signal.addEventListener('abort', onAbort, { once: true });
    let t = await done; turnDone = null; compactDone = null;
    // A plan to approve: its answer starts the thread's next turn inside this same reply.
    while (planDue && !signal.aborted && str(t.status) !== 'failed' && str(t.status) !== 'interrupted') {
      const next = await proposePlan();
      if (!next) break;
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: next }] } });
      const again = new Promise(res => { turnDone = res; });
      turnId = null; turnIds.clear(); endedEarly.clear();
      try { named(await rpc.request('turn/start', paramsFor(next))); }
      catch (e) { turnDone = null; fatal = String(e.message || e); t = { status: 'failed' }; break; }
      t = await again; turnDone = null;
    }
    signal.removeEventListener('abort', onAbort);
    if (compacting && !lastMessage && compactSeen) lastMessage = 'Conversation compacted';
    for (const [id, s] of streamed) { streamed.delete(id); if (s.kind === 'text' && s.text) { lastMessage = s.text; assistant({ type: 'text', text: s.text, itemId: id }); } }
    compactSummary();
    await reportLimits();
    return finish(t, started);
  }

  /** Puts the plan to the user; returns the message the thread gets next, or null when the reply ends here. */
  async function proposePlan() {
    const plan = planDue; planDue = null;
    openIn(MAIN, plan.id, 'ExitPlanMode', { plan: plan.text });
    lastMessage = plan.text;
    const d = askable ? await ask('ExitPlanMode', { plan: plan.text }, { toolUseId: plan.id, noAlways: true }) : null;
    if (!d || signal.aborted) { resultTo(MAIN, plan.id, 'Plan ready', false); return null; } // nobody to ask: the plan is the reply
    if (!d.allow) {
      const why = (/\bsaid: ([\s\S]+)$/.exec(str(d.message)) || [])[1];
      resultTo(MAIN, plan.id, why ? `Not approved: ${why.trim()}` : 'Plan not approved', true);
      return why && why.trim() ? why.trim() : null; // with a reason the model plans again
    }
    resultTo(MAIN, plan.id, 'Plan approved', false);
    if (mode === 'plan') mode = 'acceptEdits'; // the window moves the chat there as well (docs/PROVIDERS.md)
    return IMPLEMENT;
  }

  // Sub-agents that still run when the reply ends: the bridge stays (ending it would end the CLI
  // and them with it) until they are done, the user stops the turn, or sends the next message.
  // guess: when one reports back, the CLI may start a turn of the session by itself; that turn's
  // items show as they come and its end is a result of its own (autoTurn in onNotification).
  // One that says nothing for 15 minutes is taken as gone.
  async function settle() {
    const running = () => autoTurn || asking > 0 || [...kids.values()].some(k => k.running); // a question card still up counts: its answer starts the next turn
    while (running() && !signal.aborted && !queue.length) {
      await new Promise(res => {
        const t = setTimeout(() => { kidsIdle = null; for (const [id, k] of kids) if (k.running) kidStop(id, 'stopped'); autoTurn = null; res(); }, 15 * 60e3); t.unref();
        const go = () => { clearTimeout(t); kidsIdle = null; wake = null; signal.removeEventListener('abort', go); res(); };
        kidsIdle = go; wake = go; signal.addEventListener('abort', go, { once: true });
      });
    }
    kidsIdle = null;
  }

  // The folder's skills, as slash commands of the chat (source: skills/list { cwds } ->
  // { data: [{ cwd, skills: [{ name, description, shortDescription?, path, enabled }] }] }; no
  // model call). Never holds the turn up.
  async function loadCommands() {
    let found = [];
    try {
      const r = await Promise.race([rpc.request('skills/list', { cwds: [spec.cwd] }), new Promise(res => setTimeout(() => res(null), 3000).unref())]);
      for (const e of r && Array.isArray(r.data) ? r.data : []) for (const k of e && Array.isArray(e.skills) ? e.skills : []) {
        if (!k || k.enabled === false || !/^[\w:.-]{1,80}$/.test(str(k.name)) || !str(k.path) || found.some(x => x.name === k.name) || COMMANDS.some(c => c.name === k.name)) continue;
        found.push({ name: k.name, path: k.path, description: (str(k.shortDescription) || str(k.interface && k.interface.shortDescription) || str(k.description)).replace(/\s+/g, ' ').slice(0, 200) });
      }
    } catch {}
    skills = found;
    emit({ type: 'commands', commands: [...COMMANDS, ...found.map(k => ({ name: k.name, description: k.description, argumentHint: '' }))] });
  }

  // The plan's windows after the turn (account/rateLimits/read: no model call), for the sidebar.
  // Before the result, so they are in while the turn is still followed. Never holds the turn up long.
  async function reportLimits() {
    try {
      const r = await Promise.race([rpc.request('account/rateLimits/read'), new Promise(res => setTimeout(() => res(null), 3000).unref())]);
      const windows = r ? limitsOf(r.rateLimits, r.rateLimitsByLimitId, Date.now()).filter(w => w.percent != null) : [];
      if (windows.length) emit({ type: 'ratelimits', windows, source: 'codex' });
    } catch {}
  }

  async function interrupt() {
    if (!threadId || !turnId || !turnDone) return; // no turn running
    try { await rpc.request('turn/interrupt', { threadId, turnId }); } catch {}
  }

  async function initialize(connection) {
    await connection.request('initialize', { clientInfo: { name: 'prompter', title: 'Prompter', version: String(spec.clientVersion || '') }, capabilities: { experimentalApi: true, requestAttestation: false } });
    connection.notify('initialized');
  }

  async function run() {
    signal.addEventListener('abort', () => { interrupt(); }, { once: true });
    await initialize(rpc);
    // source: ThreadStartParams / ThreadResumeParams { baseInstructions, developerInstructions }.
    const common = { cwd: spec.cwd, ...policy(), approvalsReviewer: 'user', ...(spec.model ? { model: spec.model } : {}), ...(fast ? { serviceTier: FAST_TIER } : {}), ...(spec.developerInstructions ? { developerInstructions: spec.developerInstructions } : {}), ...(spec.baseInstructions ? { baseInstructions: spec.baseInstructions } : {}) };
    resumed = !!threadId;
    if (!threadId) return continueThread(await rpc.request('thread/start', { ...common, experimentalRawEvents: true }));
    let resumedThread;
    try {
      resumedThread = await rpc.request('thread/resume', { threadId, ...common, excludeTurns: true });
    } catch (e) {
      // Only recover before turn/start. Never replay a prompt after a transport failure.
      if (!/already has an active writer/i.test(e.message) || signal.aborted) throw e;
      if (!spec.proxyCommand) throw new Error('This chat is open in another Codex client. Close it there and retry.');
      const belongs = id => !!id && (id === threadId || kids.has(id) || id === predicting?.tid);
      return require('./daemon').resumeOnDaemon({
        command: spec.proxyCommand, cwd: spec.cwd, threadId, initialize, signal,
        onNotification(method, p) {
          const id = method === 'thread/started' ? p?.thread?.parentThreadId : p?.threadId;
          if (belongs(id)) onNotification(method, p);
        },
        onRequest(method, p, id) {
          if (!belongs(p?.threadId)) throw new Error('Unrelated Codex thread');
          return onRequest(method, p, id);
        },
      }, (connection, r) => { rpc = connection; return continueThread(r); });
    }
    return continueThread(resumedThread);
  }

  async function continueThread(r) {
    const th = r && r.thread;
    if (!th || !str(th.id)) throw new Error('Codex started no thread');
    threadId = th.id;
    if (!model && str(r.model)) model = r.model;
    // source: ThreadStartResponse / ThreadResumeResponse { thread, model, serviceTier, cwd, ... }.
    emit({ type: 'init', sessionId: threadId, model: model || undefined, cwd: str(r.cwd) || spec.cwd, permissionMode: mode, ...(fast ? { fastMode: 'on' } : {}) });
    // A skill named by the first message must be known before it is sent.
    if (/^\/(?!compact\b|review\b)[\w:.-]+/.test(spec.text)) await loadCommands(); else loadCommands();
    let code = await turn(forMain(spec.text));
    await settle();
    if (code === 0) await suggest();
    // Messages sent into the turn that came too late to steer it: the thread's next turns.
    // Stopped while waiting for input (runs.js ends an idle turn whose input it closed): done.
    signal.addEventListener('abort', () => { if (wake) wake(); }, { once: true });
    for (;;) {
      if (signal.aborted) return queue.length ? 130 : code;
      if (!queue.length) {
        if (inputDone) return code;
        await new Promise(res => { wake = res; });
        wake = null;
        continue;
      }
      const next = queue.shift();
      if (!next.quiet) emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: next.text }] }, pushed: true });
      // It went to the sub-agent itself: the session's agent has nothing to answer, so this
      // "turn" ends at once (runs.js waits for a result after every message it sent in), and
      // the sub-agent is waited for like any other that runs after a reply.
      if (await toAgent(next.text)) { emit({ type: 'result', isError: false, result: '', durationMs: 0, usage: { ...total }, sessionId: threadId }); code = 0; await settle(); continue; }
      code = await turn(forMain(next.text));
      await settle();
      if (code === 0) await suggest();
    }
  }

  // ---- a message for one sub-agent ("Message this agent" on its row)
  // A sub-agent is a thread of this connection, so the message goes to it directly: into its
  // running turn (turn/steer with its thread id), or as its next turn when it has ended one.
  // source: thread_input.rs can_accept_direct_input: allowed unless the thread is a spawned
  // sub-agent of the v2 multi-agent runtime ("direct app-server input is not allowed for
  // multi-agent v2 sub-agents"). Then, and for a sub-agent this process does not know (a turn
  // started later), the session's agent passes it on with its own tool, as Claude Code's does:
  // forMain() says which tools those are (collab `send_input`; v2 `send_message` /
  // `followup_task`, protocol/src/openai_models.rs). That the model does so is not verified.
  const agentMsg = text => { const m = AGENT_MSG.exec(String(text || '').trim()); return m ? { title: m[1], id: m[2], text: m[3] } : null; };
  async function toAgent(text) {
    const a = agentMsg(text), k = a ? kids.get(a.id) : null;
    if (!k || signal.aborted) return false;
    const input = [{ type: 'text', text: a.text, text_elements: [] }];
    try {
      if (k.running && k.turn) await rpc.request('turn/steer', { threadId: a.id, input, expectedTurnId: k.turn });
      else await rpc.request('turn/start', { threadId: a.id, input });
    } catch { return false; }
    subEmit(a.id, { role: 'user', content: [{ type: 'text', text: a.text }] });
    return true;
  }
  /** The same message for the session's agent to pass on, naming Codex's tools and the sub-agent as Codex knows it. */
  function forMain(text) {
    const a = agentMsg(text); if (!a) return text;
    const k = kids.get(a.id), who = [`thread id ${a.id}`, k && k.path ? `path ${k.path}` : '', k && k.agent ? `name ${k.agent}` : ''].filter(Boolean).join(', ');
    return `Message from me for the agent "${a.title}" (${who}):\n\n${a.text}\n\nPass this on to that agent now with your tool for messaging an agent (send_message, followup_task or send_input), word for word. If it has already finished, that continues it. Then carry on with what you were doing.`;
  }

  // ---- the suggested next message (the `suggestion` event; Tab in the message box takes it)
  // The app-server's own request for it answers "thread/prediction/request is not implemented
  // yet" (message_processor.rs), but it has what a prediction needs: thread/fork with
  // `experimentalPredictionMode` ("Start from the loaded parent's effective config, tools,
  // environments, and persisted history to maximize prompt-cache reuse. Requires a loaded,
  // persisted parent and `ephemeral: true`"; no config overrides, no turn cutoff). So: an
  // ephemeral fork of this thread, never written to disk, asked one question on the cached
  // conversation. One small model request on the user's plan, as the other providers make, only
  // after a reply read from a warm cache, and given up when a message comes in or the input
  // ends. Read from the source, not tried against a CLI; any failure just means no suggestion.
  let predicting = null; // { tid, note(method, params) } while the fork answers
  async function suggest() {
    const u = lastCall;
    if (!spec.suggest || signal.aborted || queue.length || inputDone || !u || !(u.cached > 0) || u.input - u.cached + u.output > WARM_MAX_UNCACHED) return;
    let stop;
    const stopped = new Promise(res => { stop = res; });
    const t = setTimeout(stop, 20000); t.unref();
    wake = stop; signal.addEventListener('abort', stop, { once: true });
    try {
      const f = await Promise.race([rpc.request('thread/fork', { threadId, ephemeral: true, experimentalPredictionMode: true, excludeTurns: true }), stopped]);
      const tid = f && f.thread && str(f.thread.id);
      if (!tid || tid === threadId) return;
      let text = '', tools = false, turn = null, end;
      const ended = new Promise(res => { end = res; });
      predicting = { tid, note(method, p) {
        if (method === 'turn/started') turn = str(p.turn && p.turn.id) || turn;
        else if (method === 'item/completed' && p.item && p.item.type === 'agentMessage') text = str(p.item.text);
        else if (method === 'item/started' && p.item && p.item.type !== 'agentMessage' && p.item.type !== 'reasoning' && p.item.type !== 'userMessage') tools = true;
        else if (method === 'thread/tokenUsage/updated' && p.tokenUsage && p.tokenUsage.last) addCost(model, p.tokenUsage.last);
        else if (method === 'turn/completed') end(true);
      } };
      const r = await Promise.race([rpc.request('turn/start', { threadId: tid, input: [{ type: 'text', text: SUGGEST_PROMPT, text_elements: [] }], approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false }, effort: 'low', summary: 'none' }), stopped]);
      if (r && r.turn && str(r.turn.id)) turn = r.turn.id;
      const done = await Promise.race([ended, stopped]);
      if (!done) { if (turn) rpc.request('turn/interrupt', { threadId: tid, turnId: turn }).catch(() => {}); return; }
      const line = text.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
      if (line && !tools && line.length <= 120 && !line.includes('\n') && !queue.length && !signal.aborted) emit({ type: 'suggestion', text: line });
    } catch {} finally {
      clearTimeout(t); signal.removeEventListener('abort', stop);
      if (wake === stop) wake = null;
      predicting = null;
    }
  }

  return {
    run: async () => { try { return await run(); } finally { ended = true; for (const e of execs.values()) clearTimeout(e.timer); } },
    onNotification, onRequest,
    id: () => threadId,
    async push(text, now, id) {
      // For one sub-agent, while the session's own turn runs: straight to its thread when that
      // is possible (toAgent). Between turns it takes the queue's way, which ends with a result.
      if (turnDone && await toAgent(text)) { emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, pushed: true }); return; }
      // Into the running turn (turn/steer): Codex takes it at its next step. "Send now" interrupts
      // the turn first and sends it as the next one. Without a running turn it is the next turn.
      if (turnDone && turnId && !now) {
        try {
          await rpc.request('turn/steer', { threadId, input: inputOf(forMain(text)), expectedTurnId: turnId });
          emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, pushed: true });
          return;
        } catch {}
      }
      queue.push({ text, id });
      if (now && turnDone) interrupt();
      if (wake) wake();
    },
    /** Take back a message that still waits for its turn. */
    retract(id) { const i = queue.findIndex(q => q.id === id); if (i >= 0) queue.splice(i, 1); return i >= 0; },
    setMode(m) { if (MODES[m]) mode = m; }, // applies from the next turn on (turn/start's overrides), and to approvals now
    inputEnded() { inputDone = true; if (wake) wake(); },
  };
}

module.exports = { createSession, jsonrpcVersion: false, hunksOf, filesOf, patchText, MODES, COMMANDS, IMPLEMENT };
