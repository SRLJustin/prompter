'use strict';
// Interactive terminals: the real CLI in a pseudo-terminal, streamed to xterm.js over SSE.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnPty } = require('./pty');

function createTerminals({ activeBySession }) {
  const terms = new Map(); // id -> { pty, chunks, size, clients, done, exitCode, sessionId, kind, cwd }

  function send(t, obj) { const d = `data: ${JSON.stringify(obj)}\n\n`; for (const res of t.clients) res.write(d); }

  /** @param {{ command, env, cwd, cols, rows, sessionId, kind, label, onExit }} o */
  function start(o) {
    const cols = Math.max(20, Math.min(400, Number(o.cols) || 100)), rows = Math.max(5, Math.min(200, Number(o.rows) || 30));
    const pty = spawnPty({ file: o.command.file, args: o.command.args, verbatim: o.command.verbatim, cwd: o.cwd, env: o.env, cols, rows });
    const id = crypto.randomUUID();
    const t = { id, pty, chunks: [], size: 0, clients: new Set(), done: false, exitCode: null, sessionId: o.sessionId || null, kind: o.kind, cwd: o.cwd, label: o.label || null, prog: path.basename(String(o.command.file || '')).replace(/\.exe$/i, ''), scope: o.scope || null, title: o.title || null, startedAt: Date.now(), written: 0 };
    terms.set(id, t);
    if (t.sessionId) activeBySession.set(t.sessionId, 'term:' + id);
    pty.onData(chunk => {
      t.chunks.push(chunk); t.size += chunk.length; t.written += chunk.length;
      while (t.size > 512 * 1024 && t.chunks.length > 1) t.size -= t.chunks.shift().length;
      send(t, { d: chunk.toString('base64') });
    });
    pty.onExit(code => {
      if (t.done) return;
      t.done = true; t.exitCode = code; send(t, { exit: code });
      for (const cb of t.waiters || []) { try { cb(code); } catch {} }
      t.waiters = null;
      for (const res of t.clients) res.end();
      t.clients.clear();
      if (t.sessionId && activeBySession.get(t.sessionId) === 'term:' + id) activeBySession.delete(t.sessionId);
      if (o.onExit) o.onExit(code);
      setTimeout(() => terms.delete(id), 5 * 60 * 1000).unref();
    });
    return id;
  }

  const get = id => terms.get(id) || null;

  function attach(t, req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    if (t.chunks.length) res.write(`data: ${JSON.stringify({ d: Buffer.concat(t.chunks).toString('base64') })}\n\n`);
    if (t.done) { res.write(`data: ${JSON.stringify({ exit: t.exitCode ?? 0 })}\n\n`); return res.end(); }
    t.clients.add(res);
    req.on('close', () => t.clients.delete(res));
  }

  function input(t, data) { if (!t.done && typeof data === 'string') t.pty.write(data); }
  function resize(t, cols, rows) {
    const c = Math.max(20, Math.min(400, Number(cols) || 100)), r = Math.max(5, Math.min(200, Number(rows) || 30));
    if (!t.done) t.pty.resize(c, r);
  }
  /** Call `cb(exitCode)` when the terminal ends (now, if it has). */
  function whenDone(t, cb) { if (t.done) cb(t.exitCode); else (t.waiters || (t.waiters = [])).push(cb); }
  function kill(t) { if (!t.done) t.pty.kill(); }
  // SIGINT goes in as Ctrl+C so it reaches the foreground program on every OS (and through ConPTY).
  function signal(t, sig) {
    if (t.done) return;
    if (sig === 'SIGINT') { t.pty.write('\x03'); return; }
    if (process.platform === 'win32' || !t.pty.pid) { t.pty.kill(); return; }
    try { process.kill(t.pty.pid, sig); } catch { t.pty.kill(); }
  }
  /** For tab titles and close confirmations: the shell's pid, foreground program and folder. */
  function info(t) {
    let cwd = t.cwd || null;
    // Linux exposes the shell's current folder; elsewhere the start folder is the best we know.
    if (!t.done && t.pty.pid && process.platform === 'linux') { try { cwd = fs.readlinkSync(`/proc/${t.pty.pid}/cwd`); } catch {} }
    let proc = null; try { proc = t.pty.process || null; } catch {}
    return { id: t.id, pid: t.pty.pid || null, alive: !t.done, exitCode: t.exitCode, kind: t.kind || null, label: t.label, cwd, process: proc, startedAt: t.startedAt };
  }
  /**
   * Whether a program other than the shell holds the terminal (a typed command still runs): true,
   * false, or null where that cannot be told (Windows). Linux: the tty's foreground process group
   * (tpgid in /proc/<pid>/stat) against the shell's pid; macOS: node-pty's foreground program name.
   */
  function busy(t) {
    if (t.done || !t.pty.pid) return false;
    if (process.platform === 'linux') {
      try { const s = fs.readFileSync(`/proc/${t.pty.pid}/stat`, 'utf8'); const tpgid = Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[5]); return tpgid > 0 ? tpgid !== t.pty.pid : null; } catch { return null; }
    }
    if (process.platform === 'darwin') { try { const p = t.pty.process; return p ? p !== t.prog : null; } catch { return null; } }
    return null;
  }
  /** Scrollback as one Buffer, and the total bytes ever written (to find output after a point). */
  function output(t) { return { buf: Buffer.concat(t.chunks.map(c => (Buffer.isBuffer(c) ? c : Buffer.from(c)))), end: t.written }; }
  function killAll() { for (const t of terms.values()) kill(t); }
  // Live terminal-pane terminals (plain shells, agents' commands), so the pane can reattach after
  // the UI reloads. `scope`: the chat an agent's terminal belongs to.
  function list() {
    return [...terms.values()].filter(t => !t.done && (t.kind === 'shell' || t.kind === 'command'))
      .map(t => ({ id: t.id, kind: t.kind, cwd: t.cwd, label: t.label, scope: t.scope, title: t.title, startedAt: t.startedAt }));
  }

  return { start, get, attach, input, resize, whenDone, kill, signal, busy, info, killAll, list, output };
}

module.exports = { createTerminals };
