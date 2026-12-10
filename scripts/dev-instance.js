#!/usr/bin/env node
'use strict';
// A throwaway copy of Prompter for testing changes from this checkout, next to an installed one.
//
//   node scripts/dev-instance.js start [--ttl <minutes>] [--port <n>] [--seed <dir>] [-- <electron flags>]   start a copy; prints JSON (id, port, dir)
//                                                                       --seed: files copied into its data dir first (a store, a runs/ folder to replay)
//   node scripts/dev-instance.js stop <id> | --all                      stop it: every process, then its folder
//   node scripts/dev-instance.js list                                   the copies that are running
//   node scripts/dev-instance.js run [--ttl <minutes>] -- <command...>  start, run the command, stop
//
// Each copy has its own folder /tmp/prompter-test-XXXXXX (data dir, temp files, log) and its own
// DevTools port. It never outlives its time limit (30 minutes unless --ttl says otherwise):
//   - a supervisor process owns Electron and ends the copy on stop, on the time limit, when
//     Electron exits or crashes, and when it gets a signal;
//   - a second process (the reaper) does the same when the supervisor itself is killed;
//   - every start and stop first clears copies whose supervisor is gone or whose time is up.
// Ending a copy means: ask Electron to quit, then kill everything it started (helpers, agent CLIs
// and their MCP servers, terminal shells: these run in sessions of their own, so they are followed
// by parent pid while the copy runs and remembered with their start time), then delete the folder.
// Only processes found that way are ever signalled, so an installed Prompter cannot be hit.

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WIN = process.platform === 'win32';
const BASE = WIN ? os.tmpdir() : fs.realpathSync('/tmp'); // short: Chromium's socket paths must fit in 104 chars
const PREFIX = 'prompter-test-';
const NAME = /^prompter-test-[A-Za-z0-9]{6}$/;
const POLL = 2000;
const DEFAULT_TTL_MIN = 30;

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const recFile = dir => path.join(dir, 'instance.json');
const readRec = dir => { try { return JSON.parse(fs.readFileSync(recFile(dir), 'utf8')); } catch { return null; } };
function writeRec(dir, rec) {
  try { fs.writeFileSync(recFile(dir) + '.tmp', JSON.stringify(rec)); fs.renameSync(recFile(dir) + '.tmp', recFile(dir)); } catch {}
}
const dirs = () => { try { return fs.readdirSync(BASE).filter(n => NAME.test(n)).map(n => path.join(BASE, n)); } catch { return []; } };

