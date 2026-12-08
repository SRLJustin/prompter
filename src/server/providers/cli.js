'use strict';
// Finding and launching a user-installed agent CLI (Codex CLI, Gemini CLI, ...), shared by the CLI
// providers. Only the binary the user installed is run, unmodified; npm .cmd shims are resolved to
// their JS entry point, with an escaped cmd.exe line as the last resort (./bin.js).

const path = require('path');
const { execFile } = require('child_process');
const { findOnPath, escapeCmdArg, unsafeForCmd, parseCmdShim, fallbackDirs, isFile, META } = require('./bin');
const { stripAppImageEnv } = require('../hostEnv');

const IS_WIN = process.platform === 'win32';

/**
 * @param {Object} o
 * @param {string} o.name          Command name, e.g. "codex".
 * @param {string} o.label         Human name for errors, e.g. "Codex CLI".
 * @param {string} [o.envVar]      Environment variable overriding the binary, e.g. "CODEX_BIN".
 * @param {string} [o.installHint] Appended to the "not found" error.
 * @param {() => string} [o.configured]  Path from the provider's settings ("bin"), if the user set one.
 * @param {string[]} [o.extraDirs] More folders to look in after PATH.
 */
function createCli({ name, label, envVar = null, installHint = '', configured = () => '', extraDirs = [] }) {
  let cached = null, cachedWant = null;

  class NotInstalledError extends Error {
    constructor() { super(installHint ? `${label} not found. ${installHint} Or set its path there.` : `${label} not found. Set its path in Settings > Providers.`); this.code = 'ENOCLI'; }
  }

  /** @returns {{ file:string, prefix:string[], viaCmd:boolean, path:string } | null} */
  function resolve(force) {
    const want = String(configured() || (envVar && process.env[envVar]) || name).trim();
    if (cached && !force && cachedWant === want && isFile(cached.path)) return cached;
    const found = path.isAbsolute(want) ? (isFile(want) ? want : null) : findOnPath(want, [...fallbackDirs(), ...extraDirs]);
    cachedWant = want;
    if (!found) { cached = null; return null; }
    let launcher = { file: found, prefix: [], viaCmd: false, path: found };
    if (IS_WIN && /\.(cmd|bat)$/i.test(found)) {
      const shim = parseCmdShim(found);
      launcher = shim ? { ...shim, viaCmd: false, path: found } : { file: process.env.ComSpec || 'cmd.exe', prefix: [], viaCmd: true, path: found };
    }
    cached = launcher;
    return launcher;
  }

  /** The program + argv that runs `<cli> <args>` on this platform. Throws NotInstalledError. */
  function commandFor(args) {
    const l = resolve();
    if (!l) throw new NotInstalledError();
    if (l.viaCmd) {
      const bad = args.find(unsafeForCmd);
      if (bad !== undefined) throw new Error(`This argument cannot be passed safely through cmd.exe (it contains % or a line break). Reinstall ${label} so its launcher can be read.`);
      const line = [l.path.replace(META, '^$1'), ...args.map(a => escapeCmdArg(a, true))].join(' ');
      return { file: l.file, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
    }
    return { file: l.file, args: [...l.prefix, ...args], verbatim: false };
  }

  /** execFile on the CLI; cb(err, stdout, stderr). Never throws. */
  function exec(args, opts, cb) {
    let c;
    try { c = commandFor(args); } catch (e) { setImmediate(() => cb(e, '', '')); return null; }
    return execFile(c.file, c.args, { ...opts, windowsHide: true, windowsVerbatimArguments: c.verbatim }, cb);
  }

  /** Promise form: { ok, stdout, stderr, error }. */
  function run(args, opts = {}) {
    return new Promise(res => exec(args, { timeout: 20000, ...opts }, (err, stdout, stderr) => res({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err ? String(err.message || err) : null })));
  }

  /** `detect()` for a provider: is it installed, where, which version. */
  async function detect(versionArgs = ['--version'], env = cleanEnv()) {
    const l = resolve(true);
    if (!l) return { installed: false, error: new NotInstalledError().message };
    const r = await run(versionArgs, { env });
    return { installed: r.ok, path: l.path, version: r.stdout.trim().split('\n')[0] || null, error: r.error };
  }

  return { resolve, commandFor, exec, run, detect, NotInstalledError };
}

/**
 * Environment for a child CLI: the user's own, without Prompter's PROMPTER_* variables, Electron's
 * node mode or an AppImage's additions. `strip` removes more (a RegExp or a predicate on the name).
 */
function cleanEnv(extra, strip = null) {
  const env = {};
  const drop = k => k.startsWith('PROMPTER_') || k === 'ELECTRON_RUN_AS_NODE' || (strip && (strip instanceof RegExp ? strip.test(k) : strip(k)));
  for (const [k, v] of Object.entries(process.env)) if (!drop(k)) env[k] = v;
  return Object.assign(stripAppImageEnv(env), extra || {});
}

const shortArgs = args => args.map(a => (a.length < 200 ? a : `<${a.length} chars>`));

/** Whether a `--version` line ("codex-cli 0.174.0", "0.72.1") is at least `min` ([major, minor, patch]). */
function versionAtLeast(line, min) {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(line || ''));
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
  for (let i = 0; i < 3; i++) { const want = min[i] || 0; if (v[i] !== want) return v[i] > want; }
  return true;
}

// Live input of a bridge turn (src/server/agent/bridge.js): a message sent into the running turn,
// and a change of the permission mode, as lines on its stdin.
const bridgeInputLine = (text, priority, id) => JSON.stringify({ type: 'user', text: String(text), ...(priority ? { priority } : {}), ...(id ? { id } : {}) }) + '\n';
// Take back a message sent in (by the id it went with) before the agent takes it up; the turn answers { type: 'retracted', id, ok }.
const bridgeRetractLine = id => JSON.stringify({ type: 'retract', id: String(id) }) + '\n';
const bridgeModeLine = mode => JSON.stringify({ type: 'mode', mode: String(mode) }) + '\n';

/**
 * The TurnSpec of a turn run through a bridge: Prompter's own turn process (`agentCommand`) with
 * the turn as its first stdin line, which drives the CLI (`turn.command`) over JSON-RPC.
 * @param {() => { command:string, args:string[] }} agentCommand
 * @param {Object} turn  What the bridge needs: { bridge, label, command, cwd, text, ... }.
 */
function bridgeTurn(agentCommand, turn, { env, displayArgs, cleanup, onSession } = {}) {
  const cmd = agentCommand();
  const first = JSON.stringify(turn) + '\n';
  return {
    command: { file: cmd.command, args: cmd.args.slice() },
    env: env || cleanEnv(), cwd: turn.cwd, input: first,
    liveInput: { first, line: bridgeInputLine, mode: bridgeModeLine, retract: bridgeRetractLine },
    displayArgs: displayArgs || null,
    ...(cleanup ? { cleanup } : {}), ...(onSession ? { onSession } : {}),
  };
}

module.exports = { createCli, cleanEnv, shortArgs, versionAtLeast, bridgeTurn, bridgeInputLine, bridgeModeLine, bridgeRetractLine };
