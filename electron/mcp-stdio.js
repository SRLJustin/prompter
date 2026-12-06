'use strict';
// `prompter --mcp`: Prompter's built-in MCP server as a stdio MCP server, for any MCP client.
//
// This process is only a bridge. It finds the running app's MCP socket (src/server/mcp/socket.js),
// authenticates, then copies newline-delimited JSON-RPC between stdin/stdout and the socket. The
// agent CLIs Prompter starts get it with PROMPTER_MCP_SOCKET / PROMPTER_MCP_TOKEN in their MCP
// config (a per-run grant). Started any other way (an MCP client the user configured, a CI smoke
// test) it reads <data dir>/mcp-endpoint.json, which the running app writes with mode 0600, and
// uses the app token from there. If Prompter is not running, requests get a JSON-RPC error and
// the next request tries again.
//
// The bridge never opens a window and never touches the app's profile: Electron's own data goes
// to a temporary folder that is removed on exit.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { connectMcp } = require('../src/server/mcp/client');
const { readEndpointFile, ENDPOINT_FILE } = require('../src/server/mcp/socket');

const NOT_RUNNING = -32000;

/**
 * @param {Object} o
 * @param {() => ({ socket:string, token:string }|null)} o.resolveEndpoint
 * @param {NodeJS.ReadableStream} o.input
 * @param {NodeJS.WritableStream} o.output
 * @param {(msg:string) => void} [o.log]   stderr diagnostics
 * @returns {Promise<void>} resolves when input ends
 */
const DRAIN_TIMEOUT_MS = 30000;
const RECONNECT_MS = 30000;

function runBridge({ resolveEndpoint, input, output, log = () => {}, drainTimeoutMs = DRAIN_TIMEOUT_MS, reconnectMs = RECONNECT_MS }) {
  let conn = null, connecting = null, wasConnected = false;
  const inflight = new Set(); // ids sent to the app and not answered yet
  // Resolvers waiting for inflight to empty (stdin ended with requests still being answered).
  let idleWaiters = [];
  const settle = () => { if (inflight.size) return; const w = idleWaiters; idleWaiters = []; for (const r of w) r(); };
  const out = obj => output.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n');
  const fail = (id, message) => out({ jsonrpc: '2.0', id, error: { code: NOT_RUNNING, message } });

  function connect() {
    if (conn) return Promise.resolve(conn);
    if (connecting) return connecting;
    const ep = resolveEndpoint();
    if (!ep) return Promise.reject(new Error('Prompter is not running (no MCP endpoint found). Start Prompter, or turn on its built-in tools in Settings.'));
    // A connection that was there and is gone means Prompter quit or is restarting. Its turns
    // carry on meanwhile, so wait for it to come back for a while before failing the request.
    const until = Date.now() + (wasConnected ? reconnectMs : 0);
    const attempt = () => connectMcp(ep).catch(e => {
      if (Date.now() >= until || !/ENOENT|ECONNREFUSED/.test(e.code || e.message)) throw e;
      return new Promise(r => setTimeout(r, 500)).then(attempt);
    });
    connecting = attempt().then(c => {
      conn = c; connecting = null; wasConnected = true;
      c.onLine(line => {
        try { const m = JSON.parse(line); for (const r of Array.isArray(m) ? m : [m]) if (r && r.id != null) inflight.delete(r.id); } catch {}
        out(line);
        settle();
      });
      c.onClose(() => {
        conn = null;
        for (const id of inflight) fail(id, 'Prompter closed the connection (it may have quit or restarted); try again.');
        inflight.clear();
        settle();
      });
      return c;
    }, e => {
      connecting = null;
      throw new Error(/ENOENT|ECONNREFUSED/.test(e.code || e.message) ? 'Prompter is not running. Start Prompter and try again.' : `Could not reach Prompter: ${e.message}`);
    });
    return connecting;
  }

  let chain = Promise.resolve();
  function onLine(line) {
    if (!line.trim()) return;
    let msg = null;
    try { msg = JSON.parse(line); } catch {}
    const ids = (Array.isArray(msg) ? msg : [msg]).filter(m => m && typeof m === 'object' && m.method && m.id != null).map(m => m.id);
    chain = chain.then(() => connect()).then(c => { for (const id of ids) inflight.add(id); c.write(line); }).catch(e => {
      log(String(e.message));
      for (const id of ids) { inflight.delete(id); fail(id, e.message); }
      settle();
    });
  }

  return new Promise(resolve => {
    let buf = '';
    input.setEncoding('utf8');
    input.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); onLine(l); }
    });
    // stdin ended (the client is done sending), but replies may still be on their way: wait until
    // every request sent has been answered (or failed), at most drainTimeoutMs, then exit.
    input.on('end', () => {
      if (buf) onLine(buf);
      chain.then(() => new Promise(done => {
        const timer = setTimeout(() => { if (inflight.size) log(`exiting with ${inflight.size} request(s) unanswered after ${Math.round(drainTimeoutMs / 1000)}s`); done(); }, drainTimeoutMs);
        idleWaiters.push(() => { clearTimeout(timer); done(); });
        settle();
      })).then(() => { if (conn) conn.close(); resolve(); });
    });
  });
}

/** Where the endpoint is: the grant in the environment, else the running app's endpoint file. */
function endpointResolver(dataDir) {
  const sock = process.env.PROMPTER_MCP_SOCKET, tok = process.env.PROMPTER_MCP_TOKEN;
  if (sock && tok) return () => ({ socket: sock, token: tok });
  return () => readEndpointFile(path.join(dataDir, ENDPOINT_FILE));
}

/** Entry point from electron/main.js when started with --mcp. */
function runFromElectron(app) {
  // The app's own data dir, before it is pointed elsewhere below.
  const dataDir = process.env.PROMPTER_DATA_DIR ? path.resolve(process.env.PROMPTER_DATA_DIR) : app.getPath('userData');
  // Keep Chromium's profile files out of the real data dir (and away from the running app).
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-'));
  app.setPath('userData', scratch);
  app.setPath('sessionData', scratch);
  // No Dock icon: as early as possible, and again just before macOS registers the process with
  // the Dock (will-finish-launching), where a policy set earlier may not have taken yet.
  if (process.platform === 'darwin') {
    const hide = () => { try { app.setActivationPolicy('accessory'); } catch {} try { if (app.dock) app.dock.hide(); } catch {} };
    hide(); app.once('will-finish-launching', hide);
  }
  // No display and no GPU needed: keep Chromium from probing either.
  app.disableHardwareAcceleration();
  if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless');
  // No windows, so nothing should make the app quit on its own; stdin ending does.
  app.on('window-all-closed', () => {});
  const cleanup = () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {} };
  process.stdout.on('error', () => { cleanup(); app.exit(0); });
  // Electron's main process on Windows is a GUI-subsystem program: process.stdin there does not
  // reliably deliver data from a pipe. Read and write the inherited handles directly instead.
  const { Writable } = require('stream');
  const win = process.platform === 'win32';
  const input = win ? fs.createReadStream(null, { fd: 0, autoClose: false }) : process.stdin;
  const output = win
    ? new Writable({ write(chunk, _enc, cb) { fs.write(1, chunk, err => cb(err)); } })
    : process.stdout;
  runBridge({ resolveEndpoint: endpointResolver(dataDir), input, output, log: m => process.stderr.write(`[prompter --mcp] ${m}\n`) })
    // Flush the last replies (stdout to a pipe is asynchronous) before exiting.
    .then(() => { cleanup(); output.write('', () => app.exit(0)); });
}

module.exports = { runBridge, runFromElectron, endpointResolver };
