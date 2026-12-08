'use strict';
// The built-in MCP server's only transport: a local socket owned by the app.
//
//   Linux / macOS: a Unix domain socket (mode 0600) inside a private 0700 folder of its own:
//                  <data dir>/run, or when that path is too long for a socket, the per-user
//                  runtime dir ($XDG_RUNTIME_DIR, already 0700), else a fresh 0700 folder in the
//                  temp dir. The folder, not the socket's own mode, is what keeps other users
//                  out, so there is no window between bind() and chmod() and no process-wide
//                  umask change.
//   Windows:       a named pipe whose name is derived from the user and data dir plus a random
//                  part per run, so no other process can create it first.
//
// Nothing listens on TCP. The wire format is newline-delimited JSON, the same as MCP's stdio
// transport, so the bridge (electron/mcp-stdio.js) only has to copy lines. The first line a
// client sends must be {"prompter-auth":"<token>"}: a per-run grant token or the app token.
// Anything else, a wrong token, or a client that says nothing for 5 seconds, is disconnected.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { rpcError, ERR } = require('./protocol');

const MAX_LINE = 1024 * 1024;
const AUTH_TIMEOUT_MS = 5000;
const MAX_CLIENTS = 64;
const MAX_PENDING = 64; // queued messages per client
const UNIX_PATH_MAX = 100; // sun_path is 104 bytes on macOS, 108 on Linux

/**
 * Where the socket (or pipe) for a data dir lives. Clients never guess it: they get it from the
 * grant's environment or the endpoint file, which is why the Windows pipe name can carry a random
 * part. A short random folder is only created (0700) when neither the data dir nor
 * $XDG_RUNTIME_DIR gives a short enough path, so another user can't squat a predictable name in
 * the shared temp dir.
 */
function socketPathFor(dataDir) {
  let user = '';
  try { user = os.userInfo().username || ''; } catch {}
  const id = crypto.createHash('sha256').update(path.resolve(dataDir) + '\0' + user).digest('hex').slice(0, 16);
  if (process.platform === 'win32') return `\\\\.\\pipe\\prompter-${id}-${crypto.randomBytes(8).toString('hex')}-mcp`;
  const inData = path.join(dataDir, 'run', 'mcp.sock');
  if (Buffer.byteLength(inData) <= UNIX_PATH_MAX) return inData;
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg && path.isAbsolute(xdg) && privateDir(xdg)) {
    const p = path.join(xdg, `prompter-${id}.sock`);
    if (Buffer.byteLength(p) <= UNIX_PATH_MAX) return p;
  }
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-')), 'mcp.sock');
}
// The folder must be ours and closed to others (the XDG spec promises this for the runtime dir).
function privateDir(dir) {
  try { const st = fs.statSync(dir); return st.isDirectory() && (typeof process.getuid !== 'function' || st.uid === process.getuid()) && (st.mode & 0o077) === 0; }
  catch { return false; }
}
/** Create the socket's folder 0700 (or tighten one we own) and refuse to bind in an open one. */
function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (privateDir(dir)) return;
  try { fs.chmodSync(dir, 0o700); } catch {}
  if (!privateDir(dir)) throw new Error(`the MCP socket folder ${dir} is not private to this user (it must be mode 0700)`);
}

/**
 * @param {Object} o
 * @param {string} o.socketPath
 * @param {(token:string) => object|null} o.authorize   mcp.authorize
 * @param {{ handleMessage: (msg, ctx) => Promise<object|null> }} o.protocol
 * @param {() => boolean} [o.enabled]   The MCP setting; when off every client is turned away.
 * @returns {Promise<{ path:string, close:() => Promise<void>, clients:() => number }>}
 */
