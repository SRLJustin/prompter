'use strict';
// The on-device model's process: llama.cpp's `llama-server`, started when something is asked of
// the model and stopped again after a minute without requests, so it holds memory only while it
// is in use. Loading a model this size takes about a third of a second.
//
// It never outlives Prompter:
//  - quitting stops it (close(), and the process's own exit as a last resort);
//  - on macOS and Linux a watcher beside it holds a pipe from Prompter and ends the server the
//    moment that pipe closes, which is what happens when Prompter crashes or is killed;
//  - on Windows, which has no such shell, a server left behind unloads the model by itself
//    after two minutes idle (--sleep-idle-seconds) and is ended when Prompter next starts.
//
// It is kept small: a 2048-token context in 512-token batches, and none of llama-server's own
// caches (its prompt cache alone may grow to 8 GB of memory by default; measured here it took
// the process from 140 MB to 380 MB within 36 requests). On a CPU build at most 4 threads.
//
// It is reachable from this computer only: over a Unix socket in Prompter's data folder where
// the platform has them, else on 127.0.0.1 at a port the system picks, and in both cases only
// with a key made for this one process. Requests are answered one at a time.

const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const SOCKET_MAX = 100; // sun_path is 104 bytes on macOS, 108 on Linux

const ownEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LLAMA_|HF_|MODEL_ENDPOINT)/i.test(k)));

// Half the cores, 4 at most: enough for a model this small, and the computer stays responsive.
const threads = () => Math.max(1, Math.min(4, Math.floor((os.cpus().length || 2) / 2)));
// (A background command's input is /dev/null in a shell without job control, so the pipe is
// first copied to descriptor 3 for `cat`; the server itself does not get that copy.)
const WATCHED = 'exec 3<&0; (cat <&3 >/dev/null; kill -9 $$ 2>/dev/null) & exec "$0" "$@" 3<&-';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/**
 * @param {{ dir:string, bin:() => string|null, model:() => string|null, context?:number, gpu?:boolean, idleMs?:number, startMs?:number, spawnFn?:Function }} o
 */
