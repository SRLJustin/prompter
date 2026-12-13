'use strict';
// Translates the CLI's `--output-format stream-json` lines into Prompter's UI events.
//
// UI events: init, delta {kind: start|text|thinking|usage|tick|stop}, assistant, user (with `detail`:
// what the CLI knows about a tool result beyond its text), sub (a subagent's message or its tool
// results, with the Agent tool_use id it belongs to), divider, note (a hook that failed, an API
// retry, a reply the safeguards stopped), task (a subagent, a workflow (with `wf`: its phases and agents, and `calls`: tool
// uses per agent) or other background task started, got on, or ended), bgtasks (how many
// background tasks run now), result, ratelimit. A user event with `pushed` is a message that was
// sent into the running turn, at the moment the CLI took it up.
// The parser also reports the session id, the slash command list and rate-limit info so the
// server can track them without knowing the CLI's format.

const { fromRateLimitEvent, snapshot } = require('./limits');
// The request id of a control request that takes a sent-in message back, before the message's uuid.
const RETRACT_REQ = 'prompter-retract-';

// What a subagent's line says beyond its message: when it was written (`ts`: the start of a tool
// call, the arrival of its result; the agent's row shows from it how long each step took and when
// the agent was last heard from) and the API error that made the CLI write it (`error`: a usage
// limit that stopped the agent). The stream names the error `error`, a transcript `apiError`.
const subMeta = (ts, error) => ({ ...(typeof ts === 'string' && ts ? { ts } : {}), ...(typeof error === 'string' && error ? { error } : {}) });
const hunksOf = h => (Array.isArray(h) ? h.filter(x => x && Array.isArray(x.lines)).map(x => ({ oldStart: x.oldStart, newStart: x.newStart, lines: x.lines })) : []);
// ---- compaction: the CLI replaces the conversation so far by a summary and carries on in the
// same session. It marks the place with a compact_boundary record and hands the summary to the
// model as a user message. Neither is something the user wrote: the first is shown as a divider
// (with how much was dropped), the second folded under it.
const tokensK = n => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n));
/** The divider for a compact_boundary; `meta` is its compactMetadata (compact_metadata in the stream). */
function compactDivider(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const pre = Number(m.preTokens != null ? m.preTokens : m.pre_tokens) || 0, post = Number(m.postTokens != null ? m.postTokens : m.post_tokens) || 0;
  const size = pre ? ` ${String.fromCharCode(183)} ${tokensK(pre)}${post ? ` to ${tokensK(post)}` : ''} tokens` : '';
  // An automatic compaction is not a full context: the CLI compacts at its auto-compact window
  // (--autocompact), which can be far below the model's (400k for the 1M models, by its default).
  return { type: 'divider', text: `Conversation compacted${m.trigger === 'auto' ? ' automatically' : ''}${size}` };
}
const SUMMARY_START = 'This session is being continued from a previous conversation';
/** The summary text of a user message that is a compaction summary, else null. */
function compactSummary(rec) {
  const c = rec && rec.message && rec.message.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('') : '';
  if (!text || !(rec.isCompactSummary || text.startsWith(SUMMARY_START))) return null;
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, '').trim();
}

/**
 * The part of a tool result the model does not get as text (`tool_use_result` in the stream,
 * `toolUseResult` in a transcript) that the UI shows: the patch an edit made, with its line
 * numbers; the files a shell command changed; how an agent's run went. Whole file contents and
 * what the result's text already says are left out.
 */
function toolDetail(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const out = {}, files = [];
  if (Array.isArray(r.structuredPatch) && typeof r.filePath === 'string') { const hunks = hunksOf(r.structuredPatch); if (hunks.length) files.push({ path: r.filePath, hunks }); }
  const bd = r.bashEditDiff;
  if (bd && typeof bd === 'object') {
    for (const f of Array.isArray(bd.files) ? bd.files : []) { const hunks = hunksOf(f && f.hunks); if (hunks.length && typeof f.filePath === 'string') files.push({ path: f.filePath, hunks }); }
    if (Number(bd.moreFiles) > 0) out.moreFiles = Number(bd.moreFiles);
  }
  if (files.length) out.files = files;
  if (r.type === 'create' || r.type === 'update') out.kind = r.type;
  if (r.userModified === true) out.userModified = true;
  if (r.interrupted === true) out.interrupted = true;
  if (typeof r.returnCodeInterpretation === 'string' && r.returnCodeInterpretation) out.exitNote = r.returnCodeInterpretation;
  if (typeof r.backgroundTaskId === 'string') out.backgroundTaskId = r.backgroundTaskId;
  if (typeof r.agentId === 'string') {
    const a = { id: r.agentId };
    for (const [k, v] of [['model', r.resolvedModel], ['tokens', r.totalTokens], ['tools', r.totalToolUseCount], ['durationMs', r.totalDurationMs], ['status', r.status]]) if (typeof v === 'string' || typeof v === 'number') a[k] = v;
    out.agent = a;
  }
  return Object.keys(out).length ? out : null;
}
const hasToolResult = m => Array.isArray(m && m.content) && m.content.some(b => b && b.type === 'tool_result');

