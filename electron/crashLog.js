'use strict';
// A record of how Prompter ended, kept in <data dir>/crash.log.
//
// A window that crashed or hung, a helper process that died and a main process that was killed or
// frozen left nothing to read afterwards. This writes one line when any of those happens, and a
// heartbeat file (<data dir>/alive.json: when the app last ran, with its memory and the system's)
// that a clean quit removes. A heartbeat still there at the next start means the app did not quit:
// its last figures go into the log, so "it crashed" has a time and a memory reading.

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_BYTES = 256 * 1024;
const BEAT_MS = 30000;
const mb = n => Math.round(n / 1048576);

/**
 * @param {{ dataDir: string, version?: string, metrics?: () => Array<{type:string, memory?:{workingSetSize:number}}>, now?: () => number, beatMs?: number }} o
 */
function createCrashLog({ dataDir, version = '', metrics = () => [], now = Date.now, beatMs = BEAT_MS }) {
  const file = path.join(dataDir, 'crash.log');
  const alive = path.join(dataDir, 'alive.json');
  let timer = null;

  function write(text) {
    const line = `${new Date(now()).toISOString()} [${version} pid ${process.pid}] ${String(text).replace(/\s*\n\s*/g, ' | ')}\n`;
    try { fs.appendFileSync(file, line, { mode: 0o600 }); } catch {}
    console.log(`[prompter] ${text}`);
  }
  // Memory of the app's processes (Electron reports KB) and what the system has left.
  function memory() {
    let app = 0; const by = {};
    try { for (const m of metrics()) { const k = (m.memory && m.memory.workingSetSize) || 0; app += k; by[m.type] = (by[m.type] || 0) + k; } } catch {}
    return { appMb: Math.round(app / 1024), byType: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, Math.round(v / 1024)])), freeMb: mb(os.freemem()), totalMb: mb(os.totalmem()) };
  }
  const memText = m => `app ${m.appMb} MB (${Object.entries(m.byType || {}).map(([k, v]) => `${k} ${v}`).join(', ')}), system free ${m.freeMb} of ${m.totalMb} MB`;
  function beat() { try { fs.writeFileSync(alive, JSON.stringify({ pid: process.pid, version, at: now(), ...memory() }), { mode: 0o600 }); } catch {} }

  /** At startup: say how the last run ended if it did not quit, then start this run's heartbeat. */
  function start() {
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_BYTES) { const b = fs.readFileSync(file); fs.writeFileSync(file, b.subarray(b.length - MAX_BYTES / 2), { mode: 0o600 }); }
    } catch {}
    let last = null;
    try { last = JSON.parse(fs.readFileSync(alive, 'utf8')); } catch {}
    if (last && last.at) write(`the previous run (${last.version || '?'}, pid ${last.pid}) did not quit: last alive ${new Date(last.at).toISOString()}, ${memText(last)}`);
    beat();
    timer = setInterval(beat, beatMs);
    if (timer.unref) timer.unref();
    return last;
  }
  /** A clean quit: nothing to report next time. */
  function stop() { clearInterval(timer); timer = null; try { fs.unlinkSync(alive); } catch {} }

  /** Electron's app: helper processes that died, and errors nothing caught. */
  function watchApp(app) {
    app.on('child-process-gone', (_e, d) => { if (d.reason !== 'clean-exit') write(`${d.type}${d.name ? ' (' + d.name + ')' : ''} process gone: ${d.reason}, exit code ${d.exitCode}; ${memText(memory())}`); });
    process.on('uncaughtExceptionMonitor', (err, origin) => write(`${origin}: ${(err && err.stack) || err}`));
  }
  /** A window: its page crashing, and hanging (with how long it hung). */
  function watchWindow(win, label = 'window') {
    let hungAt = 0;
    win.webContents.on('render-process-gone', (_e, d) => { if (d.reason !== 'clean-exit') write(`${label} page gone: ${d.reason}, exit code ${d.exitCode}; ${memText(memory())}`); });
    win.on('unresponsive', () => { hungAt = now(); write(`${label} stopped responding; ${memText(memory())}`); });
    win.on('responsive', () => { if (hungAt) write(`${label} responds again after ${Math.round((now() - hungAt) / 1000)} s`); hungAt = 0; });
  }
  return { start, stop, watchApp, watchWindow, write, file };
}

module.exports = { createCrashLog };
