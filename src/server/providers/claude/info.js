'use strict';
// What the Claude Code provider tells Prompter about itself as plain data: its permission modes,
// the commands of its CLI, its links. The window draws its controls from these (routes.js
// providerInfo, the catalog), as it does for every other provider.

/** @type {import('../index').PermissionMode[]} */
const PERMISSION_MODES = [
  // '' leaves the mode to the CLI's settings (the catalog's permissionMode says what that is).
  { id: '', label: 'Settings default', tiny: 'Default', description: "Your settings' mode (Auto where supported)", settings: true },
  { id: 'default', label: 'Ask', tiny: 'Ask', description: 'Asks before actions that need approval' },
  { id: 'acceptEdits', label: 'Accept edits', tiny: 'Edits', description: 'Edits freely, asks for the rest' },
  { id: 'plan', label: 'Plan', tiny: 'Plan', description: 'Read-only planning' },
  // Only for models whose catalog entry says so; with nothing picked and the settings at Ask, such a model starts in it.
  { id: 'auto', label: 'Auto', tiny: 'Auto', description: 'A safety check approves routine actions', modelFlag: 'supportsAutoMode', preferred: true },
  { id: 'dontAsk', label: "Don't ask", tiny: "Don't ask", description: 'Denies anything not pre-allowed' },
  { id: 'bypassPermissions', label: 'Bypass', tiny: 'Bypass', description: 'Runs everything unasked', danger: true },
];

// The CLI's built-in commands. Its `initialize` answer lists custom commands, skills and the
// built-ins that run without its terminal UI; the rest exist only there, so they are named here.
const BUILTIN = ['login', 'logout', 'config', 'settings', 'model', 'usage', 'context', 'status', 'permissions', 'allowed-tools', 'resume', 'memory', 'mcp',
  'agents', 'hooks', 'doctor', 'ide', 'terminal-setup', 'theme', 'vim', 'export', 'rewind', 'checkpoint', 'plugin', 'plugins', 'color', 'focus', 'reload-plugins', 'add-dir',
  'privacy-settings', 'statusline', 'output-style', 'upgrade', 'extra-usage', 'fast', 'effort', 'release-notes', 'feedback', 'bug', 'cost', 'tasks', 'bashes', 'sandbox',
  'install-github-app', 'install-slack-app', 'keybindings', 'exit', 'quit', 'help', 'clear', 'compact', 'rename', 'branch', 'fork', 'remote-control'];
// Known to run in a chat turn (print mode) before a turn's first event has listed them all.
const HEADLESS = new Set(['compact', 'context', 'usage']);
// These change the conversation itself: not run in a terminal while a reply runs in the chat.
const CONVERSATION = new Set(['compact', 'rewind', 'checkpoint', 'branch', 'fork', 'resume', 'add-dir', 'exit', 'quit']);

/**
 * The catalog's command list: what the CLI listed, then its other built-ins. `terminal`: only in
 * the CLI's terminal UI; `conversation`: see CONVERSATION.
 * @param {{ name:string, description?:string, argumentHint?:string }[]} listed
 */
function commandList(listed) {
  const out = (listed || []).filter(c => c && typeof c.name === 'string').map(c => ({ ...c, ...(CONVERSATION.has(c.name) ? { conversation: true } : {}) }));
  const have = new Set(out.map(c => c.name));
  for (const name of BUILTIN) {
    if (have.has(name)) continue;
    out.push({ name, description: 'Built-in CLI command', argumentHint: '', ...(HEADLESS.has(name) ? {} : { terminal: true }), ...(CONVERSATION.has(name) ? { conversation: true } : {}) });
  }
  return out;
}

const LINKS = [
  { id: 'docs', label: 'Claude Code Documentation', url: 'https://docs.claude.com/en/docs/claude-code/overview' },
  { id: 'usage', label: 'Open usage page', url: 'https://claude.ai/settings/usage' },
  { id: 'site', label: 'Open claude.ai', url: 'https://claude.ai' },
];

// Where a session (and so a captured system prompt) came from, by the CLI's entrypoint id:
// `name` in the Instructions picker and the prompt viewer, `origin` in "As this session started
// (...)". `pick`: offered as an instruction choice; `own`: the one that is the CLI's own prompt.
const PROMPT_SOURCES = {
  cli: { name: 'Claude Code CLI', origin: 'CLI', note: 'Prompt captured from the interactive CLI', pick: true, own: true },
  'claude-desktop': { name: 'Claude desktop app', origin: 'desktop app', note: 'Prompt captured from the desktop app', pick: true },
  'sdk-cli': { name: 'CLI print mode', origin: 'Prompter / CLI print mode' },
};

module.exports = { PERMISSION_MODES, commandList, LINKS, BUILTIN, PROMPT_SOURCES };
