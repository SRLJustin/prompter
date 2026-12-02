'use strict';
// Gemini CLI tool calls -> the tool names and inputs Prompter's UI renders (the Claude Code ones).
// One mapping for both the live stream (stream.js) and saved sessions (sessions.js).
//
// Names and parameter names are from packages/core/src/tools/definitions/base-declarations.ts
// (v0.71): grep is `grep_search` there (`search_file_content` in older versions), folders are
// `dir_path` (older: `path`), read_file takes `file_path` (older: `absolute_path`). Both spellings
// are accepted. Unknown tools (MCP tools, read_many_files, ask_user, ...) keep their name and args.

const str = v => (typeof v === 'string' ? v : v == null ? undefined : String(v));
const first = (o, ...keys) => { for (const k of keys) if (o[k] != null && o[k] !== '') return o[k]; return undefined; };
/** Drops undefined values so the UI doesn't show empty fields. */
const compact = o => { const out = {}; for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v; return out; };

const MAP = {
  run_shell_command: a => ['Bash', { command: str(a.command), description: str(a.description) }],
  read_file: a => {
    // start_line / end_line are 1-based and inclusive; older versions sent offset / limit directly.
    const start = Number(a.start_line), end = Number(a.end_line);
    const offset = Number.isFinite(start) && a.start_line != null ? start : a.offset;
    const limit = Number.isFinite(end) && a.end_line != null ? Math.max(1, end - (Number.isFinite(start) && a.start_line != null ? start : 1) + 1) : a.limit;
    return ['Read', { file_path: str(first(a, 'file_path', 'absolute_path', 'path')), offset, limit }];
  },
  write_file: a => ['Write', { file_path: str(first(a, 'file_path', 'path')), content: str(a.content) || '' }],
  replace: a => ['Edit', { file_path: str(first(a, 'file_path', 'path')), old_string: str(a.old_string) || '', new_string: str(a.new_string) || '', replace_all: a.allow_multiple === true ? true : undefined }],
  glob: a => ['Glob', { pattern: str(a.pattern), path: str(first(a, 'dir_path', 'path')) }],
  grep_search: a => ['Grep', { pattern: str(a.pattern), path: str(first(a, 'dir_path', 'path')), glob: str(first(a, 'include_pattern', 'include')) }],
  list_directory: a => ['LS', { path: str(first(a, 'dir_path', 'path')) }],
  google_web_search: a => ['WebSearch', { query: str(a.query) }],
  web_fetch: a => {
    // web_fetch only takes a prompt with the URLs inside it; the first one is shown as the target.
    const prompt = str(a.prompt), url = str(a.url) || ((prompt || '').match(/https?:\/\/[^\s"'<>)\]]+/) || [''])[0].replace(/[.,;:!?]+$/, '') || undefined;
    return ['WebFetch', { url, prompt }];
  },
  write_todos: a => ['TodoWrite', {
    // Items are { description, status }; statuses (pending, in_progress, completed, cancelled,
    // blocked) are passed through as they are.
    todos: (Array.isArray(a.todos) ? a.todos : []).filter(t => t && typeof t === 'object').map(t => {
      const content = str(first(t, 'description', 'content', 'title')) || '';
      return { content, status: str(t.status) || 'pending', activeForm: content };
    }),
  }],
};
MAP.search_file_content = MAP.grep_search;
MAP.grep = MAP.grep_search;

/**
 * @param {string} name  Gemini tool name.
 * @param {object} args  Its arguments (anything else is treated as {}).
 * @returns {{ name: string, input: object }}
 */
function mapTool(name, args) {
  const n = typeof name === 'string' && name ? name : 'tool';
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (!Object.hasOwn(MAP, n)) return { name: n, input: a };
  try { const [mapped, input] = MAP[n](a); return { name: mapped, input: compact(input) }; }
  catch { return { name: n, input: a }; }
}

module.exports = { mapTool };