function createServer(o) {
  const idleMs = o.idleMs == null ? 60000 : o.idleMs, startMs = o.startMs || 60000;
  const pidFile = path.join(o.dir, 'server.pid');
  let proc = null, target = null, key = null, starting = null, idle = null, tail = Promise.resolve(), closed = false;

  function call(method, urlPath, body, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const data = body == null ? null : Buffer.from(JSON.stringify(body));
      // An aborted request closes its connection, and the server stops generating for it.
      const req = http.request({ ...target, method, path: urlPath, ...(signal ? { signal } : {}), headers: { authorization: `Bearer ${key}`, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {} resolve({ status: res.statusCode, json: j }); });
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
      req.end(data);
    });
  }

  // A server left behind by a Prompter that crashed: ended when it still is ours.
  function reap() {
    let pid = 0; try { pid = Number(fs.readFileSync(pidFile, 'utf8')); } catch { return; }
    try { fs.unlinkSync(pidFile); } catch {}
    if (!pid) return;
    try {
      // The pid may belong to another program by now: only a llama-server is ended.
      const mine = process.platform === 'win32'
        ? /llama-server/i.test(String(spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }).stdout || ''))
        : String(spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '').includes(o.dir);
      if (mine) process.kill(pid, 'SIGKILL');
    } catch {}
  }

  function stop() {
    clearTimeout(idle); idle = null;
    const p = proc, t = target; proc = null; target = null; starting = null;
    if (p) { try { p.kill('SIGKILL'); } catch {} try { if (p.stdin) p.stdin.destroy(); } catch {} } // closing the pipe ends its watcher too
    try { fs.unlinkSync(pidFile); } catch {}
    if (t && t.socketPath) { try { fs.unlinkSync(t.socketPath); } catch {} }
  }

  async function start() {
    const bin = o.bin(), model = o.model();
    if (!bin || !model) throw new Error('the on-device model is not installed');
    reap();
    key = crypto.randomBytes(24).toString('base64url');
    const sock = path.join(o.dir, 'llm.sock');
    const useSock = process.platform !== 'win32' && Buffer.byteLength(sock) <= SOCKET_MAX;
    let host, port = null;
    if (useSock) { try { fs.unlinkSync(sock); } catch {} host = sock; target = { socketPath: sock }; }
    else { port = await freePort(); host = '127.0.0.1'; target = { host, port }; }
    const args = ['-m', model, '--host', host, ...(port ? ['--port', String(port)] : []), '--parallel', '1', '--no-ui', '--no-slots',
      '-c', String(o.context || 2048), '-b', '512', '--cache-ram', '0', '--ctx-checkpoints', '0',
      // No thinking: newer models (Qwen3.5) would spend a name's few tokens on it and answer nothing.
      '--reasoning-budget', '0',
      ...(o.gpu ? ['-ngl', '99'] : ['-ngl', '0', '-t', String(threads())]),
      ...(idleMs > 0 ? ['--sleep-idle-seconds', String(Math.round(idleMs / 1000) + 60)] : [])];
    // The key goes in the environment, not on the command line other users can read. The server
    // reads its options from LLAMA_* variables too: none of the user's are passed on, so nothing
    // set for another llama.cpp can switch on its tools, its chat page or a network address.
    const opts = { cwd: path.dirname(bin), windowsHide: true, env: { ...ownEnv(), LLAMA_API_KEY: key } };
    // The watcher (see the top of this file): `cat` waits on the pipe from Prompter and ends when
    // it closes; the shell itself becomes the server (exec), so the child's pid is the server's.
    const child = process.platform === 'win32'
      ? (o.spawnFn || spawn)(bin, args, { ...opts, stdio: 'ignore' })
      : (o.spawnFn || spawn)('/bin/sh', ['-c', WATCHED, bin, ...args], { ...opts, stdio: ['pipe', 'ignore', 'ignore'] });
    if (child.stdin) child.stdin.on('error', () => {});
    proc = child;
    try { fs.writeFileSync(pidFile, String(child.pid)); } catch {}
    let failed = null;
    child.on('error', e => { failed = e; if (proc === child) stop(); });
    child.on('exit', () => { failed = failed || new Error('the model server stopped'); if (proc === child) stop(); });
    const until = Date.now() + startMs;
    for (;;) {
      if (failed) throw failed;
      if (proc !== child) throw new Error('the model server was stopped');
      try { if ((await call('GET', '/health', null, 2000)).status === 200) return; } catch {}
      if (Date.now() > until) { stop(); throw new Error('the model server did not start in time'); }
      await new Promise(r => setTimeout(r, 60));
    }
  }

  function ensure() {
    if (closed) return Promise.reject(new Error('closed'));
    if (proc && target && !starting) return Promise.resolve();
    if (!starting) { const s = start().then(() => { if (starting === s) starting = null; }, e => { if (starting === s) starting = null; throw e; }); starting = s; }
    return starting;
  }

  /**
   * POST a request to the model, starting it first when needed. One at a time.
   * @returns {Promise<Object>} the server's JSON answer
   */
  function request(urlPath, body, { timeoutMs = 8000, signal, method = 'POST' } = {}) {
    const run = async () => {
      if (signal && signal.aborted) throw new Error('aborted'); // given up while it waited its turn: the model is not started for it
      clearTimeout(idle); idle = null;
      try {
        await ensure();
        const r = await call(method, urlPath, body, timeoutMs, signal);
        if (r.status !== 200 || !r.json) throw new Error(`model server answered ${r.status}`);
        return r.json;
      } finally {
        clearTimeout(idle);
        if (proc && idleMs > 0) { idle = setTimeout(stop, idleMs); if (idle.unref) idle.unref(); }
      }
    };
    const p = tail.then(run, run);
    tail = p.catch(() => {});
    return p;
  }

  reap();
  // Prompter exiting without close() (app.exit, an uncaught error): still no server left behind.
  const onExit = () => stop();
  process.once('exit', onExit);
  return { request, stop, loaded: () => !!(proc && target && !starting), close() { closed = true; process.removeListener('exit', onExit); stop(); } };
}

module.exports = { createServer };
