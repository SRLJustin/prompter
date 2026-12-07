'use strict';
// The on-device model's process: llama.cpp's `llama-server`, started when something is asked of
// the model and stopped again after a while without requests, so it holds memory only while it
// is in use. Loading a model this size takes well under a second.
//
// It is reachable from this computer only: over a Unix socket in Prompter's data folder where
// the platform has them, else on 127.0.0.1 at a port the system picks, and in both cases only
// with a key made for this one process. Requests are answered one at a time.

const fs = require('fs');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const SOCKET_MAX = 100; // sun_path is 104 bytes on macOS, 108 on Linux

const ownEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LLAMA_|HF_|MODEL_ENDPOINT)/i.test(k)));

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
  const idleMs = o.idleMs == null ? 90000 : o.idleMs, startMs = o.startMs || 60000;
  const pidFile = path.join(o.dir, 'server.pid');
  let proc = null, target = null, key = null, starting = null, idle = null, tail = Promise.resolve(), closed = false;

  function call(method, urlPath, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      const data = body == null ? null : Buffer.from(JSON.stringify(body));
      const req = http.request({ ...target, method, path: urlPath, headers: { authorization: `Bearer ${key}`, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, res => {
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
    if (!pid || process.platform === 'win32') return;
    try {
      const args = String(spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '');
      if (args.includes(o.dir)) process.kill(pid, 'SIGKILL');
    } catch {}
  }

  function stop() {
    clearTimeout(idle); idle = null;
    const p = proc; proc = null; target = null; starting = null;
    if (p) { try { p.kill('SIGKILL'); } catch {} }
    try { fs.unlinkSync(pidFile); } catch {}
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
    const args = ['-m', model, '--host', host, ...(port ? ['--port', String(port)] : []), '-c', String(o.context || 4096), '-ngl', o.gpu ? '99' : '0', '--parallel', '1', '--no-ui'];
    // The key goes in the environment, not on the command line other users can read. The server
    // reads its options from LLAMA_* variables too: none of the user's are passed on, so nothing
    // set for another llama.cpp can switch on its tools, its chat page or a network address.
    const child = (o.spawnFn || spawn)(bin, args, { cwd: path.dirname(bin), stdio: 'ignore', windowsHide: true, env: { ...ownEnv(), LLAMA_API_KEY: key } });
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
  function request(urlPath, body, { timeoutMs = 8000 } = {}) {
    const run = async () => {
      clearTimeout(idle); idle = null;
      try {
        await ensure();
        const r = await call('POST', urlPath, body, timeoutMs);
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
  return { request, stop, loaded: () => !!(proc && target && !starting), close() { closed = true; stop(); } };
}

module.exports = { createServer };
