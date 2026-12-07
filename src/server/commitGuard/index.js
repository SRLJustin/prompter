'use strict';
// Commit checks: Prompter's own git hooks for the agents it runs, in whatever repository they
// work in. They stop commits that credit an AI (co-author trailers, "generated with" lines,
// session links, an AI or bot as author) and, at the stricter levels, the typography and
// mangled text AI writing is full of. The rules are those of roe69's repositories, see
// hooks/lib.sh.
//
// How: the hooks are written to <data dir>/git-hooks, and the environment of every agent
// process gets git's own "config from the environment" variables with core.hooksPath pointing
// there. No repository and no git config file is changed, and git run anywhere else is not
// affected. Each hook ends by running the repository's own hook of the same name.
// The settings (prefs.commitGuard) are written to config.sh next to the hooks, which read it on
// every run, so a change in Settings applies to agents that are already running.

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, 'hooks');
const CHECKED = ['commit-msg', 'pre-commit', 'pre-push'];
// Every other hook git knows: forwarded to the repository's own.
const FORWARDED = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-merge-commit', 'prepare-commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge',
  'pre-receive', 'update', 'proc-receive', 'post-receive', 'post-update', 'reference-transaction', 'push-to-checkout', 'pre-auto-gc', 'post-rewrite', 'sendemail-validate', 'post-index-change'];
const LEVELS = ['off', 'credits', 'messages', 'strict'];
const SCOPES = ['agents', 'all'];
const DEFAULTS = { level: 'credits', scope: 'agents', push: true, identity: true, copyright: true, tickets: false, skipCi: false, extra: '' };

/** Settings as stored, made whole and valid. Throws (with a message for the user) on bad input when `strict`. */
function normalize(input, strict = false) {
  const v = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const bad = m => { if (strict) throw new Error(m); };
  const out = { ...DEFAULTS };
  if (v.level != null) { if (LEVELS.includes(v.level)) out.level = v.level; else bad(`level must be one of ${LEVELS.join(', ')}`); }
  if (v.scope != null) { if (SCOPES.includes(v.scope)) out.scope = v.scope; else bad(`scope must be one of ${SCOPES.join(', ')}`); }
  for (const k of ['push', 'identity', 'copyright', 'tickets', 'skipCi']) if (v[k] != null) out[k] = !!v[k];
  if (v.extra != null) {
    const lines = String(v.extra).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length > 100) bad('at most 100 rules of your own');
    const ok = [];
    for (const l of lines.slice(0, 100)) {
      if (l.startsWith('#')) { ok.push(l); continue; }
      if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,40}\|.{1,400}$/.test(l) || /[\0]/.test(l)) { bad(`a rule is "name|pattern": ${l.slice(0, 60)}`); continue; }
      ok.push(l);
    }
    out.extra = ok.join('\n');
  }
  return out;
}

/**
 * @param {Object} o
 * @param {string} o.dataDir
 * @param {() => object} [o.prefs]  Prompter's prefs (prefs.commitGuard)
 */
function createCommitGuard({ dataDir, prefs = () => ({}) }) {
  const dir = path.join(dataDir, 'git-hooks');
  const settings = () => normalize((prefs() || {}).commitGuard);
  let installed = false;

  function writeConfig() {
    const s = settings(), b = x => (x ? 1 : 0);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.sh'), [
      '# Written by Prompter from Settings, Commit checks. Changes here are overwritten.',
      `GUARD_LEVEL=${s.level}`, `GUARD_PUSH=${b(s.push)}`, `GUARD_IDENTITY=${b(s.identity)}`, `GUARD_COPYRIGHT=${b(s.copyright)}`, `GUARD_TICKETS=${b(s.tickets)}`, `GUARD_SKIPCI=${b(s.skipCi)}`, '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'extra-rules.txt'), s.extra ? s.extra + '\n' : '');
  }
  /** Write the hooks (again: a new version of Prompter may bring new rules). */
  function install() {
    fs.mkdirSync(dir, { recursive: true });
    const put = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); try { fs.chmodSync(f, 0o755); } catch {} };
    for (const n of ['lib.sh', 'chain.sh']) put(n, fs.readFileSync(path.join(SRC, n), 'utf8'));
    for (const n of CHECKED) put(n, fs.readFileSync(path.join(SRC, n), 'utf8'));
    const fwd = fs.readFileSync(path.join(SRC, 'forward'), 'utf8');
    for (const n of FORWARDED) put(n, fwd);
    writeConfig();
    installed = true;
  }

  /**
   * The environment for a process whose git should run these hooks. who: 'agent' (a chat run or
   * an agent's terminal), 'shell' (a plain terminal tab) or 'gitview' (Prompter's own commits).
   * Returns `env` itself when the checks do not apply to it.
   */
  function env(base, who = 'agent') {
    const s = settings();
    if (s.level === 'off' || (who !== 'agent' && s.scope !== 'all')) return base;
    try { if (!installed) install(); } catch (e) { console.error('[prompter] commit checks could not be set up:', e.message); return base; }
    const out = { ...(base || process.env) };
    // git reads GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> for n below GIT_CONFIG_COUNT: ours is added after any the user has.
    const n = /^\d+$/.test(String(out.GIT_CONFIG_COUNT || '')) ? Number(out.GIT_CONFIG_COUNT) : 0;
    for (let i = 0; i < n; i++) if (out[`GIT_CONFIG_KEY_${i}`] === 'core.hooksPath' && out[`GIT_CONFIG_VALUE_${i}`] === dir) return out; // already there (a nested run)
    out.GIT_CONFIG_COUNT = String(n + 1);
    out[`GIT_CONFIG_KEY_${n}`] = 'core.hooksPath';
    out[`GIT_CONFIG_VALUE_${n}`] = dir;
    return out;
  }

  /** Only the variables env() adds, for callers that build their environment elsewhere. */
  function vars(who) { const e = env(process.env, who), out = {}; if (e === process.env) return out; for (const k of Object.keys(e)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) out[k] = e[k]; return out; }

  return { dir, env, vars, install, writeConfig, settings };
}

module.exports = { createCommitGuard, normalize, DEFAULTS, LEVELS, SCOPES };
