'use strict';
// The Gemini CLI's flags for the Advanced options window, and how the ones the user turns on
// become arguments of a chat turn (`gemini --acp ...`) and of the terminal (`gemini ...`).
//
// A static list, read from the CLI's option definitions (google-gemini/gemini-cli main,
// 2026-12-07: packages/cli/src/config/config.ts, the `$0 [query..]` command and the global
// `--debug`), not from `gemini --help`: both ways of running it are the same command, so a flag
// means the same in each. Not read from a running CLI: a flag a newer CLI adds is not listed until
// this file says so, and an older CLI refuses one it does not know (yargs `.strict()`).

const LIST = { takesValue: 'required', variadic: true };
const FLAGS = [
  { flag: '--sandbox', aliases: ['-s'], arg: '', takesValue: 'none', description: 'Run in sandbox?', ui: { sec: 'behavior', type: 'bool', label: 'Sandbox' } },
  { flag: '--skip-trust', aliases: [], arg: '', takesValue: 'none', description: 'Trust the current workspace for this session.', ui: { sec: 'behavior', type: 'bool', label: 'Trust this folder for the session' } },
  { flag: '--include-directories', aliases: [], arg: '<dir>', ...LIST, description: 'Additional directories to include in the workspace (comma-separated or multiple --include-directories)', ui: { sec: 'dirs', type: 'list', label: 'Extra folders in the workspace', ph: '/path/to/folder' } },
  { flag: '--extensions', aliases: ['-e'], arg: '<name>', ...LIST, description: 'A list of extensions to use. If not provided, all extensions are used.', ui: { sec: 'config', type: 'list', label: 'Only these extensions', ph: 'extension name' } },
  { flag: '--allowed-mcp-server-names', aliases: [], arg: '<name>', ...LIST, description: 'Allowed MCP server names', ui: { sec: 'config', type: 'list', label: 'Only these MCP servers', ph: 'server name', hint: "Prompter's own stays allowed" } },
  { flag: '--policy', aliases: [], arg: '<path>', ...LIST, description: 'Additional policy files or directories to load (comma-separated or multiple --policy)', ui: { sec: 'config', type: 'list', label: 'Policy files or folders', ph: '/path/to/policy.toml' } },
  { flag: '--admin-policy', aliases: [], arg: '<path>', ...LIST, description: 'Additional admin policy files or directories to load (comma-separated or multiple --admin-policy)', ui: { sec: 'config', type: 'list', label: 'Admin policy files or folders', ph: '/path/to/policy.toml' } },
  { flag: '--allowed-tools', aliases: [], arg: '<tool>', ...LIST, description: '[DEPRECATED: Use Policy Engine instead] Tools that are allowed to run without confirmation', ui: { sec: 'tools', type: 'list', label: 'Tools allowed without asking (deprecated)', ph: 'tool name' } },
  { flag: '--debug', aliases: ['-d'], arg: '', takesValue: 'none', description: 'Run in debug mode (open debug console with F12)', ui: { sec: 'debug', type: 'bool', label: 'Debug mode' } },
  { flag: '--screen-reader', aliases: [], arg: '', takesValue: 'none', description: 'Enable screen reader mode for accessibility.', ui: { sec: 'output', type: 'bool', label: 'Screen reader mode (terminal)' } },
  { flag: '--raw-output', aliases: [], arg: '', takesValue: 'none', description: 'Disable sanitization of model output (e.g. allow ANSI escape sequences). WARNING: This can be a security risk if the model output is untrusted.', ui: { sec: 'output', type: 'bool', label: 'Raw model output (no sanitizing)' } },
  { flag: '--accept-raw-output-risk', aliases: [], arg: '', takesValue: 'none', description: 'Suppress the security warning when using --raw-output.', ui: { sec: 'output', type: 'bool', label: 'No warning for raw output' } },
  // Set by Prompter itself: the message bar, the session, how the turn is run.
  ...[['--model', ['-m']], ['--approval-mode', []], ['--yolo', ['-y']], ['--resume', ['-r']], ['--acp', []], ['--experimental-acp', []], ['--output-format', ['-o']], ['--prompt', ['-p']], ['--prompt-interactive', ['-i']], ['--session-id', []]]
    .map(([flag, aliases]) => ({ flag, aliases, arg: '', takesValue: 'optional', description: 'Set by Prompter.', managed: true })),
  // These end the run after listing or deleting something, start it from another file, or move
  // it to a worktree Prompter would not find the session in.
  ...['--list-extensions', '--list-models', '--list-sessions', '--delete-session', '--session-file', '--worktree', '--version', '--help', '--fake-responses', '--fake-responses-non-strict', '--record-responses']
    .map(flag => ({ flag, aliases: flag === '--worktree' ? ['-w'] : flag === '--list-extensions' ? ['-l'] : flag === '--version' ? ['-v'] : flag === '--help' ? ['-h'] : [], arg: '', takesValue: 'optional', description: '', blocked: true })),
];

const find = name => FLAGS.find(f => f.flag === name || f.aliases.includes(name));
const linesOf = v => String(v == null ? '' : v).split('\n').map(s => s.trim()).filter(Boolean);

/** The list GET /api/flags answers with. */
function flagList() { return FLAGS.map(f => ({ variadic: false, managed: false, blocked: false, ...f })); }

/**
 * The checked extra flags of a request ([{ flag, value }], ../runOptions.js) as arguments.
 * `own`: names of MCP servers Prompter adds itself, kept allowed when the user narrows the list.
 * Throws for a flag that is not offered.
 */
function flagArgs(extraFlags, { own = [] } = {}) {
  const args = [];
  if (extraFlags != null && !Array.isArray(extraFlags)) throw new Error('flag not allowed: extra flags must be a list');
  for (const ef of extraFlags || []) {
    const def = ef && typeof ef.flag === 'string' ? find(ef.flag) : null;
    if (!def || def.managed || def.blocked) throw new Error(`flag not allowed: ${String(ef && ef.flag).slice(0, 60)}${def && def.managed ? ' (Prompter sets it)' : ''}`);
    if (def.takesValue === 'none') { args.push(def.flag); continue; }
    const values = linesOf(ef.value);
    if (!values.length) throw new Error(`${def.flag} needs a value`);
    // One argument per value, as `--flag=value`: a value can then never be read as another flag.
    // The CLI splits these options on commas itself (coerceCommaSeparated).
    if (def.flag === '--allowed-mcp-server-names') for (const n of own) if (!values.includes(n)) values.push(n);
    for (const v of values) { if (/[\0\r\n]/.test(v)) throw new Error(`${def.flag}: bad value`); args.push(`${def.flag}=${v}`); }
  }
  return args;
}

module.exports = { FLAGS, flagList, flagArgs };
