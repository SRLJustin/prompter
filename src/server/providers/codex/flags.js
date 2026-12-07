'use strict';
// The Codex CLI's flags for the Advanced options window, and how the ones the user turns on are
// applied to a chat turn (`codex ... app-server`, ./bridge.js) and to the terminal (`codex ...`).
//
// A static list, read from the CLI's argument definitions (openai/codex main, 2026-12-07:
// codex-rs/utils/cli/src/shared_options.rs and config_override.rs, tui/src/cli.rs, cli/src/main.rs),
// not from `codex --help`: a chat turn runs the app-server, which takes only the root flags
// (`-c`, `--enable`, `--disable`) and `--strict-config` (cli/src/main.rs: the AppServer branch is
// given `root_config_overrides` and `LoaderOverrides::default()`, so a root `--profile` is not
// applied to it). So only flags that mean the same in both places are offered, and each says here
// how it gets there:
//   root     before the subcommand, as typed (global flags)
//   config   chat: a `-c key=value` override (the CLI's own mapping: main.rs pushes
//            `web_search="live"` for --search); terminal: the flag itself
//   dirs     chat: writable roots of the turn's sandbox policy; terminal: the flag itself
// Not read from a running CLI: a flag a newer CLI adds is not listed until this file says so,
// and an older CLI refuses one it does not know with its own usage error.

const path = require('path');

const FLAGS = [
  { flag: '--config', aliases: ['-c'], arg: '<key=value>', takesValue: 'required', variadic: true, how: 'root',
    description: 'Override a config.toml key for this run. Dotted paths for nested keys; the value is parsed as TOML.',
    ui: { sec: 'config', type: 'list', label: 'Config overrides', ph: 'key=value', hint: 'as in config.toml' } },
  { flag: '--enable', aliases: [], arg: '<FEATURE>', takesValue: 'required', variadic: true, how: 'root',
    description: 'Enable a feature (repeatable).', ui: { sec: 'config', type: 'list', label: 'Features to enable', ph: 'feature name' } },
  { flag: '--disable', aliases: [], arg: '<FEATURE>', takesValue: 'required', variadic: true, how: 'root',
    description: 'Disable a feature (repeatable).', ui: { sec: 'config', type: 'list', label: 'Features to disable', ph: 'feature name' } },
  { flag: '--strict-config', aliases: [], arg: '', takesValue: 'none', how: 'own',
    description: 'Error out when config.toml contains fields that are not recognized by this version of Codex.', ui: { sec: 'config', type: 'bool', label: 'Strict config' } },
  { flag: '--search', aliases: [], arg: '', takesValue: 'none', how: 'config', config: ['web_search', 'live'],
    description: 'Enable live web search.', ui: { sec: 'tools', type: 'bool', label: 'Live web search' } },
  { flag: '--add-dir', aliases: [], arg: '<DIR>', takesValue: 'required', variadic: true, how: 'dirs',
    description: 'Additional directories that should be writable alongside the primary workspace.', ui: { sec: 'dirs', type: 'list', label: 'Extra writable folders', ph: '/path/to/folder' } },
  // Set by Prompter itself (the message bar, the session, the folder): listed so the window can say so.
  ...[['--model', ['-m']], ['--sandbox', ['-s']], ['--ask-for-approval', ['-a']], ['--cd', ['-C']], ['--dangerously-bypass-approvals-and-sandbox', ['--yolo']], ['--approve-for-me', []]]
    .map(([flag, aliases]) => ({ flag, aliases, arg: '', takesValue: 'optional', description: 'Set by Prompter.', managed: true })),
  // Would take the run somewhere Prompter cannot follow it (another server, a worktree, the
  // cloud), or belong to a first prompt the chat does not send that way.
  ...['--remote', '--remote-auth-token-env', '--cloud', '--env', '--worktree', '--image', '--no-daemon', '--no-alt-screen', '--oss', '--local-provider', '--profile', '--dangerously-bypass-hook-trust', '--listen', '--stdio', '--remote-control', '--analytics-default-enabled']
    .map(flag => ({ flag, aliases: flag === '--image' ? ['-i'] : flag === '--profile' ? ['-p'] : [], arg: '', takesValue: 'optional', description: '', blocked: true })),
];

// Config keys a `-c` override may not set: Prompter sets them itself for every run (the
// message bar's choices would silently lose to them or to it), or they name its own MCP server.
const MANAGED_KEYS = /^(?:(?:model|model_reasoning_effort|sandbox_mode|approval_policy|developer_instructions)$|mcp_servers\.prompter(?:\.|$))/;
const KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.\-"']{0,200}$/;
const FEATURE_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,80}$/;

const find = name => FLAGS.find(f => f.flag === name || f.aliases.includes(name));
const linesOf = v => String(v == null ? '' : v).split('\n').map(s => s.trim()).filter(Boolean);

/** The list GET /api/flags answers with. */
function flagList() {
  return FLAGS.map(({ how, config, ...f }) => ({ variadic: false, managed: false, blocked: false, ...f }));
}

/**
 * The checked extra flags of a request ([{ flag, value }], ../runOptions.js) as what to add:
 * { root: args before the subcommand, own: args of the subcommand itself, overrides: `-c` values
 * a chat turn needs in place of terminal-only flags, terminal: those flags themselves, dirs }.
 * Throws for a flag that is not offered, with the reason.
 */
function applyFlags(extraFlags) {
  const out = { root: [], own: [], overrides: [], terminal: [], dirs: [] };
  if (extraFlags != null && !Array.isArray(extraFlags)) throw new Error('flag not allowed: extra flags must be a list');
  for (const ef of extraFlags || []) {
    const def = ef && typeof ef.flag === 'string' ? find(ef.flag) : null;
    if (!def || def.managed || def.blocked) throw new Error(`flag not allowed: ${String(ef && ef.flag).slice(0, 60)}${def && def.managed ? ' (Prompter sets it)' : ''}`);
    const values = linesOf(ef.value);
    if (def.takesValue === 'required' && !values.length) throw new Error(`${def.flag} needs a value`);
    if (def.flag === '--config') {
      for (const v of values) {
        const i = v.indexOf('='), key = i > 0 ? v.slice(0, i).trim() : '';
        if (!key || !KEY_RE.test(key)) throw new Error(`--config takes key=value: ${v.slice(0, 60)}`);
        if (MANAGED_KEYS.test(key)) throw new Error(`--config ${key}: Prompter sets this itself`);
        out.root.push('-c', `${key}=${v.slice(i + 1).trim()}`);
      }
    } else if (def.how === 'root') {
      for (const v of values) { if (!FEATURE_RE.test(v)) throw new Error(`${def.flag}: bad feature name ${v.slice(0, 60)}`); out.root.push(def.flag, v); }
    } else if (def.how === 'own') out.own.push(def.flag);
    else if (def.how === 'config') { out.overrides.push(`${def.config[0]}=${JSON.stringify(def.config[1])}`); out.terminal.push(def.flag); }
    else if (def.how === 'dirs') {
      for (const v of values) { if (!path.isAbsolute(v) || /[\0\r\n]/.test(v)) throw new Error(`--add-dir takes an absolute path: ${v.slice(0, 60)}`); out.dirs.push(v); }
    }
  }
  return out;
}

module.exports = { FLAGS, flagList, applyFlags, MANAGED_KEYS };
