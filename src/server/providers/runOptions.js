'use strict';
// Free-form run options from the Advanced options window: environment variables (`env`) and extra
// CLI flags (`extraFlags`). A provider says which of them its turns and terminals take in
// `runOptions` (docs/PROVIDERS.md); the routes check them here before buildTurn / buildTerminal
// sees them, and drop the ones the provider does not take. A provider may check further (the
// Claude provider allows only flags its CLI's --help lists).
//
// The checks keep to the rule that Prompter only runs the user's installed CLI, unmodified: no
// variable that injects code into, or changes how the OS or runtime loads, the process; and
// values that cannot smuggle in another argument.

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;
const BLOCKED_ENV = new Set(['NODE_OPTIONS', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE', 'BUN_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT']);
const BLOCKED_ENV_PREFIX = ['DYLD_', 'PROMPTER_'];
/** Whether a variable may be set for an agent's process. `more`: names the provider blocks too (its own binary and config overrides). */
function envAllowed(name, more = []) {
  const k = String(name).toUpperCase(); // Windows env names are case-insensitive
  return !BLOCKED_ENV.has(k) && !BLOCKED_ENV_PREFIX.some(p => k.startsWith(p)) && !more.some(m => String(m).toUpperCase() === k);
}

const FLAG_RE = /^--?[A-Za-z][A-Za-z0-9-]{0,60}$/;

/** `env` as { NAME: 'value' }: throws on a bad name, a blocked one or a value that is not one line of text. */
function checkEnv(env, blocked = []) {
  if (env == null) return null;
  if (typeof env !== 'object' || Array.isArray(env)) throw new Error('env must be an object of NAME to value');
  const out = {};
  const keys = Object.keys(env);
  if (keys.length > 100) throw new Error('at most 100 environment variables');
  for (const k of keys) {
    if (!ENV_RE.test(k)) throw new Error('bad env var name: ' + String(k).slice(0, 60));
    if (!envAllowed(k, blocked)) throw new Error(`${k} can't be set from Prompter (it changes how the CLI itself is loaded)`);
    const v = String(env[k] == null ? '' : env[k]);
    if (v.length > 20000 || /[\0\r\n]/.test(v)) throw new Error(`${k}: the value must be one line`);
    out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** `extraFlags` as [{ flag, value }]: flag names only, values without a NUL. The provider decides which flags it passes on. */
function checkFlags(flags) {
  if (flags == null) return null;
  if (!Array.isArray(flags) || flags.length > 100) throw new Error('extraFlags must be a list of at most 100 flags');
  const out = [];
  for (const f of flags) {
    if (!f || typeof f !== 'object' || typeof f.flag !== 'string' || !FLAG_RE.test(f.flag)) throw new Error(`bad flag: ${String(f && f.flag).slice(0, 60)}`);
    const value = f.value == null ? '' : String(f.value);
    if (value.length > 100000 || value.includes('\0')) throw new Error(`${f.flag}: bad value`);
    out.push({ flag: f.flag, value });
  }
  return out.length ? out : null;
}

/**
 * A send or terminal body with its free-form options checked for `provider`: the ones it takes
 * (`runOptions`) validated, the others removed. Returns a copy; throws with a message for the user.
 */
function checkRunOptions(provider, body) {
  const takes = new Set(Array.isArray(provider && provider.runOptions) ? provider.runOptions : []);
  const out = { ...body };
  delete out.env; delete out.extraFlags;
  if (takes.has('env')) { const env = checkEnv(body.env, provider.blockedEnv || []); if (env) out.env = env; }
  if (takes.has('extraFlags')) { const flags = checkFlags(body.extraFlags); if (flags) out.extraFlags = flags; }
  return out;
}

/**
 * Extra flags typed as lines ("--flag value", "--flag=value" or "--flag") as [{ flag, value }],
 * for a provider without a flag list of its own. Throws on a line that is not a flag.
 */
function parseFlagLines(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim(); if (!line) continue;
    const m = /^(--?[A-Za-z][A-Za-z0-9-]*)(?:(?:=|\s+)([\s\S]*))?$/.exec(line);
    if (!m) throw new Error(`not a flag: ${line.slice(0, 60)}`);
    out.push({ flag: m[1], value: (m[2] || '').trim() });
  }
  return out;
}

module.exports = { envAllowed, checkEnv, checkFlags, checkRunOptions, parseFlagLines, ENV_RE, FLAG_RE };
