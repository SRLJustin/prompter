'use strict';
// Runs git and gh for the Git view: execFile with argument arrays (never a shell), a timeout,
// capped output and an environment that can't prompt (no terminal to answer a prompt in).
//
// Auth stays with git and gh themselves (credential helpers, gh's keyring). Nothing here reads,
// prints or forwards a token, and gh is never asked to show one.

const { execFile } = require('child_process');
const { stripAppImageEnv } = require('../hostEnv');

const PROGRAMS = new Set(['git', 'gh']);
const MAX_OUTPUT = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT = 30000;

function childEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('PROMPTER_') || k === 'ELECTRON_RUN_AS_NODE') continue;
    env[k] = v;
  }
  stripAppImageEnv(env);
  return Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: env.GIT_ASKPASS || '', SSH_ASKPASS_REQUIRE: 'never',
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1', CLICOLOR: '0',
    GIT_PAGER: 'cat', PAGER: 'cat', GH_PAGER: '', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true',
  }, extra || {});
}

class GitError extends Error {
  constructor(message, { code = null, stderr = '', stdout = '', status = 400 } = {}) {
    super(message); this.code = code; this.stderr = stderr; this.stdout = stdout; this.status = status;
  }
}

/**
 * Run git or gh.
 * @param {'git'|'gh'} program
 * @param {string[]} args
 * @param {{ cwd?: string, timeout?: number, maxBuffer?: number, input?: string, okCodes?: number[], env?: object }} [o]
 * @returns {Promise<{ stdout: string, stderr: string, code: number }>}
 */
function run(program, args, o = {}) {
  if (!PROGRAMS.has(program)) return Promise.reject(new GitError(`not allowed: ${program}`));
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string' || a.includes('\0'))) return Promise.reject(new GitError('bad arguments'));
  // Tokens are never displayed: refuse the one flag that would print one.
  if (program === 'gh' && args.some(a => a === '--show-token' || a === '-t' && args[0] === 'auth' || /^--show-token=/.test(a))) return Promise.reject(new GitError('refusing to show a token'));
  if (program === 'gh' && args[0] === 'auth' && args[1] === 'token') return Promise.reject(new GitError('refusing to print a token'));
  const okCodes = o.okCodes || [0];
  if (o.walk) return walkSlot(o.walk === 'high').then(done => run(program, args, { ...o, walk: null }).finally(done));
  return paced().then(() => new Promise((resolve, reject) => {
    const child = execFile(program, args, {
      cwd: o.cwd, timeout: o.timeout || DEFAULT_TIMEOUT, maxBuffer: o.maxBuffer || MAX_OUTPUT, windowsHide: true,
      env: childEnv(o.env), encoding: 'utf8', killSignal: 'SIGKILL',
    }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      if (!err || okCodes.includes(code)) return resolve({ stdout: stdout || '', stderr: stderr || '', code: code || 0 });
      if (err.code === 'ENOENT') return reject(new GitError(`${program} is not installed or not on PATH`, { status: 501 }));
      if (err.killed || err.signal) return reject(new GitError(`${program} ${args[0]} timed out or produced too much output`, { status: 504 }));
      if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new GitError(`${program} ${args[0]} produced too much output`, { status: 413 }));
      const msg = cleanError(stderr || stdout || err.message);
      reject(new GitError(msg, { code, stderr: cleanError(stderr), stdout: stdout || '' }));
    });
    if (o.input != null) { child.stdin.on('error', () => {}); child.stdin.end(o.input); }
  }));
}

// Starting a process blocks the main process for a few ms, and that process also carries the
// window's keystrokes: a sync over 30 repositories, 8 at a time, froze typing for tens of ms at once.
// Each start waits its turn and yields to the event loop first, so input is handled between them.
let gate = Promise.resolve();
function paced() {
  const turn = gate.then(() => new Promise(r => setImmediate(r)));
  gate = turn;
  return turn;
}

// A git call that walks the whole working tree (status) holds one of WALKS slots: on a slow drive
// several at once each take longer than all of them one after another, and the thirty statuses of
// a chat's repositories must not hold up the one the Git view is waiting for ('high' goes first).
const WALKS = 2;
let walking = 0;
const waitHigh = [], waitLow = [];
function walkSlot(high) {
  return new Promise(res => { (high ? waitHigh : waitLow).push(res); nextWalk(); });
}
function nextWalk() {
  while (walking < WALKS && (waitHigh.length || waitLow.length)) {
    const res = waitHigh.shift() || waitLow.shift();
    walking++;
    let freed = false;
    res(() => { if (freed) return; freed = true; walking--; nextWalk(); });
  }
}

/** First meaningful lines of an error, with anything token-like removed. */
function cleanError(s) {
  return String(s || '').split('\n').filter(l => !/token/i.test(l) || /scope/i.test(l))
    .map(l => l.replace(/\b(gh[opsur]_|github_pat_)[A-Za-z0-9_]+/g, '***')).join('\n').trim().slice(0, 4000);
}

module.exports = { run, GitError, childEnv, cleanError, MAX_OUTPUT };
