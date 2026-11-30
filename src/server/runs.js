'use strict';
// Chat turns: one CLI process per turn, its events replayed to every SSE client.

const crypto = require('crypto');
const { spawn } = require('child_process');
const { stopProcess } = require('./proc');

/**
 * @param {{ store: object, activeBySession: Map<string,string> }} deps
 */
function createRuns({ store, activeBySession }) {
  const runs = new Map();
  let lastCommands = [];

  function broadcast(run, ev) {
    run.events.push(ev);
    const data = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of run.clients) res.write(data);
  }

  /** @param {import('./providers').Provider} provider @param {import('./providers').TurnSpec} spec */
  function start(provider, { sessionId, cwd }, spec) {
    const runId = crypto.randomUUID();
    let cleaned = false;
    const cleanup = () => { if (!cleaned && spec.cleanup) { cleaned = true; try { spec.cleanup(); } catch {} } };
    let proc;
    try { proc = spawn(spec.command.file, spec.command.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: !!spec.command.verbatim }); }
    catch (e) { cleanup(); throw e; }
    const run = { proc, events: [], clients: new Set(), done: false, sessionId, cwd, provider: provider.id };
    runs.set(runId, run);
    if (sessionId) activeBySession.set(sessionId, runId);
    const parse = provider.createTurnParser();
    let buf = '';
    proc.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const r = parse(line);
        if (r.sessionId && !run.sessionId) {
          run.sessionId = r.sessionId; activeBySession.set(r.sessionId, runId);
          // Sessions started in Prompter pin themselves.
          if (!sessionId && !store.state.pins.includes(r.sessionId)) store.setListFlag('pins', r.sessionId, true);
        }
        if (r.commands) lastCommands = r.commands;
        if (r.rateLimit) {
          store.state.rateLimit = { ...r.rateLimit, at: Date.now() }; store.save();
          broadcast(run, { type: 'ratelimit', info: store.state.rateLimit });
        }
        for (const ev of r.events) broadcast(run, ev);
      }
    });
    let stderr = '';
    proc.stderr.on('data', c => { stderr += c.toString('utf8'); if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    proc.on('error', err => broadcast(run, { type: 'error', text: String(err) }));
    proc.on('close', code => {
      cleanup();
      if (code !== 0 && stderr.trim()) broadcast(run, { type: 'error', text: stderr.trim().slice(-4000) });
      broadcast(run, { type: 'end', code, sessionId: run.sessionId });
      run.done = true;
      for (const res of run.clients) res.end();
      run.clients.clear();
      if (run.sessionId && activeBySession.get(run.sessionId) === runId) activeBySession.delete(run.sessionId);
      setTimeout(() => runs.delete(runId), 10 * 60 * 1000).unref();
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(spec.input);
    return runId;
  }

  function attach(runId, req, res) {
    const run = runs.get(runId);
    if (!run) return false;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const ev of run.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    if (run.done) { res.end(); return true; }
    res.write(`data: ${JSON.stringify({ type: 'replayed' })}\n\n`);
    run.clients.add(res);
    req.on('close', () => run.clients.delete(res));
    return true;
  }

  function stop(runId) {
    const run = runs.get(runId);
    if (run && !run.done) stopProcess(run.proc, 'SIGINT');
  }

  function stopAll() { for (const run of runs.values()) if (!run.done) stopProcess(run.proc); }

  return { start, attach, stop, stopAll, commands: () => lastCommands };
}

module.exports = { createRuns };
