'use strict';
// How the Advanced options window presents the CLI's flags (flags.js parses `claude --help`):
// which section a flag goes in, what control it gets, a plain label. A flag not named here gets a
// toggle (no value) or a text field. Sent with the flag list as each flag's `ui`.
// type: 'tools' (tool names and rules), 'list', 'multi' (options), 'bool', 'json', 'text'.
// sec: tools | dirs | config | context | output | debug (else by type: behavior | other).

const FLAG_UI = {
  '--allowedTools': { sec: 'tools', type: 'tools', label: 'Allowed tools', hint: 'run without asking, e.g. Bash(git:*)' },
  '--disallowedTools': { sec: 'tools', type: 'tools', label: 'Blocked tools', hint: 'never offered to the model' },
  '--tools': { sec: 'tools', type: 'tools', label: 'Only these built-in tools', hint: 'empty = all' },
  '--add-dir': { sec: 'dirs', type: 'list', label: 'Extra folders the agent can access', ph: '/path/to/folder' },
  '--plugin-dir': { sec: 'dirs', type: 'list', label: 'Plugin folders', ph: '/path/to/plugin' },
  '--plugin-url': { sec: 'dirs', type: 'list', label: 'Plugin .zip URLs', ph: 'https://...' },
  '--file': { sec: 'dirs', type: 'list', label: 'Files to download at startup', ph: 'file spec' },
  '--setting-sources': { sec: 'config', type: 'multi', label: 'Setting sources', options: ['user', 'project', 'local'] },
  '--mcp-config': { sec: 'config', type: 'list', label: 'MCP server configs', ph: 'path or JSON' },
  '--strict-mcp-config': { sec: 'config', type: 'bool', label: 'Only use the MCP configs above' },
  '--agents': { sec: 'config', type: 'json', label: 'Custom agents (JSON)' },
  '--autocompact': { sec: 'context', type: 'text', label: 'Auto-compact window', ph: 'the whole window; auto, or 100000 and up' },
  '--json-schema': { sec: 'output', type: 'json', label: 'Structured output JSON schema' },
  '--name': { sec: 'output', type: 'text', label: 'Session display name' },
  '--betas': { sec: 'output', type: 'list', label: 'Beta headers (API key users)', ph: 'beta-name' },
  '--debug': { sec: 'debug', type: 'text', label: 'Debug categories', ph: 'empty = all, e.g. api,hooks' },
  '--debug-file': { sec: 'debug', type: 'text', label: 'Debug log file', ph: '/tmp/claude-debug.log' },
};
// Tool names offered when a 'tools' flag is filled in (the captured prompts add what they list).
const TOOL_NAMES = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task', 'TodoWrite', 'NotebookEdit', 'Skill'];

/** The flag list with each flag's presentation. */
const withUi = flags => (flags || []).map(f => (FLAG_UI[f.flag] ? { ...f, ui: { ...FLAG_UI[f.flag], ...(FLAG_UI[f.flag].type === 'tools' ? { toolNames: TOOL_NAMES } : {}) } } : f));

module.exports = { FLAG_UI, withUi, TOOL_NAMES };
