'use strict';
// CLI flags, parsed from `claude --help`, for the Advanced options modal.

const { execClaude } = require('./bin');
const { cleanEnv } = require('./env');

// Flags Prompter sets itself, or that would break a non-interactive turn.
const MANAGED = new Set(['--print', '--output-format', '--input-format', '--verbose', '--include-partial-messages', '--resume', '--continue', '--session-id', '--help', '--version',
  '--model', '--effort', '--fallback-model', '--max-budget-usd', '--permission-mode', '--append-system-prompt', '--system-prompt', '--system-prompt-snapshot', '--settings', '--agent', '--prompt-suggestions']);
const BLOCKED = new Set(['--bg', '--background', '--cloud', '--desktop', '--teleport', '--tmux', '--remote-control', '--remote-control-session-name-prefix', '--ide', '--from-pr',
  '--environment', '--replay-user-messages', '--no-session-persistence', '--ax-screen-reader', '--permission-prompts']);

function parseHelp(text) {
  const lines = text.split(/\r?\n/);
  const s = lines.findIndex(l => /^Options:/.test(l));
  if (s < 0) return [];
  let e = lines.findIndex((l, i) => i > s && /^Commands:/.test(l));
  if (e < 0) e = lines.length;
  const opts = [];
  let cur = null;
  for (const line of lines.slice(s + 1, e)) {
    const m = line.match(/^ {2}(-\w, )?(--[\w-]+)((?:, --[\w-]+)*)((?: [<\[][^>\]]+[>\]])*)(?:\s{2,}(.*))?$/);
    if (m) {
      cur = { flag: m[2], aliases: [m[1] ? m[1].slice(0, 2) : null, ...(m[3] ? m[3].split(', ').filter(Boolean) : [])].filter(Boolean), arg: (m[4] || '').trim(), description: (m[5] || '').trim() };
      opts.push(cur);
    } else if (cur && /^\s{6,}\S/.test(line)) {
      cur.description += (cur.description ? ' ' : '') + line.trim();
    }
  }
  return opts.map(o => ({
    ...o,
    takesValue: /^</.test(o.arg) ? 'required' : /^\[/.test(o.arg) ? 'optional' : 'none',
    variadic: /\.\.\.[>\]]/.test(o.arg),
    managed: MANAGED.has(o.flag) || o.aliases.some(a => MANAGED.has(a)),
    blocked: BLOCKED.has(o.flag),
  }));
}

let flagCache = null;
function getFlags() {
  return new Promise(resolve => {
    if (flagCache) return resolve(flagCache);
    execClaude(['--help'], { env: cleanEnv(), maxBuffer: 4e6 }, (err, stdout) => {
      const parsed = parseHelp(String(stdout || ''));
      if (parsed.length) flagCache = parsed; // don't cache a failure (CLI not installed yet)
      resolve(parsed);
    });
  });
}

// --thinking-display isn't listed in --help, so ask the CLI directly: an invalid value is refused
// while the arguments are parsed (no API call) with the allowed choices when the option exists,
// and as an unknown option when it doesn't. Cached once known.
let thinkingDisplay = null;
function thinkingDisplayChoices() {
  if (thinkingDisplay) return thinkingDisplay;
  thinkingDisplay = new Promise(resolve => {
    execClaude(['-p', '--thinking-display', '__prompter_probe__'], { env: cleanEnv(), timeout: 15000, maxBuffer: 1e5 }, (err, stdout, stderr) => {
      const m = String(stderr || '').match(/Allowed choices are ([\w, -]+)/i);
      const choices = m ? m[1].split(',').map(x => x.trim()).filter(Boolean) : [];
      if (!choices.length && !/unknown option/i.test(String(stderr || ''))) thinkingDisplay = null; // inconclusive: ask again next time
      resolve(choices);
    });
  });
  return thinkingDisplay;
}

module.exports = { getFlags, parseHelp, thinkingDisplayChoices };