/** Every running process: pid, ppid, start time (with the pid it names one process for good) and command line. */
function procs() {
  if (WIN) return [];
  let out = '';
  try { out = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,stat=,lstart=,command='], { encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, LC_ALL: 'C' } }); } catch { return []; }
  const list = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
    // Not zombies: they have ended, and one of ours stays listed until its parent (maybe us) reaps it.
    if (m && m[3][0] !== 'Z') list.push({ pid: +m[1], ppid: +m[2], start: m[4].replace(/\s+/g, ' '), command: m[5] });
  }
  return list;
}
/** Pids whose environment has this copy's TMPDIR (ps shows it for most programs, not for system ones). */
function envPids(dir) {
  if (WIN) return [];
  try {
    const out = execFileSync('ps', process.platform === 'darwin' ? ['-axEww', '-o', 'pid=,command='] : ['axeww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 256 << 20 });
    const mark = ` TMPDIR=${path.join(dir, 'tmp')}/`;
    return out.split('\n').filter(l => l.includes(mark)).map(l => parseInt(l, 10)).filter(Boolean);
  } catch { return []; }
}
function descendants(list, root) {
  const kids = new Map();
  for (const p of list) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const found = [], todo = [root];
  while (todo.length) for (const p of kids.get(todo.pop()) || []) { found.push(p); todo.push(p.pid); }
  return found;
}
/** The caller and its parents (the shell, the agent, the Prompter that agent runs in): never signalled. */
function ancestors(list) {
  const by = new Map(list.map(p => [p.pid, p])), set = new Set([process.pid]);
  for (let p = by.get(process.pid); p && p.ppid > 1 && !set.has(p.ppid); p = by.get(p.ppid)) set.add(p.ppid);
  return set;
}
const same = (list, ref) => !!ref && list.some(p => p.pid === ref.pid && p.start === ref.start);
const me = () => { const p = procs().find(q => q.pid === process.pid); return { pid: process.pid, start: p ? p.start : '' }; };

/** What belongs to a copy right now: what was remembered, the supervisor's tree, and what names the folder. */
function members(dir, rec, list) {
  const found = new Map();
  const add = p => { if (p && p.pid > 1) found.set(p.pid, { pid: p.pid, start: p.start }); };
  for (const t of (rec && rec.tracked) || []) if (same(list, t)) add(t);
  for (const k of ['supervisor', 'reaper', 'electron']) if (rec && same(list, rec[k])) { add(rec[k]); descendants(list, rec[k].pid).forEach(add); }
  const env = new Set(envPids(dir));
  for (const p of list) if (env.has(p.pid) || p.command.includes(`--user-data-dir=${dir}`)) add(p);
  return [...found.values()];
}

function kill(list, targets, signal) {
  const keep = ancestors(list);
  for (const t of targets) {
    const p = list.find(q => q.pid === t.pid && q.start === t.start);
    if (!p || keep.has(p.pid) || /^\/Applications\//.test(p.command)) continue;
    try { process.kill(p.pid, signal); } catch {}
  }
}

/** End a copy for good: quit Electron, kill what is left of it, delete its folder. True when nothing is left. */
function teardown(dir) {
  if (!NAME.test(path.basename(dir)) || path.dirname(dir) !== BASE) throw new Error('not a test instance folder: ' + dir);
  const rec = readRec(dir);
  if (WIN) {
    if (rec && rec.electron) spawnSync('taskkill', ['/pid', String(rec.electron.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    for (const k of ['supervisor', 'reaper']) if (rec && rec[k] && rec[k].pid !== process.pid) { try { process.kill(rec[k].pid); } catch {} }
  } else {
    let list = procs();
    const all = new Map(members(dir, rec, list).map(p => [p.pid, p]));
    // Electron first, the polite way: the app then closes its terminals and stops its runs itself.
    if (rec && same(list, rec.electron)) {
      // Asked to quit like its menu's Quit does (over DevTools), with the time its shutdown takes:
      // an Electron ended by a signal stays listed by macOS as a running app, a dead icon in the Dock.
      const wait = ms => {
        for (const until = Date.now() + ms; Date.now() < until && same(list, rec.electron);) {
          sleep(200); list = procs();
          for (const p of members(dir, rec, list)) all.set(p.pid, p);
        }
      };
      if (rec.port) {
        const ask = `fetch('http://127.0.0.1:${Number(rec.port)}/json/version').then(r => r.json()).then(v => { const ws = new WebSocket(v.webSocketDebuggerUrl); ws.onopen = () => { ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); setTimeout(() => process.exit(0), 300); }; ws.onerror = () => process.exit(1); }).catch(() => process.exit(1));`;
        if (spawnSync(process.execPath, ['-e', ask], { timeout: 3000, stdio: 'ignore' }).status === 0) wait(8000);
      }
      if (same(list, rec.electron)) { kill(list, [rec.electron], 'SIGTERM'); wait(5000); }
    }
    for (let round = 0; round < 5; round++) {
      list = procs();
      for (const p of members(dir, rec, list)) all.set(p.pid, p);
      const left = [...all.values()].filter(p => p.pid !== process.pid && same(list, p));
      if (!left.length) break;
      kill(list, left, 'SIGKILL');
      sleep(200);
    }
  }
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    if (!fs.existsSync(dir)) return true;
    sleep(200);
  }
  return false;
}

/** Clear the copies nobody looks after any more: supervisor gone, or past the time limit. */
function sweep() {
  const list = procs(), cleared = [];
  for (const dir of dirs()) {
    const rec = readRec(dir);
    let age = Infinity;
    try { age = Date.now() - fs.statSync(dir).mtimeMs; } catch {}
    const starting = (!rec || !rec.supervisor) && age < 60000;
    const alive = !!rec && (WIN ? pidAlive(rec.supervisor) : same(list, rec.supervisor)) && Date.now() < rec.deadline + 30000;
    if (starting || alive) continue;
    teardown(dir); cleared.push(path.basename(dir));
  }
  return cleared;
}
function pidAlive(ref) { try { process.kill(ref.pid, 0); return true; } catch { return false; } }

// ---------- the supervisor and the reaper (internal) ----------

function supervise(dir) {
  const rec = readRec(dir);
  if (!rec) process.exit(1);
  const env = { ...process.env, PROMPTER_DEV_INSTANCE: '1', PROMPTER_DATA_DIR: dir, TMPDIR: path.join(dir, 'tmp') + path.sep, TMP: path.join(dir, 'tmp'), TEMP: path.join(dir, 'tmp') };
  delete env.ELECTRON_RUN_AS_NODE; delete env.PROMPTER_SMOKE;
  // The Electron binary itself, not node_modules/.bin/electron: that wrapper is one more process
  // between us and the app, and killing it leaves the app running.
  // Linux: the checkout's chrome-sandbox helper is not setuid root (npm cannot make it so), and
  // Electron aborts at start rather than run without it; the installed app's wrapper does the same.
  const flags = process.platform === 'linux' ? ['--no-sandbox'] : [];
  const child = spawn(require('electron'), ['.', `--remote-debugging-port=${rec.port}`, ...flags, ...(rec.args || [])], { cwd: ROOT, env, stdio: 'inherit' });
  const tracked = new Map();
  const note = () => {
    const list = procs();
    for (const p of descendants(list, process.pid)) tracked.set(p.pid, { pid: p.pid, start: p.start });
    for (const [pid, t] of tracked) if (!same(list, t)) tracked.delete(pid);
    rec.tracked = [...tracked.values()];
    writeRec(dir, rec);
    return list;
  };
  rec.supervisor = me();
  rec.electron = { pid: child.pid, start: (procs().find(p => p.pid === child.pid) || {}).start || '' };
  rec.deadline = Date.now() + rec.ttlMs;
  const reaper = spawn(process.execPath, [__filename, 'reap', dir], { detached: true, stdio: 'ignore' });
  reaper.unref();
  rec.reaper = { pid: reaper.pid, start: (procs().find(p => p.pid === reaper.pid) || {}).start || '' };
  note();

  let ending = false;
  const end = why => {
    if (ending) return;
    ending = true;
    console.error(`[dev-instance] ending: ${why}`);
    note();
    teardown(dir);
    process.exit(0);
  };
  child.on('exit', (code, sig) => end(`Electron exited (${sig || code})`));
  child.on('error', e => end('Electron did not start: ' + e.message));
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => end(sig));
  setInterval(() => {
    if (!fs.existsSync(recFile(dir))) return end('folder removed');
    if (Date.now() > rec.deadline) return end('time limit');
    if (rec.owner && !WIN && !same(procs(), rec.owner)) return end('the command that started it is gone');
    note();
  }, POLL);
}

function reap(dir) {
  setInterval(() => {
    if (!fs.existsSync(dir)) process.exit(0);
    const rec = readRec(dir);
    if (!rec || !rec.supervisor) return;
    const gone = WIN ? !pidAlive(rec.supervisor) : !same(procs(), rec.supervisor);
    if (gone || Date.now() > rec.deadline + 20000) { teardown(dir); process.exit(0); }
  }, POLL);
}

// ---------- commands ----------

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
async function cdpReady(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(1000) });
    return (await r.json()).some(t => t.type === 'page' && /^app:/.test(t.url));
  } catch { return false; }
}

async function start(opts) {
  sweep();
  const dir = fs.mkdtempSync(path.join(BASE, PREFIX));
  fs.mkdirSync(path.join(dir, 'tmp'));
  if (opts.seed) fs.cpSync(opts.seed, dir, { recursive: true });
  const port = opts.port || await freePort();
  const ttlMin = opts.ttl || DEFAULT_TTL_MIN;
  writeRec(dir, { id: path.basename(dir), dir, port, ttlMs: ttlMin * 60000, created: Date.now(), args: opts.args || [], owner: opts.owner || null });
  const log = fs.openSync(path.join(dir, 'instance.log'), 'a');
  spawn(process.execPath, [__filename, 'supervise', dir], { detached: true, stdio: ['ignore', log, log] }).unref();
  fs.closeSync(log);
  for (let i = 0; i < 60; i++) {
    if (await cdpReady(port)) {
      return { id: path.basename(dir), port, cdp: `http://127.0.0.1:${port}/json`, dir, log: path.join(dir, 'instance.log'), ttlMinutes: ttlMin, stop: `node scripts/dev-instance.js stop ${path.basename(dir)}` };
    }
    if (!fs.existsSync(dir)) throw new Error('the test instance ended while starting');
    await new Promise(r => setTimeout(r, 500));
  }
  let tail = '';
  try { tail = fs.readFileSync(path.join(dir, 'instance.log'), 'utf8').slice(-2000); } catch {}
  stop(dir);
  throw new Error('the test instance did not come up in 30 s\n' + tail);
}

/** Stop one copy: the supervisor does it; if it is gone or too slow, do it here. */
function stop(dir) {
  const rec = readRec(dir);
  if (!WIN && rec && same(procs(), rec.supervisor)) {
    try { process.kill(rec.supervisor.pid, 'SIGTERM'); } catch {}
    for (let i = 0; i < 100 && fs.existsSync(dir); i++) sleep(200);
  }
  return fs.existsSync(dir) ? teardown(dir) : true;
}

function parse(argv) {
  const o = { rest: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ttl') o.ttl = Math.max(1, Number(argv[++i]) || DEFAULT_TTL_MIN);
    else if (argv[i] === '--port') o.port = Number(argv[++i]) || 0;
    else if (argv[i] === '--seed') o.seed = path.resolve(argv[++i] || '');
    else if (argv[i] === '--all') o.all = true;
    else if (argv[i] === '--') { o.rest.push(...argv.slice(i + 1)); break; }
    else o.rest.push(argv[i]);
  }
  return o;
}

async function cli() {
  const [cmd, ...argv] = process.argv.slice(2);
  const o = parse(argv);
  if (cmd === 'supervise') return supervise(argv[0]);
  if (cmd === 'reap') return reap(argv[0]);
  if (cmd === 'start') return console.log(JSON.stringify(await start({ ...o, args: o.rest }), null, 2));
  if (cmd === 'list') {
    sweep();
    return console.log(JSON.stringify(dirs().map(readRec).filter(Boolean).map(r => ({ id: r.id, port: r.port, dir: r.dir, started: new Date(r.created).toISOString(), minutesLeft: Math.max(0, Math.round((r.deadline - Date.now()) / 60000)) })), null, 2));
  }
  if (cmd === 'stop') {
    const want = o.all ? dirs() : o.rest.map(id => path.join(BASE, path.basename(id)));
    if (!want.length) throw new Error('stop needs an id (see list) or --all');
    let ok = true;
    for (const dir of want) {
      if (!NAME.test(path.basename(dir))) throw new Error('not a test instance id: ' + path.basename(dir));
      const done = !fs.existsSync(dir) || stop(dir);
      console.log(`${path.basename(dir)}: ${done ? 'stopped' : 'COULD NOT REMOVE ' + dir}`);
      ok = ok && done;
    }
    sweep();
    process.exitCode = ok ? 0 : 1;
    return;
  }
  if (cmd === 'run') {
    if (!o.rest.length) throw new Error('run needs a command after --');
    const inst = await start({ ...o, owner: me() }); // the copy also ends when this process is gone
    const dir = inst.dir;
    const child = spawn(o.rest[0], o.rest.slice(1), { stdio: 'inherit', env: { ...process.env, PROMPTER_TEST_ID: inst.id, PROMPTER_TEST_PORT: String(inst.port), PROMPTER_TEST_DIR: dir } });
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { try { child.kill(sig); } catch {} stop(dir); process.exit(1); });
    const code = await new Promise(r => child.on('exit', c => r(c == null ? 1 : c)).on('error', e => { console.error(e.message); r(1); }));
    stop(dir);
    process.exitCode = code;
    return;
  }
  console.error('usage: dev-instance.js start [--ttl <minutes>] [--port <n>] | stop <id>|--all | list | run [--ttl <minutes>] -- <command...>');
  process.exitCode = 2;
}

if (require.main === module) cli().catch(e => { console.error(String((e && e.message) || e)); process.exit(1); });
module.exports = { start, stop, sweep, teardown };
