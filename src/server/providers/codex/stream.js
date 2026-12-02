'use strict';
// Translates `codex exec --json` JSONL events into Prompter's UI events.
//
// Event schema (codex-rs/exec/src/exec_events.rs): thread.started { thread_id }, turn.started,
// turn.completed { usage }, turn.failed { error }, error { message } and item.started /
// item.updated / item.completed { item: { id, type, ... } } with item types agent_message,
// reasoning, command_execution, file_change, mcp_tool_call, collab_tool_call, web_search,
// todo_list and error.
//
// The JSONL stream has no text deltas (items arrive complete), so no `delta` events are emitted,
// and thread.started carries neither the model nor the folder. Unknown lines and items are ignored.

const { shellString, webSearchInput, itemText } = require('./tools');

const assistant = block => ({ type: 'assistant', message: { role: 'assistant', content: [block] } });
const result = (id, content, isError) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: String(content ?? ''), is_error: !!isError }] } });
const str = v => (typeof v === 'string' ? v : '');
const KIND = { add: 'Add', delete: 'Delete', update: 'Update' };

function createTurnParser() {
  const opened = new Set();   // tool_use ids already shown
  const todoSeen = new Map(); // todo_list item id -> { json, n }
  let startedAt = null, lastMessage = '', lastNotice = '', failed = false;

  // Shows the tool_use once, whichever of started / updated / completed comes first.
  function open(events, id, name, input) {
    if (opened.has(id)) return;
    opened.add(id);
    events.push(assistant({ type: 'tool_use', id, name, input }));
  }

  function onItem(phase, item, events) {
    const id = str(item.id) || `item_${opened.size}`;
    const done = phase === 'item.completed';
    switch (item.type) {
      case 'agent_message':
        if (done && str(item.text)) { lastMessage = item.text; events.push(assistant({ type: 'text', text: item.text })); }
        break;
      case 'reasoning':
        if (done && str(item.text)) events.push(assistant({ type: 'thinking', thinking: item.text }));
        break;
      case 'command_execution':
        open(events, id, 'Bash', { command: shellString(str(item.command)) });
        if (done) events.push(result(id, str(item.aggregated_output), (typeof item.exit_code === 'number' && item.exit_code !== 0) || item.status === 'failed' || item.status === 'declined'));
        break;
      case 'file_change': {
        // Only paths and kinds are reported here, not the patch text (the rollout has it).
        const changes = (Array.isArray(item.changes) ? item.changes : []).filter(c => c && typeof c === 'object').map(c => ({ path: str(c.path), kind: str(c.kind) }));
        const patch = changes.map(c => `*** ${KIND[c.kind] || 'Update'} File: ${c.path}`).join('\n');
        open(events, id, 'apply_patch', { patch, changes });
        if (done || item.status === 'completed' || item.status === 'failed') events.push(result(id, item.status === 'failed' ? 'Patch failed' : patch || 'Patch applied', item.status === 'failed'));
        break;
      }
      case 'mcp_tool_call':
        open(events, id, `mcp__${str(item.server) || 'server'}__${str(item.tool) || 'tool'}`, item.arguments && typeof item.arguments === 'object' ? item.arguments : {});
        if (done) {
          const r = item.result && typeof item.result === 'object' ? item.result : null;
          const text = item.error && str(item.error.message) ? item.error.message : r ? itemText(r.content) || (r.structured_content != null ? JSON.stringify(r.structured_content) : '') : '';
          events.push(result(id, text, item.status === 'failed' || !!item.error));
        }
        break;
      case 'web_search':
        if (!done && !str(item.query) && !(item.action && (item.action.query || item.action.queries))) break; // wait for the query
        open(events, id, 'WebSearch', webSearchInput(item.action, str(item.query)));
        if (done) events.push(result(id, '', false));
        break;
      case 'todo_list': {
        // exec reports only done / not done per step. Each change is a new TodoWrite step.
        const todos = (Array.isArray(item.items) ? item.items : []).filter(t => t && typeof t === 'object').map(t => ({ content: str(t.text), status: t.completed ? 'completed' : 'pending' }));
        const json = JSON.stringify(todos), seen = todoSeen.get(id) || { json: null, n: 0 };
        if (json === seen.json || !todos.length) break;
        const useId = seen.n ? `${id}:${seen.n}` : id;
        todoSeen.set(id, { json, n: seen.n + 1 });
        events.push(assistant({ type: 'tool_use', id: useId, name: 'TodoWrite', input: { todos } }), result(useId, 'Plan updated', false));
        break;
      }
      case 'collab_tool_call':
        open(events, id, `collab_${str(item.tool) || 'agent'}`, { prompt: str(item.prompt), agents: Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [] });
        if (done) events.push(result(id, str(item.status), item.status === 'failed'));
        break;
      case 'error': // non-fatal notice; kept as the message of a failure that follows without one
        if (str(item.message)) lastNotice = item.message;
        break;
      default:
    }
  }

  return function parseLine(line) {
    const out = { events: [] };
    let ev; try { ev = JSON.parse(line); } catch { return out; }
    if (!ev || typeof ev !== 'object') return out;
    try {
      if (startedAt === null) startedAt = Date.now();
      if (ev.type === 'thread.started' && str(ev.thread_id)) {
        out.sessionId = ev.thread_id;
        out.events.push({ type: 'init', sessionId: ev.thread_id });
      } else if (ev.type === 'turn.started') {
        startedAt = Date.now(); failed = false;
      } else if ((ev.type === 'item.started' || ev.type === 'item.updated' || ev.type === 'item.completed') && ev.item && typeof ev.item === 'object') {
        onItem(ev.type, ev.item, out.events);
      } else if (ev.type === 'turn.completed') {
        const u = ev.usage && typeof ev.usage === 'object' ? ev.usage : {};
        const cached = Number(u.cached_input_tokens) || 0;
        // Codex counts cached tokens inside input_tokens; the UI's (Anthropic-style) usage keeps them apart.
        const usage = { input_tokens: Math.max(0, (Number(u.input_tokens) || 0) - cached), output_tokens: Number(u.output_tokens) || 0, cache_read_input_tokens: cached };
        out.events.push({ type: 'result', isError: false, result: lastMessage, usage, durationMs: Date.now() - startedAt });
      } else if (ev.type === 'turn.failed' || ev.type === 'error') {
        const message = str(ev.type === 'error' ? ev.message : ev.error && ev.error.message) || lastNotice || 'Codex reported an error';
        // Stream retries are reported as `error` events too ("Reconnecting... 2/5"); unverified wording,
        // so only an obvious retry notice is skipped. A turn.failed after an error isn't reported twice.
        if (ev.type === 'error' && /^re-?connecting\b/i.test(message)) { lastNotice = message; return out; }
        if (!failed) out.events.push({ type: 'result', isError: true, result: message, durationMs: Date.now() - startedAt });
        failed = true;
      }
    } catch { /* defensive: a malformed event never breaks the turn */ }
    return out;
  };
}

module.exports = { createTurnParser };
