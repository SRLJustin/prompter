'use strict';
// Prompter's back end. Runs inside the Electron main process: it drives the agent CLI on the
// user's behalf, owns the terminals, the Git view's git/gh calls and the built-in MCP server.
//
// There is no HTTP server and nothing listens on TCP. The window reaches the API over IPC
// (electron/preload.js -> dispatcher below -> ./routes.js); MCP clients reach the built-in MCP
// server over a local socket (./mcp/socket.js) through the `prompter --mcp` stdio bridge.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createStore } = require('./store');
const { createProviders } = require('./providers');
const { createOffload } = require('./offload');
const { createRuns } = require('./runs');
const { createTerminals } = require('./terminals');
const { createRouter } = require('./routes');
const { createDispatcher } = require('./dispatch');
const { createMcp } = require('./mcp');
const { listenMcpSocket, socketPathFor, writeEndpointFile, ENDPOINT_FILE } = require('./mcp/socket');
const { createGitService } = require('./git/service');
const { createCodeService } = require('./code/service');
const { createLsp } = require('./code/lsp');
const { createCommitGuard } = require('./commitGuard');
const { createDictation } = require('./dictation');
const { createOnDevice } = require('./ondevice');
const { defaultShell, shellEnv, shellOnce } = require('./shell');

const pkg = require('../../package.json');

function newToken() { return crypto.randomBytes(32).toString('base64url'); }

/**
 * Start the back end.
 * @param {Object} o
 * @param {string} o.dataDir          Writable dir for state, scratch folders and trash.
 * @param {Object} [o.platformHooks]  { desktop?, openPath?(dir), openFile?(p), showItemInFolder?(p), trashItem?(p), browser?(op, args), app?(op, args) }
 * @param {{ command:string, args:string[] }} [o.mcpBridge]  How an MCP client starts the stdio bridge
 *                                    (`prompter --mcp`). Without it the MCP socket is not opened.
 * @param {string} [o.mcpSocketPath]  Override the socket path (tests).
 * @param {{ command:string, args:string[] }} [o.agentCommand]  How to start the built-in agent's turn
 *                                    process (`prompter --agent-turn`; src/server/agent/turn.js). Default: node.
 * @param {Object} [o.secrets]        { available(), encrypt(s), decrypt(b64) }: OS-keychain encryption for the
 *                                    API keys of API providers (src/server/providers/config.js).
 * @param {{ command:string, args:string[], stable?:string|null }} [o.mcpCommand]  The command an MCP
 *                                    client outside Prompter should run (shown in Settings; on
 *                                    Windows the version-free shim when there is one).
 * @returns {Promise<{ request, stream, dataDir, mcpSocket: string|null, prefs: () => object, close: () => Promise<void> }>}
 */
