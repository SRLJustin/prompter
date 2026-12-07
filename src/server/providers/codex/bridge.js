'use strict';
// A chat turn of the Codex CLI over its app-server protocol (`codex app-server`, JSON-RPC on
// stdio), driven by ../../agent/bridge.js. Written from the CLI's source (codex-rs/app-server-protocol
// v2, codex-rs/exec/src/lib.rs, the Python SDK; rust-v0.174, December 2026), without a CLI to run
// against.
//
// What the app-server gives over `codex exec --json` (which receives the same events in process
// and passes only some on):
//  - a shell command's output while it runs (item/commandExecution/outputDelta, plain text);
//  - replies and reasoning summaries as they are written (item/agentMessage/delta,
//    item/reasoning/summaryTextDelta);
//  - approvals: commands, file changes, extra permissions and MCP tool calls the approval policy
//    asks about are put to the user in the chat (exec answers every one of them with a refusal);
//  - the patch of each file change, the plan as it changes, token usage per model call;
//  - messages sent into a running turn steer it (turn/steer), or start the next turn.
//
// The app-server leaves out JSON-RPC's "jsonrpc" member (app-server-protocol/src/rpc.rs). Thread ids
// are the rollout ids `codex resume <id>` takes, so sessions.js reads these sessions as before.

const { shellString, webSearchInput, itemText } = require('./tools');
const { limitsOf } = require('./limits');

