'use strict';
// JSON-RPC 2.0 over a child process's stdio, one JSON object per line: what the Codex app-server
// and the Gemini CLI's ACP mode speak. Both sides send requests: ours get a promise for the
// answer, the agent's are answered by onRequest (approvals, file reads, terminals...).
//
// Codex's app-server leaves out the "jsonrpc" member on the wire and accepts messages without it;
// ACP requires it. `version: false` leaves it out.

const ERR = { parse: -32700, invalid: -32600, method: -32601, params: -32602, internal: -32603 };

class RpcError extends Error {
  constructor(message, code = ERR.internal, data) { super(message); this.code = code; if (data !== undefined) this.data = data; }
}

/**
 * @param {{ write: (line:string) => void }} out  Where our messages go (the child's stdin).
 * @param {Object} o
 * @param {(method:string, params:any) => void} [o.onNotification]
 * @param {(method:string, params:any, id:any) => Promise<any>|any} [o.onRequest]  Its value is the result; a throw is the error.
 * @param {boolean} [o.version]  Send "jsonrpc": "2.0" (default true).
 * @param {(line:string) => void} [o.onBadLine]  A line that is not JSON (a CLI's stray output).
 */
function createRpc(out, { onNotification = () => {}, onRequest = null, version = true, onBadLine = () => {} } = {}) {
  let next = 1, buf = '', closed = false;
  const pending = new Map(); // id -> { resolve, reject, method }
  const v = version ? { jsonrpc: '2.0' } : {};
  const send = msg => { if (!closed) out.write(JSON.stringify({ ...v, ...msg }) + '\n'); };

  function request(method, params) {
    if (closed) return Promise.reject(new RpcError('connection closed'));
    const id = next++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method });
      send(params === undefined ? { id, method } : { id, method, params });
    });
  }
  function notify(method, params) { send(params === undefined ? { method } : { method, params }); }

  async function answer(msg) {
    if (!onRequest) return send({ id: msg.id, error: { code: ERR.method, message: `Method not found: ${msg.method}` } });
    try { const result = await onRequest(msg.method, msg.params, msg.id); send({ id: msg.id, result: result === undefined ? null : result }); }
    catch (e) { send({ id: msg.id, error: { code: Number.isInteger(e && e.code) ? e.code : ERR.internal, message: String((e && e.message) || e), ...(e && e.data !== undefined ? { data: e.data } : {}) } }); }
  }

  function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const isReq = typeof msg.method === 'string';
    if (isReq && msg.id !== undefined && msg.id !== null) { answer(msg); return; }
    if (isReq) { try { onNotification(msg.method, msg.params); } catch {} return; }
    const p = pending.get(msg.id); if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new RpcError(String(msg.error.message || 'error'), msg.error.code, msg.error.data));
    else p.resolve(msg.result);
  }

  /** A chunk of the child's stdout. */
  function feed(chunk) {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { onBadLine(line); continue; }
      handle(msg);
    }
  }

  /** The child is gone: every request still waiting fails. */
  function close(reason = 'the agent process ended') {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) p.reject(new RpcError(`${reason} (waiting for ${p.method})`));
    pending.clear();
  }

  return { request, notify, feed, close, get closed() { return closed; } };
}

module.exports = { createRpc, RpcError, ERR };