async function start(o = {}) {
  if (!o.dataDir) throw new Error('dataDir is required');
  const dataDir = o.dataDir;
  fs.mkdirSync(dataDir, { recursive: true });

  const store = createStore(dataDir);
  const activeBySession = new Map(); // sessionId -> runId | 'term:<id>'
  const providers = createProviders({ dataDir, store, secrets: o.secrets || null, agentCommand: o.agentCommand ? () => o.agentCommand : undefined });
  // First start: every CLI provider whose CLI is installed is on (providers/index.js).
  try { await providers.seedEnabled(); } catch {}
  // Commit checks (./commitGuard): Prompter's git hooks for the agents it runs.
  const commitGuard = createCommitGuard({ dataDir, prefs: () => store.state.prefs });
  try { commitGuard.install(); } catch (e) { console.error('[prompter] commit checks could not be set up:', (e && e.message) || e); }
  // The on-device model (./ondevice): off until the user turns it on. Names sessions for every provider.
  const onDevice = o.onDevice || createOnDevice({ dataDir, prefs: () => store.state.prefs, save: () => store.save() });
  const dictation = createDictation({ dataDir, store });
  const runs = createRuns({ store, activeBySession, dataDir, providerFor: id => providers.get(id), gitEnv: env => commitGuard.env(env, 'agent'), namer: () => (onDevice.ready('names') ? onDevice.title : null) });
  const terms = createTerminals({ activeBySession });
  const platformHooks = o.platformHooks || {};
  // A plain shell in the terminal pane (also used by the built-in MCP server's terminal tools).
  // `command`: run that one command line in the user's shell instead (interactive, so its rc file
  // and aliases apply); the terminal ends when the command does.
  function startShell(cwd, { cols, rows, command = null, scope = null } = {}) {
    const sh = defaultShell();
    const scrub = env => providers.list.reduce((e, pr) => (pr.scrubShellEnv ? pr.scrubShellEnv(e) : e), env);
    const args = command == null ? sh.args : shellOnce(sh, command);
    const termId = terms.start({ command: { file: sh.file, args }, env: commitGuard.env(shellEnv(scrub), 'shell'), cwd, cols, rows, kind: command == null ? 'shell' : 'command', label: sh.name, scope, title: command });
    return { termId, cwd, shell: sh.name };
  }
  // Git view (src/server/git): scans the parent folders of the folders sessions use.
  const git = createGitService({ dataDir, gitEnv: () => commitGuard.vars('gitview'), sessionFolders: () => providers.enabled().flatMap(pr => { try { return pr.listSessions(400).map(s => s.cwd).filter(Boolean); } catch { return []; } }) });

  // Code view (src/server/code): the files of a project folder and its language servers.
  const code = createCodeService({ dataDir, hooks: () => platformHooks });
  const lsp = createLsp({ dataDir, prefs: () => store.state.prefs });

  // The app token: for MCP clients the user registers outside Prompter (docs/MCP.md).
  const appToken = newToken();
  const appTokenBuf = Buffer.from(appToken);
  const matchesAppToken = t => { const b = Buffer.from(String(t)); return b.length === appTokenBuf.length && crypto.timingSafeEqual(b, appTokenBuf); };
  let route = null;
  const mcp = createMcp({
    grantsFile: dataDir ? path.join(dataDir, 'run', 'mcp-grants.json') : null,
    agents: () => (route ? route.agents : null), permissions: () => runs, wakes: () => (route ? route.wakes : null),
    matchesAppToken, hooks: () => platformHooks, terms, git, prefs: () => store.state.prefs,
    startShell: (cwd, o = {}) => startShell(cwd, { cols: 120, rows: 30, ...o }), app: { name: 'Prompter', version: pkg.version },
  });
  const mcpStatus = { state: o.mcpBridge ? 'starting' : 'off', error: null, socket: null, bridge: o.mcpBridge || null, command: o.mcpCommand || null };
  // What Settings shows about the built-in MCP server: listening, failed (with why) or off.
  const offload = createOffload({ dataDir, store });
  route = createRouter({
    offload, providers, store, runs, terms, activeBySession, dataDir, platformHooks, mcp, startShell, git, code, lsp, commitGuard, onDevice, mcpStatus: () => mcpStatus,
    app: { name: 'Prompter', version: pkg.version },
  });
  const { request, stream } = createDispatcher(route);

  let socket = null;
  const endpointFile = path.join(dataDir, ENDPOINT_FILE);
  if (o.mcpBridge) {
    // A socket that can't be opened (an unwritable or shared folder, a pipe name in use) costs the
    // built-in tools, not the app: log it, run without MCP and say so in Settings.
    try {
      socket = await listenMcpSocket({
        socketPath: o.mcpSocketPath || socketPathFor(dataDir),
        authorize: tok => mcp.authorize(tok), protocol: mcp.protocol,
        enabled: () => store.state.prefs.mcpServer !== false,
      });
      mcp.setEndpoint({ socket: socket.path, bridge: o.mcpBridge });
      writeEndpointFile(endpointFile, { socket: socket.path, token: appToken, pid: process.pid, version: pkg.version });
      Object.assign(mcpStatus, { state: 'listening', socket: socket.path });
    } catch (e) {
      console.error('[prompter] the built-in MCP server could not start; running without it:', (e && e.message) || e);
      if (socket) { try { await socket.close(); } catch {} socket = null; }
      Object.assign(mcpStatus, { state: 'failed', error: String((e && e.message) || e) });
    }
  }

  const provider = providers.default();
  if (provider.catalog) Promise.resolve().then(() => provider.catalog()).catch(() => {});

  return {
    request, stream, dataDir, appToken, dictation,
    mcpSocket: socket ? socket.path : null,
    mcpStatus: () => ({ ...mcpStatus }),
    prefs: () => store.state.prefs, // read-only view for the desktop shell (window background colour)
    // Work in progress, for the desktop shell's keep-awake (prefs.keepAwake): a chat turn running
    // (terminal tabs do not count: an idle shell would keep the machine up forever) or a wake-up
    // waiting (a build or CI run it watches would stall while the machine sleeps).
    busy: () => [...activeBySession.values()].some(v => !String(v).startsWith('term:')) || !!(route && route.wakes && route.wakes.size() > 0),
    // Sessions whose prompt cache is still warm and that auto-compact will compact before it runs
    // out (prefs.keepAwakeWarm keeps the machine up for that too).
    warm: () => !!(route && route.warmSessions && route.warmSessions() > 0),
    async close() {
      runs.detachAll(); terms.killAll(); offload.close(); mcp.close(); lsp.closeAll(); code.closeAll(); onDevice.close(); dictation.close(); // chat turns keep running; recovered next start
      if (route.wakes) route.wakes.close();           // wake-ups stay on disk and are set again next start
      if (socket) {
        try { const cur = JSON.parse(fs.readFileSync(endpointFile, 'utf8')); if (cur.pid === process.pid) fs.unlinkSync(endpointFile); } catch {}
        // detachAll() denied the permission prompts still waiting: let those answers go out first.
        await new Promise(resolve => setImmediate(resolve));
        await socket.close();
      }
    },
  };
}

module.exports = { start };