// Prompter's permission modes -> sandbox and approval policy. Like the CLI's own presets: Read only
// and Workspace ask (on-request) when a command needs more than the sandbox allows, Ask also asks
// before any command not known to be safe (untrusted), Full access never asks.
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

  // A compaction is announced by its item (contextCompaction) and, in older CLIs, by
  // thread/compacted: one divider for both.
  let compactSeen = false;
  function compacted() { if (compactSeen) return; compactSeen = true; emit({ type: 'divider', text: 'Conversation compacted' }); if (compactDone) compactDone(); }
  let compactDone = null;
  const assistant = block => emit({ type: 'assistant', message: { role: 'assistant', ...(model ? { model } : {}), content: [block] } });
  const result = (id, content, isError, detail) => emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: String(content ?? ''), is_error: !!isError }] }, ...(detail ? { detail } : {}) });
  function open(id, name, input) { if (opened.has(id)) return; opened.add(id); assistant({ type: 'tool_use', id, name, input }); }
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
      case 'webSearch': return { name: 'WebSearch', input: webSearchInput(item.action, str(item.query)) };
      case 'imageView': return { name: 'Read', input: { file_path: str(item.path) } };
      case 'imageGeneration': return { name: 'ImageGeneration', input: { prompt: str(item.revisedPrompt) } };
      case 'collabAgentToolCall': return { name: 'Agent', input: { description: str(item.prompt).split('\n')[0] || str(item.tool), prompt: str(item.prompt), subagent_type: str(item.tool), model: str(item.model) || undefined } };
      default: return null;
    }
  }

  function onItem(phase, item) {
    if (!item || typeof item !== 'object') return;
    const id = str(item.id);
    items.set(id, item);
    const done = phase === 'completed';
    switch (item.type) {
      case 'agentMessage': {
        if (!done) return;
        const text = str(item.text) || (streamed.get(id) || {}).text || '';
        streamed.delete(id);
        if (text) { lastMessage = text; assistant({ type: 'text', text }); }
        return;
      }
      case 'reasoning': {
        if (!done) return;
        const text = (Array.isArray(item.summary) && item.summary.length ? item.summary : Array.isArray(item.content) ? item.content : []).filter(t => typeof t === 'string' && t.trim()).join('\n\n') || (streamed.get(id) || {}).text || '';
        streamed.delete(id);
        if (text.trim()) assistant({ type: 'thinking', thinking: text });
        return;
      }
      case 'plan': return; // the plan itself comes with turn/plan/updated
      case 'contextCompaction': if (done) compacted(); return;
      case 'userMessage': case 'hookPrompt': case 'sleep': case 'enteredReviewMode': case 'exitedReviewMode': case 'subAgentActivity': case 'functionCallOutput': return;
      default:
    }
    const use = toolUseOf(item);
    if (!use) return;
    open(id, use.name, use.input);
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
        if (imgs.length) emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }, ...imgs], is_error: failed || !!item.error }] } });
        else result(id, text, failed || !!item.error);
        return;
      }
      case 'dynamicToolCall': result(id, itemText(item.contentItems), failed || item.success === false); return;
      case 'webSearch': result(id, Array.isArray(item.results) ? item.results.map(r => (r && typeof r === 'object' ? [r.title, r.url].filter(Boolean).join('\n') : String(r))).join('\n\n') : '', false); return;
      case 'imageGeneration': result(id, str(item.savedPath) || str(item.failure) || '', failed || !!item.failure); return;
      case 'collabAgentToolCall': {
        const states = item.agentsStates && typeof item.agentsStates === 'object' ? Object.values(item.agentsStates).map(s => s && str(s.message)).filter(Boolean) : [];
        result(id, states.join('\n\n') || str(item.status), failed);
        return;
      }
      default: result(id, '', failed);
    }
  }

  function onNotification(method, p) {
    p = p && typeof p === 'object' ? p : {};
    // Only this thread: a subagent's threads (collab tools) have their own ids.
    if (p.threadId && threadId && p.threadId !== threadId) return;
    switch (method) {
      case 'item/started': onItem('started', p.item); return;
      case 'item/completed': onItem('completed', p.item); return;
      case 'item/agentMessage/delta': if (str(p.delta)) stream(str(p.itemId), 'text', p.delta); return;
      case 'item/reasoning/summaryTextDelta': if (str(p.delta)) stream(str(p.itemId), 'thinking', p.delta); return;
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
        result(useId, str(p.explanation) || 'Plan updated', false);
        return;
      }
      case 'thread/tokenUsage/updated': {
        const t = p.tokenUsage && p.tokenUsage.last;
        if (t) {
          const cached = Number(t.cachedInputTokens) || 0;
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
      case 'turn/started': if (p.turn && str(p.turn.id)) turnId = p.turn.id; return;
      case 'turn/completed': { const t = p.turn || {}; if (turnDone && (!turnId || !t.id || t.id === turnId)) turnDone(t); return; }
      default:
    }
  }

  // ---- what Codex asks for
  const accepted = always => ({ decision: always ? 'acceptForSession' : 'accept' });
  async function decide(toolName, input) {
    if (MODES[mode].approval === 'never') return { allow: true, always: false }; // switched to Full access meanwhile
    if (signal.aborted) return null;
    return ask(toolName, input);
  }
  async function onRequest(method, p) {
    p = p && typeof p === 'object' ? p : {};
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const net = p.networkApprovalContext && str(p.networkApprovalContext.host);
        const command = shellString(str(p.command)) || (items.get(str(p.itemId)) ? shellString(str(items.get(str(p.itemId)).command)) : '');
        const d = await decide('Bash', { command, description: [net && `Network access to ${net}`, str(p.reason)].filter(Boolean).join(': ') || undefined });
        if (!d) return { decision: 'cancel' };
        if (!d.allow) return { decision: 'decline' };
        return p.kind === 'humanCommand' ? { decision: 'accept' } : accepted(d.always);
      }
      case 'item/fileChange/requestApproval': {
        const it = items.get(str(p.itemId)), files = filesOf(it && it.changes);
        const d = await decide('apply_patch', { patch: patchText(files), changes: files.map(f => ({ path: f.path, kind: f.kind })), ...(str(p.reason) ? { description: p.reason } : {}) });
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
      case 'item/tool/requestUserInput': return { answers: {} };
      default: { const e = new Error(`Method not found: ${method}`); e.code = -32601; throw e; }
    }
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

  async function turn(text) {
    const started = Date.now();
    lastMessage = ''; fatal = null; turnId = null; compactSeen = false;
    const done = new Promise(res => { turnDone = res; });
    // /compact is the CLI's own compaction (thread/compact/start; it answers {} at once and
    // reports through the usual turn/* and item/* notifications), not a message to the model.
    const compacting = /^\/compact\s*$/.test(text);
    if (compacting && !resumed) { turnDone = null; emit({ type: 'result', isError: true, result: 'There is nothing to compact yet.', durationMs: 0, usage: { ...total }, sessionId: threadId }); return 1; }
    const params = { threadId, input: [{ type: 'text', text, text_elements: [] }], cwd: spec.cwd, approvalPolicy: policy().approvalPolicy, approvalsReviewer: 'user', sandboxPolicy: sandboxPolicy(), ...(spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}), summary: 'auto' };
    let r;
    try {
      r = compacting ? await rpc.request('thread/compact/start', { threadId }) : await rpc.request('turn/start', params);
      // A CLI that reports the compaction without a turn around it (not seen in the source, but
      // the turn must not wait for ever on one): the compaction's own notice ends it, a moment later.
      if (compacting) compactDone = () => { compactDone = null; setTimeout(() => turnDone && turnDone({ status: 'completed' }), 3000).unref(); };
    }
    catch (e) { turnDone = null; emit({ type: 'result', isError: true, result: String(e.message || e), durationMs: Date.now() - started, usage: { ...total }, sessionId: threadId }); return 1; }
    if (r && r.turn && str(r.turn.id)) turnId = r.turn.id;
    // Stopped: the CLI ends the turn as interrupted; one that does not say so in time is taken as ended.
    const onAbort = () => setTimeout(() => turnDone && turnDone({ status: 'interrupted' }), 8000).unref();
    signal.addEventListener('abort', onAbort, { once: true });
    const t = await done; turnDone = null; compactDone = null;
    signal.removeEventListener('abort', onAbort);
    if (compacting && !lastMessage && compactSeen) lastMessage = 'Conversation compacted';
    for (const [id, s] of streamed) { streamed.delete(id); if (s.kind === 'text' && s.text) { lastMessage = s.text; assistant({ type: 'text', text: s.text }); } }
    await reportLimits();
    const status = str(t.status);
    const err = t.error && str(t.error.message) ? [t.error.message, str(t.error.additionalDetails)].filter(Boolean).join('\n\n') : fatal;
    const usage = { ...total };
    const extra = { durationMs: Number(t.durationMs) > 0 ? Number(t.durationMs) : Date.now() - started, usage, sessionId: threadId, ...(model ? { modelUsage: { [model]: { inputTokens: usage.input_tokens + usage.cache_read_input_tokens, outputTokens: usage.output_tokens, cacheReadInputTokens: usage.cache_read_input_tokens, ...(ctxWindow ? { contextWindow: ctxWindow } : {}) } } } : {}) };
    if (status === 'interrupted' || signal.aborted) { emit({ type: 'result', isError: false, subtype: 'interrupted', result: lastMessage || 'Interrupted', ...extra }); return 130; }
    if (status === 'failed' || err) { emit({ type: 'result', isError: true, subtype: 'error', result: err || 'Codex reported an error', ...extra }); return 1; }
    emit({ type: 'result', isError: false, result: lastMessage, ...extra });
    return 0;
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

  async function run() {
    signal.addEventListener('abort', () => { interrupt(); }, { once: true });
    await rpc.request('initialize', { clientInfo: { name: 'prompter', title: 'Prompter', version: String(spec.clientVersion || '') }, capabilities: { experimentalApi: false, requestAttestation: false } });
    rpc.notify('initialized');
    const common = { cwd: spec.cwd, ...policy(), approvalsReviewer: 'user', ...(spec.model ? { model: spec.model } : {}), ...(spec.developerInstructions ? { developerInstructions: spec.developerInstructions } : {}) };
    resumed = !!threadId;
    const r = threadId ? await rpc.request('thread/resume', { threadId, ...common, excludeTurns: true }) : await rpc.request('thread/start', common);
    const th = r && r.thread;
    if (!th || !str(th.id)) throw new Error('Codex started no thread');
    threadId = th.id;
    if (!model && str(r.model)) model = r.model;
    emit({ type: 'init', sessionId: threadId, model: model || undefined, cwd: str(r.cwd) || spec.cwd, permissionMode: mode });
    let code = await turn(spec.text);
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
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: next.text }] }, pushed: true });
      code = await turn(next.text);
    }
  }

  return {
    run, onNotification, onRequest,
    id: () => threadId,
    async push(text, now) {
      // Into the running turn (turn/steer): Codex takes it at its next step. "Send now" interrupts
      // the turn first and sends it as the next one. Without a running turn it is the next turn.
      if (turnDone && turnId && !now) {
        try {
          await rpc.request('turn/steer', { threadId, input: [{ type: 'text', text, text_elements: [] }], expectedTurnId: turnId });
          emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, pushed: true });
          return;
        } catch {}
      }
      queue.push({ text });
      if (now && turnDone) interrupt();
      if (wake) wake();
    },
    setMode(m) { if (MODES[m]) mode = m; }, // applies from the next turn on (turn/start's overrides), and to approvals now
    inputEnded() { inputDone = true; if (wake) wake(); },
  };
}

module.exports = { createSession, jsonrpcVersion: false, hunksOf, filesOf, patchText, MODES };
