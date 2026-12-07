'use strict';
// A `codex app-server` started for a moment, for requests that are not a chat turn: the plan's
// limits, the model list, a session's name, a fork, a title. Nothing here calls the model unless
// the caller starts a turn itself (title.js does, on a thread that is never saved).
//
// The handshake is the one bridge.js uses (initialize, then the `initialized` notification;
// app-server-protocol/src/protocol/common.rs). experimentalApi is off unless the caller needs an
// experimental field (`experimental: true`; what the opt-in changes is in bridge.js's header).

const { spawn } = require('child_process');
const { createRpc } = require('../../agent/rpc');

/**
 * Runs `fn(rpc, { onNotification })` against a fresh app-server and ends the process after it.
 * Rejects when the process can't start, ends early or `timeoutMs` passes.
 * @param {{ file:string, args:string[], verbatim?:boolean }} command  `codex app-server`.
 * @param {(rpc:Object, h:{ onNotification:(fn:(method:string, params:Object) => void) => void }) => Promise<any>} fn
 */
function withAppServer(command, fn, { env = process.env, timeoutMs = 15000, cwd, experimental = false } = {}) {
  return new Promise((resolve, reject) => {
    let child, done = false, listener = null;
    const finish = (err, v) => {
      if (done) return; done = true; clearTimeout(timer);
      try { child.stdin.end(); } catch {}
      setTimeout(() => { try { child.kill(); } catch {} }, 500).unref();
      if (err) reject(err); else resolve(v);
    };
    const timer = setTimeout(() => finish(new Error('Codex did not answer in time')), timeoutMs);
    try { child = spawn(command.file, command.args, { env, cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, windowsVerbatimArguments: !!command.verbatim }); }
    catch (e) { return finish(e); }
    child.on('error', e => finish(e));
    child.on('exit', () => finish(new Error('Codex ended before it answered')));
    child.stdin.on('error', () => {});
    const rpc = createRpc({ write: s => child.stdin.write(s) }, {
      version: false, // the app-server leaves out the "jsonrpc" member
      onNotification: (m, p) => { if (listener) { try { listener(m, p && typeof p === 'object' ? p : {}); } catch {} } },
      // Nothing is asked of the user here: a thread started by this helper never asks.
      onRequest: () => Promise.reject(Object.assign(new Error('not supported'), { code: -32601 })),
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => rpc.feed(d));
    (async () => {
      await rpc.request('initialize', { clientInfo: { name: 'prompter', title: 'Prompter', version: '' }, capabilities: { experimentalApi: !!experimental, requestAttestation: false } });
      rpc.notify('initialized');
      return fn(rpc, { onNotification: f => { listener = f; } });
    })().then(v => finish(null, v), e => finish(e instanceof Error ? e : new Error(String((e && e.message) || e))));
  });
}

module.exports = { withAppServer };
