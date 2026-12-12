'use strict';
// Naming Codex's tools the way Prompter's UI renders them, shared by the live stream parser
// (stream.js) and the rollout reader (sessions.js):
//   shell commands -> Bash { command }, plan updates -> TodoWrite { todos }, web search ->
//   WebSearch { query }, MCP calls -> mcp__<server>__<tool>, apply_patch -> apply_patch { patch }.
// Codex's tool names changed over time (shell, container.exec, local_shell, shell_command,
// exec_command), so everything here is best-effort and never throws.

const { execStep } = require('./exec');

function isExec(p) {
  return (p.name === 'exec' || p.name === 'functions.exec') && !mcpName(p.name, p.namespace);
}

const SHELLS = /(^|[\\/])(ba|z|da|k)?sh(\.exe)?$/i;
const POWERSHELL = /(^|[\\/])(pwsh|powershell)(\.exe)?$/i;
const quoteArg = a => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : "'" + a.replace(/'/g, "'\\''") + "'");

/** An argv array (or a string) as one command line; `bash -lc <script>` becomes the script. */
function shellString(cmd) {
  if (typeof cmd === 'string') {
    // `codex exec --json` reports e.g. `/bin/bash -lc 'ls -la'`: show the script when it unwraps cleanly.
    const m = /^\S*?(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/.exec(cmd);
    return m && !m[2].includes(m[1]) ? m[2] : cmd;
  }
  if (!Array.isArray(cmd)) return '';
  const a = cmd.map(String);
  if (a.length === 3 && SHELLS.test(a[0]) && /^-l?c$/.test(a[1])) return a[2];
  if (a.length >= 3 && POWERSHELL.test(a[0]) && /^-command$/i.test(a[a.length - 2])) return a[a.length - 1];
  return a.map(quoteArg).join(' ');
}

const STATUS = { pending: 'pending', in_progress: 'in_progress', completed: 'completed' };
/** update_plan arguments ({ plan: [{ step, status }] }) -> TodoWrite todos. */
function todosFromPlan(plan) {
  return (Array.isArray(plan) ? plan : []).filter(s => s && typeof s === 'object')
    .map(s => ({ content: String(s.step ?? s.text ?? ''), status: STATUS[s.status] || 'pending' }));
}

function parseJson(s) { if (typeof s !== 'string') return s && typeof s === 'object' ? s : null; try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : null; } catch { return null; } }

function mcpName(name, namespace) {
  if (name.startsWith('mcp__')) return name;
  // Newer rollouts carry the server part in `namespace` ("mcp__<server>__"); unverified for every version.
  if (typeof namespace === 'string' && namespace.startsWith('mcp__')) return namespace + (namespace.endsWith('__') ? '' : '__') + name;
  return null;
}

/** A function_call / custom_tool_call / local_shell_call rollout payload -> a tool_use block. */
function toolUseFromCall(p) {
  const id = String(p.call_id || p.id || '');
  if (p.type === 'local_shell_call') return { type: 'tool_use', id, name: 'Bash', input: { command: shellString(p.action && p.action.command) } };
  const name = String(p.name || 'tool');
  if (isExec(p)) {
    const input = p.input ?? parseJson(p.arguments)?.input;
    if (typeof input === 'string') return { type: 'tool_use', id, ...execStep(input) };
  }
  if (p.type === 'custom_tool_call') {
    const text = typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? '');
    return { type: 'tool_use', id, name: mcpName(name, p.namespace) || name, input: name === 'apply_patch' ? { patch: text } : { input: text } };
  }
  const args = parseJson(p.arguments);
  const a = args || {};
  if (['shell', 'container.exec', 'local_shell', 'shell_command', 'exec_command'].includes(name)) {
    const command = shellString(a.command ?? a.cmd ?? '');
    if (command) return { type: 'tool_use', id, name: 'Bash', input: { command } };
  }
  if (name === 'update_plan') return { type: 'tool_use', id, name: 'TodoWrite', input: { todos: todosFromPlan(a.plan) } };
  if (name === 'apply_patch') return { type: 'tool_use', id, name: 'apply_patch', input: { patch: String(a.input ?? a.patch ?? p.arguments ?? '') } };
  if (name === 'web_search') return { type: 'tool_use', id, name: 'WebSearch', input: { query: String(a.query ?? '') } };
  // Starting a sub-agent is an Agent step, so what the sub-agent did shows inside it (sessions.js
  // attaches its rollout). The argument names are the collab tool's as far as they are known
  // (prompt / message, agent_type, model): unverified, anything else is shown as given.
  if (name === 'spawn_agent') {
    const prompt = String(a.prompt ?? a.message ?? a.task ?? a.input ?? '');
    return { type: 'tool_use', id, name: 'Agent', input: { description: prompt.split('\n')[0].slice(0, 120) || 'Sub-agent', prompt, subagent_type: String(a.agent_type ?? a.agent_role ?? a.role ?? 'agent'), ...(typeof a.model === 'string' && a.model ? { model: a.model } : {}) } };
  }
  return { type: 'tool_use', id, name: mcpName(name, p.namespace) || name, input: args || (p.arguments ? { arguments: String(p.arguments) } : {}) };
}

/** A web_search_call payload's action -> WebSearch input. */
function webSearchInput(action, query) {
  const a = action && typeof action === 'object' ? action : {};
  const q = query || a.query || (Array.isArray(a.queries) ? a.queries.join(' | ') : '') || a.url || a.pattern || '';
  return { query: String(q) };
}

const itemText = c => (Array.isArray(c) ? c.map(x => (x && typeof x.text === 'string' ? x.text : x && x.type ? `[${x.type}]` : '')).filter(Boolean).join('\n') : '');

/**
 * A function_call_output / custom_tool_call_output `output` -> { content, is_error }.
 * Seen forms: a plain string, a JSON string { output, metadata: { exit_code } } (older shells),
 * "Exit code: N\n...Output:\n..." (newer shells), an array of content items, or { content, success }.
 */
function toolResult(output) {
  let content = '', isError = false;
  if (typeof output === 'string') {
    content = output;
    const j = output.startsWith('{') ? parseJson(output) : null;
    if (j && typeof j.output === 'string') { content = j.output; isError = !!(j.metadata && typeof j.metadata.exit_code === 'number' && j.metadata.exit_code !== 0); }
    else { const m = /^Exit code: (-?\d+)/.exec(output); if (m) isError = m[1] !== '0'; }
  } else if (Array.isArray(output)) content = itemText(output);
  else if (output && typeof output === 'object') {
    content = typeof output.content === 'string' ? output.content : itemText(output.content || output.content_items) || (typeof output.body === 'string' ? output.body : '');
    isError = output.success === false;
  }
  return { content, is_error: isError };
}

module.exports = { isExec, shellString, todosFromPlan, toolUseFromCall, webSearchInput, toolResult, itemText };
