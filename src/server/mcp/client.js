'use strict';
// Client side of the MCP socket (./socket.js): used by the stdio bridge (`prompter --mcp`,
// electron/mcp-stdio.js), the smoke test and the unit tests.

const net = require('net');

/**
 * Connect and authenticate. Resolves with { write(line), onLine(cb), onClose(cb), close() }
 * once the app accepted the token; rejects with the reason otherwise.
 * @param {{ socket:string, token:string, timeoutMs?:number }} o
 */
function connectMcp({ socket, token, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socket);
    sock.setEncoding('utf8');
    let buf = '', authed = false;
    const lineCbs = [], closeCbs = [];
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('Prompter did not answer')); }, timeoutMs);
    sock.on('connect', () => sock.write(JSON.stringify({ 'prompter-auth': token }) + '\n'));
    sock.on('error', e => { clearTimeout(timer); if (!authed) reject(e); });
    sock.on('close', () => { clearTimeout(timer); if (!authed) reject(new Error('Prompter closed the connection')); for (const cb of closeCbs) cb(); });
    sock.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!authed) {
          let m = null; try { m = JSON.parse(line); } catch {}
          clearTimeout(timer);
          if (m && m['prompter-auth'] === 'ok') {
            authed = true;
            resolve({
              write: l => { if (!sock.destroyed) sock.write(l.endsWith('\n') ? l : l + '\n'); },
              onLine: cb => lineCbs.push(cb),
              onClose: cb => closeCbs.push(cb),
              close: () => sock.end(),
            });
          } else { reject(new Error((m && m.error) || 'unauthorized')); sock.destroy(); }
          continue;
        }
        for (const cb of lineCbs) cb(line);
      }
    });
  });
}

/** A small JSON-RPC client over connectMcp, for tests and the smoke run. */
async function mcpClient(o) {
  const c = await connectMcp(o);
  let id = 0;
  const pending = new Map();
  c.onLine(line => {
    let m; try { m = JSON.parse(line); } catch { return; }
    const p = m && pending.get(m.id);
    if (p) { pending.delete(m.id); p(m); }
  });
  c.onClose(() => { for (const p of pending.values()) p({ error: { code: -32000, message: 'connection closed' } }); pending.clear(); });
  const rpc = (method, params) => new Promise(resolve => {
    const n = ++id;
    pending.set(n, resolve);
    c.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, ...(params ? { params } : {}) }));
  });
  /** tools/call that throws on protocol errors and isError results; returns the content array. */
  async function call(name, args = {}) {
    const r = await rpc('tools/call', { name, arguments: args });
    if (r.error) throw new Error(`${name}: ${r.error.message}`);
    if (r.result.isError) throw new Error(`${name}: ${r.result.content[0].text}`);
    return r.result.content;
  }
  return { rpc, call, notify: (method, params) => c.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })), close: c.close };
}

module.exports = { connectMcp, mcpClient };
