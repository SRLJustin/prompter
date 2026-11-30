'use strict';
// Prompter's local server: serves the UI and drives the agent CLI on the user's behalf.
// Used by the desktop app (Electron main process) and by headless web mode (bin/web.js).

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('./store');
const { createProviders } = require('./providers');
const { createRuns } = require('./runs');
const { createTerminals } = require('./terminals');
const { createRouter, json, UNAUTHORIZED_PAGE, SECURITY_HEADERS } = require('./routes');
const { createGate, newToken } = require('./security');

const pkg = require('../../package.json');
const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

function defaultDataDir() { return path.join(os.homedir(), '.prompter'); }

/**
 * Start the server.
 * @param {Object} [o]
 * @param {string} [o.host]           Loopback only ('127.0.0.1' default).
 * @param {number} [o.port]           0 picks a free port.
 * @param {string} [o.dataDir]        Writable dir for state, scratch folders and trash.
 * @param {string} [o.token]          Per-launch secret; generated when omitted.
 * @param {Object} [o.platformHooks]  { desktop?: boolean, openPath?(dir) } from the desktop shell.
 * @returns {Promise<{ url: string, loginUrl: string, port: number, token: string, prefs: () => object, close: () => Promise<void> }>}
 */
async function start(o = {}) {
  const host = o.host || '127.0.0.1';
  // Never listen beyond this machine: the server can run the CLI with the user's login.
  if (!LOOPBACK.has(host)) throw new Error(`Prompter only binds to loopback (got ${host})`);
  const dataDir = o.dataDir || defaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const token = o.token || newToken();

  const store = createStore(dataDir);
  const activeBySession = new Map(); // sessionId -> runId | 'term:<id>'
  const providers = createProviders({ dataDir, store });
  const runs = createRuns({ store, activeBySession });
  const terms = createTerminals({ activeBySession });
  const route = createRouter({
    providers, store, runs, terms, activeBySession, dataDir, platformHooks: o.platformHooks || {},
    webRoot: path.join(__dirname, '..', 'web'), app: { name: 'Prompter', version: pkg.version },
  });

  let gate = null; // created once the real port is known
  const server = http.createServer(async (req, res) => {
    try {
      const denied = gate.check(req);
      if (denied) return json(res, denied[0], { error: denied[1] });
      const url = new URL(req.url, 'http://localhost');
      // One-time login link: trade the token in the URL for a cookie, then drop it from the URL.
      if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
        if (!gate.matches(url.searchParams.get('token'))) { res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS }); return res.end(UNAUTHORIZED_PAGE); }
        res.writeHead(302, { 'Set-Cookie': gate.setCookieHeader(), Location: '/', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
        return res.end();
      }
      if (!gate.authorized(req)) {
        if (url.pathname.startsWith('/api/')) return json(res, 401, { error: 'unauthorized' });
        if (url.pathname === '/' || url.pathname === '/index.html') { res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS }); return res.end(UNAUTHORIZED_PAGE); }
        // Static assets (icon, CSS, JS) hold no secrets; serve them so the 401 page and manifest work.
      }
      await route(req, res, url);
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: String((e && e.message) || e) });
      else try { res.end(); } catch {}
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port == null ? 4747 : o.port, host, () => { server.off('error', reject); resolve(); });
  });
  const port = server.address().port;
  gate = createGate({ token, port });
  const base = `http://${host}:${port}`;

  const provider = providers.default();
  if (provider.catalog) provider.catalog().catch(() => {});

  return {
    url: base + '/',
    loginUrl: `${base}/?token=${encodeURIComponent(token)}`,
    port, token, dataDir,
    prefs: () => store.state.prefs, // read-only view for the desktop shell (window background colour)
    close: () => new Promise(resolve => {
      runs.stopAll(); terms.killAll();
      server.close(() => resolve());
      if (server.closeAllConnections) server.closeAllConnections(); // SSE streams would keep it open
    }),
  };
}

module.exports = { start, defaultDataDir };