// A workflow task's progress (the Workflow tool: a script that runs many agents): its phases and
// what each of its agents is at. The CLI sends the whole list each time; only what the window
// shows is passed on.
function workflowProgress(list) {
  if (!Array.isArray(list)) return null;
  const phases = [], agents = [], str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined), num = v => (Number.isFinite(v) ? v : undefined);
  for (const x of list) {
    if (!x || typeof x !== 'object' || !Number.isFinite(x.index)) continue;
    if (x.type === 'workflow_phase') phases.push({ index: x.index, title: str(x.title, 200) || '' });
    else if (x.type === 'workflow_agent') agents.push({ index: x.index, label: str(x.label, 200) || '', phase: num(x.phaseIndex), state: str(x.state, 40) || '', model: str(x.model, 80), tokens: num(x.tokens), tools: num(x.toolCalls), ms: num(x.durationMs), last: str(x.lastToolSummary, 200) || str(x.lastToolName, 80) });
  }
  return phases.length || agents.length ? { phases, agents } : null;
}
// The API's safeguards cut a reply short (a tool call may be left half written and fail as
// unparsable) and the CLI answers the message again with another model, for the rest of the
// session. `from` and `to` are the two models: the window shows which one the chat runs on now.
// The stream names its fields in snake_case, the transcript in camelCase.
function refusalNote(ev) {
  const pick = (a, b) => [ev[a], ev[b]].find(v => typeof v === 'string' && v) || '';
  const from = pick('original_model', 'originalModel'), to = pick('fallback_model', 'fallbackModel'), cat = pick('api_refusal_category', 'apiRefusalCategory');
  return { type: 'note', kind: 'refusal', bad: true, title: `Reply stopped by the model's safeguards${cat ? ` (${cat})` : ''}${to ? `, retried with ${to}` : ''}`, text: String(ev.content || pick('api_refusal_explanation', 'apiRefusalExplanation')).trim().slice(0, 4000), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(ev.uuid ? { uuid: ev.uuid } : {}) };
}
function createTurnParser() {
  let replays = 0; // user messages the CLI echoed (live input): the first is the turn's own prompt
  return function parseLine(line) {
    const out = { events: [] };
    let ev; try { ev = JSON.parse(line); } catch { return out; }
    if (ev.session_id) out.sessionId = ev.session_id;
    // The answer to taking back a message sent into the turn (index.js liveRetractLine).
    if (ev.type === 'control_response') {
      const r = ev.response || {}, rid = String(r.request_id || '');
      if (rid.startsWith(RETRACT_REQ)) out.events.push({ type: 'retracted', id: rid.slice(RETRACT_REQ.length), ok: r.subtype === 'success' && !!(r.response && r.response.cancelled === true) });
      return out;
    }
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (Array.isArray(ev.slash_commands)) out.commands = ev.slash_commands;
      out.events.push({ type: 'init', sessionId: ev.session_id, model: ev.model, cwd: ev.cwd, permissionMode: ev.permissionMode, fastMode: ev.fast_mode_state, fastDisabled: ev.fast_mode_disabled_reason || null, outputStyle: ev.output_style });
    } else if (ev.type === 'stream_event') {
      if (ev.parent_tool_use_id) return out;
      const se = ev.event || {};
      if (se.type === 'message_start') out.events.push({ type: 'delta', kind: 'start', id: se.message && se.message.id });
      else if (se.type === 'content_block_delta' && se.delta) {
        if (se.delta.type === 'text_delta') out.events.push({ type: 'delta', kind: 'text', text: se.delta.text });
        else if (se.delta.type === 'thinking_delta') out.events.push({ type: 'delta', kind: 'thinking', text: se.delta.thinking });
        // Tool input being written: nothing to show, but it counts toward the live token counter.
        else if (se.delta.type === 'input_json_delta' && se.delta.partial_json) out.events.push({ type: 'delta', kind: 'tick', chars: se.delta.partial_json.length });
      }
      // The API's own count of this message's output tokens so far (exact).
      else if (se.type === 'message_delta') {
        if (se.usage && se.usage.output_tokens > 0) out.events.push({ type: 'delta', kind: 'usage', output: se.usage.output_tokens });
        // Why the message ended: 'end_turn' means the agent has nothing more to do for now.
        if (se.delta && typeof se.delta.stop_reason === 'string') out.events.push({ type: 'delta', kind: 'stop', reason: se.delta.stop_reason });
      }
    } else if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
      // Normalized here: this event's utilization is a 0..1 fraction, get_usage's is 0..100.
      out.rateLimit = snapshot(fromRateLimitEvent(ev.rate_limit_info), 'rate_limit_event');
    } else if (ev.type === 'assistant' || ev.type === 'user') {
      // A subagent's messages, and the results of its tool calls (its prompt is the Agent step's brief).
      if (ev.parent_tool_use_id) { if (ev.type === 'assistant' || hasToolResult(ev.message)) out.events.push({ type: 'sub', parent: ev.parent_tool_use_id, message: ev.message, ...subMeta(ev.timestamp, ev.error || ev.apiError) }); return out; }
      // Live input: the CLI repeats a message when it takes it up. The turn's prompt is already
      // shown; one sent into the running turn (`pushed`) shows from here on.
      if (ev.type === 'user' && ev.isReplay) {
        if (replays++ === 0) return out;
        out.events.push({ type: 'user', message: ev.message, uuid: ev.uuid || null, ...(typeof ev.timestamp === 'string' ? { ts: ev.timestamp } : {}), pushed: true });
        return out;
      }
      const summary = ev.type === 'user' ? compactSummary(ev) : null;
      if (summary != null) { out.events.push({ type: 'compact', text: summary, uuid: ev.uuid || null }); return out; }
      const detail = ev.type === 'user' ? toolDetail(ev.tool_use_result) : null;
      // Injected user messages (skill instructions, notices) are not the user's: flagged for the UI.
      out.events.push({ type: ev.type, message: ev.message, uuid: ev.uuid || null, ...(typeof ev.timestamp === 'string' ? { ts: ev.timestamp } : {}), ...(ev.isSynthetic || ev.isMeta ? { meta: true } : {}), ...(ev.sourceToolUseID ? { source: ev.sourceToolUseID } : {}), ...(detail ? { detail } : {}) });
    } else if (ev.type === 'system' && typeof ev.task_id === 'string' && /^task_(started|progress|updated|notification)$/.test(ev.subtype || '')) {
      // status: started, progress, or how it ended (completed, failed, stopped...).
      const status = ev.subtype === 'task_started' ? 'started' : ev.subtype === 'task_progress' ? 'progress' : ev.status || (ev.patch && ev.patch.status);
      const u = ev.usage && typeof ev.usage === 'object' ? ev.usage : {};
      const wf = workflowProgress(ev.workflow_progress), calls = Array.isArray(ev.workflow_agent_tool_calls) ? ev.workflow_agent_tool_calls.filter(c => c && Number.isFinite(c.index)).map(c => ({ index: c.index, tools: Number(c.toolCalls) || 0 })) : null;
      if (typeof status === 'string' && status) out.events.push({ type: 'task', id: ev.task_id, status, tool: ev.tool_use_id, kind: ev.task_type, agent: ev.subagent_type, description: ev.description, background: ev.is_backgrounded, tokens: u.total_tokens, tools: u.tool_uses, ...(wf ? { wf } : {}), ...(calls && calls.length ? { calls } : {}) });
    } else if (ev.type === 'system' && ev.subtype === 'background_tasks_changed' && Array.isArray(ev.tasks)) {
      // How many background tasks (agents, shell commands) the CLI has running now.
      out.events.push({ type: 'bgtasks', count: ev.tasks.length });
    } else if (ev.type === 'system' && ev.subtype === 'compact_boundary') {
      out.events.push(compactDivider(ev.compact_metadata || ev.compactMetadata));
    } else if (ev.type === 'system' && ev.subtype === 'hook_response' && ev.outcome && ev.outcome !== 'success') {
      const text = [ev.stderr, ev.stdout, ev.output].find(t => typeof t === 'string' && t.trim()) || '';
      out.events.push({ type: 'note', kind: 'hook', bad: true, title: `Hook ${ev.outcome}: ${ev.hook_name || ev.hook_event || 'hook'}`, text: text.trim().slice(0, 4000) });
    } else if (ev.type === 'system' && ev.subtype === 'api_retry') {
      out.events.push({ type: 'note', kind: 'retry', attempt: Number(ev.attempt) || 0, max: Number(ev.max_retries) || 0, text: typeof ev.error === 'string' ? ev.error : ev.error_status != null ? String(ev.error_status) : '' });
    } else if (ev.type === 'system' && ev.subtype === 'model_refusal_fallback') {
      out.events.push(refusalNote(ev));
    } else if (ev.type === 'prompt_suggestion' && typeof ev.suggestion === 'string' && ev.suggestion.trim()) {
      // What the user would most likely type next (--prompt-suggestions): Tab in the input takes it.
      out.events.push({ type: 'suggestion', text: ev.suggestion.trim().slice(0, 500) });
    } else if (ev.type === 'result') {
      out.events.push({ type: 'result', isError: ev.is_error, result: ev.result, cost: ev.total_cost_usd, durationMs: ev.duration_ms, subtype: ev.subtype, usage: ev.usage, modelUsage: ev.modelUsage });
    }
    return out;
  };
}

module.exports = { createTurnParser, RETRACT_REQ, subMeta, toolDetail, compactDivider, compactSummary, refusalNote };