async function listenMcpSocket({ socketPath, authorize, protocol, enabled = () => true }) {
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: false }, sock => {
    if (sockets.size >= MAX_CLIENTS) { sock.destroy(); return; }
    sockets.add(sock);
    // Aborted when the client is gone: a tool waiting for a person (a permission prompt) stops waiting.
    const gone = new AbortController();
    const calls = new Map(); // request id -> AbortController of a call still running (notifications/cancelled)
    sock.on('close', () => { sockets.delete(sock); gone.abort(); });
    sock.on('error', () => {});
    sock.setEncoding('utf8');
    let grant = null, buf = '', chain = Promise.resolve(), pending = 0, dead = false;
    const write = obj => { if (!sock.destroyed && !dead) sock.write(JSON.stringify(obj) + '\n'); };
    // Refused: say why, then drop the connection. Nothing else this client sent (more lines in
    // the same chunk, another token to try) is read after this.
    const deny = error => {
      if (dead) return;
      write({ 'prompter-auth': 'denied', error });
      dead = true; buf = '';
      sock.pause();
      sock.end(() => sock.destroy());
      setTimeout(() => sock.destroy(), 1000).unref();
    };
    const authTimer = setTimeout(() => { if (!grant) { dead = true; sock.destroy(); } }, AUTH_TIMEOUT_MS);
    authTimer.unref();

    function onLine(line) {
      if (dead || !line.trim()) return;
      if (!grant) {
        let m = null;
        try { m = JSON.parse(line); } catch {}
        const tok = m && typeof m === 'object' && !Array.isArray(m) ? m['prompter-auth'] : null;
        const g = typeof tok === 'string' ? authorize(tok) : null;
        clearTimeout(authTimer);
        if (!g) { deny('unauthorized'); return; }
        if (!enabled()) { deny("Prompter's built-in tools are turned off in Settings"); return; }
        grant = g;
        write({ 'prompter-auth': 'ok' });
        return;
      }
      // One message at a time per client, in order, like the stdio transport.
      if (++pending > MAX_PENDING) { write(rpcError(null, ERR.INVALID_REQUEST, 'too many requests in flight')); dead = true; sock.destroy(); return; }
      chain = chain.then(async () => {
        let msg;
        try { msg = JSON.parse(line); } catch { write(rpcError(null, ERR.PARSE, 'parse error: not valid JSON')); return; }
        if (!enabled()) { if (msg && msg.id != null) write(rpcError(msg.id, ERR.INVALID_REQUEST, "Prompter's built-in tools are turned off in Settings")); return; }
        const ctx = { grant, signal: gone.signal, calls };
        // A call that waits for a person is answered when it is ready; the client's other messages go on.
        if (protocol.isDetached && protocol.isDetached(msg)) { protocol.handleMessage(msg, ctx).then(r => { if (r) write(r); }, () => {}); return; }
        if (Array.isArray(msg)) {
          if (!msg.length || msg.length > 50) { write(rpcError(null, ERR.INVALID_REQUEST, 'batch must hold 1 to 50 messages')); return; }
          const out = [];
          for (const m of msg) { const r = await protocol.handleMessage(m, ctx); if (r) out.push(r); }
          if (out.length) write(out);
          return;
        }
        const r = await protocol.handleMessage(msg, ctx);
        if (r) write(r);
      }).catch(() => {}).then(() => { pending--; });
    }

    sock.on('data', chunk => {
      if (dead) return;
      buf += chunk;
      let i;
      while (!dead && (i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); onLine(line); }
      if (!dead && buf.length > MAX_LINE) { write(rpcError(null, ERR.INVALID_REQUEST, 'message too large')); dead = true; sock.destroy(); }
    });
  });
  server.on('error', () => {});

  if (process.platform !== 'win32') {
    // Other users can't reach anything in a 0700 folder, so the socket file's own mode (set by
    // bind() from the umask) never matters, not even for the moment before the chmod below.
    ensurePrivateDir(path.dirname(socketPath));
    // A stale socket file from a crashed run. The single-instance lock means nobody else owns it.
    try { if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath); } catch {}
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.off('error', reject); resolve(); });
  });
  if (process.platform !== 'win32') fs.chmodSync(socketPath, 0o600);

  return {
    path: socketPath,
    clients: () => sockets.size,
    close: () => new Promise(resolve => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
      if (process.platform !== 'win32') {
        try { fs.unlinkSync(socketPath); } catch {}
        // The fresh folder socketPathFor() made in the temp dir, if this is one.
        const dir = path.dirname(socketPath);
        if (path.dirname(dir) === os.tmpdir() && /^prompter-[\w]{6}$/.test(path.basename(dir))) { try { fs.rmdirSync(dir); } catch {} }
      }
    }),
  };
}

/**
 * The endpoint file: where the socket is and the app token, for `prompter --mcp` started by an
 * MCP client outside Prompter. Written 0600 next to the app's other private state (on Windows
 * the mode does nothing; the file inherits the user-only access of the profile's AppData).
 */
function writeEndpointFile(file, info) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}
function readEndpointFile(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j.socket === 'string' && typeof j.token === 'string' ? j : null;
  } catch { return null; }
}

module.exports = { listenMcpSocket, socketPathFor, writeEndpointFile, readEndpointFile, ENDPOINT_FILE: 'mcp-endpoint.json' };
