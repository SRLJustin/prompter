'use strict';
// Starts git and gh for the main process, from a small process of its own (Electron's
// utilityProcess). Starting a process copies the starting process's memory map: from the main
// process (800 MB) that blocked it 8-40 ms per git call, and that process also carries the
// window's keystrokes. From here it costs about a millisecond, and not on the main thread.
//
//   const h = helper();          // null outside Electron (tests, plain node): start directly then
//   h.run(file, args, opts)      -> Promise<{ error: { code, killed, signal, message } | null, stdout, stderr }>
//   direct({ file, args, opts }) -> the same, started from this process
//
// opts: cwd, env, timeout, maxBuffer, input, killSignal (as execFile's).

const { execFile } = require('child_process');

// ---- the helper's side
if (process.parentPort && process.env.PROMPTER_SPAWN_HELPER === '1') {
  process.parentPort.on('message', ({ data: m }) => {
    if (!m || typeof m.id !== 'number') return;
    direct(m).then(r => process.parentPort.postMessage({ id: m.id, ...r }));
  });
}

// ---- the main process's side
let proc = null, broken = false, seq = 0;
const waiting = new Map(); // id -> { resolve, msg }

function start() {
  if (broken) return null;
  let utilityProcess;
  try { ({ utilityProcess } = require('electron')); } catch {}
  if (!utilityProcess || typeof utilityProcess.fork !== 'function') { broken = true; return null; }
  try {
    proc = utilityProcess.fork(__filename, [], { serviceName: 'Prompter git', stdio: 'ignore', env: { ...process.env, PROMPTER_SPAWN_HELPER: '1' } });
  } catch { broken = true; return null; }
  proc.on('message', m => { const w = m && waiting.get(m.id); if (w) { waiting.delete(m.id); w.resolve(m); } });
  proc.on('exit', () => {
    proc = null;
    // What was in flight is started directly; the next call starts a new helper.
    const left = [...waiting.values()]; waiting.clear();
    for (const w of left) direct(w.msg).then(w.resolve);
  });
  return proc;
}

function direct(m) {
  return new Promise(resolve => {
    let child;
    try { child = execFile(m.file, m.args, {
      cwd: m.opts.cwd, env: m.opts.env, timeout: m.opts.timeout, maxBuffer: m.opts.maxBuffer,
      windowsHide: true, encoding: 'utf8', killSignal: m.opts.killSignal || 'SIGKILL',
    }, (err, stdout, stderr) => resolve({
      stdout: stdout || '', stderr: stderr || '',
      error: err ? { code: err.code, killed: !!err.killed, signal: err.signal || null, message: String(err.message || '') } : null,
    })); } catch (e) { resolve({ stdout: '', stderr: '', error: { code: e.code || null, killed: false, signal: null, message: String(e.message || e) } }); return; }
    if (m.opts.input != null) { child.stdin.on('error', () => {}); child.stdin.end(m.opts.input); }
  });
}

/** The helper, started on first use; null where there is none (then the caller starts the program itself). */
function helper() {
  if (process.platform === 'win32') return null; // Windows starts processes without copying the parent
  if (!proc && !start()) return null;
  return {
    run(file, args, opts) {
      const msg = { id: ++seq, file, args, opts };
      return new Promise(resolve => {
        waiting.set(msg.id, { resolve, msg });
        try { proc.postMessage(msg); } catch { waiting.delete(msg.id); direct(msg).then(resolve); }
      });
    },
  };
}

module.exports = { helper, direct };
