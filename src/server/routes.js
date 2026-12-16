'use strict';
// The API the UI talks to: JSON requests and event streams. There is no HTTP server: the
// dispatcher (./dispatch.js) hands each IPC call from the window to route() with small
// request/response objects shaped like Node's. Event streams use the Server-Sent Events framing
// (`data: ...` blocks), which the dispatcher turns back into messages.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeScratch } = require('./scratch');
const { ptyBackend } = require('./pty');
const { defaultShell, shellCwd } = require('./shell');
const files = require('./files');
const { createGitService } = require('./git/service');
const { describeBridgeCommand, SERVER_NAME } = require('./mcp');
const { createGitRoutes } = require('./git/routes');
const { createCodeRoutes } = require('./code/routes');
const { createCodeService } = require('./code/service');
const { createLsp } = require('./code/lsp');
const { normalize: normalizeGuard } = require('./commitGuard');
const { attachDirsFor } = require('./attachments');
const { createQueue } = require('./queue');
const fileSearch = require('./fileSearch');
const { screenText } = require('./mcp/tools');
const { THEMES, MODES } = require('../web/theme');
const { checkBaseUrl } = require('./providers/config');
const { createInstaller } = require('./install');
const instructionSets = require('./instructions');
const { createWakes } = require('./wakes');
const { createRunWatch } = require('./runWatch');
const { createAutoCompact } = require('./autocompact');
const { createStats, sweep: sweepStats, usageFn } = require('./stats');
const statsImport = require('./statsImport');
const { setRateLimit, getRateLimit } = require('./limitsStore');
const { createShellAgents } = require('./shellAgents');
const { createTitles } = require('./titles');
const { createViews } = require('./sessionView');
const { markModel, withMarks } = require('./modelMarks');
const { checkRunOptions } = require('./providers/runOptions');

// Working folders from the UI must be absolute paths to existing directories (a relative path
// would resolve against wherever Prompter happened to start).
function isDir(p) { try { return typeof p === 'string' && path.isAbsolute(p) && fs.statSync(p).isDirectory(); } catch { return false; } }
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
/** An answer that is JSON text already. */
function jsonText(res, code, text) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(text); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 5e6) { reject(new Error('request body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// The text of a transcript message (a string, or the text blocks of a list).
function messageText(m) {
  const c = m && m.message && m.message.content;
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n') : '';
}
/** The last reply of a chat with the message it answered: { user, assistant }, or null when the chat does not end in a reply. */
function lastExchange(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let assistant = '', i = list.length - 1;
  for (; i >= 0; i--) {
    const m = list[i], t = messageText(m).trim();
    if (m.type === 'assistant') { if (t && !assistant) assistant = t; continue; }
    if (m.type === 'user' && t) { return assistant ? { user: t, assistant } : null; }
  }
  return null;
}

function createRouter(ctx) {
  const { providers, store, runs, terms, activeBySession, dataDir, platformHooks, app, mcp } = ctx;
  const onDevice = ctx.onDevice || null;
  const mcpStatus = ctx.mcpStatus || (() => ({ state: 'off', error: null, socket: null, bridge: null, command: null }));
  const scratchRoot = path.join(dataDir, 'scratch');
  // With the commit checks on, an agent CLI that signs commits by itself is told not to (see providers/claude/args.js).
  // The size the user lets a conversation reach before it is compacted (prefs.compactAtTokens).
  const compactAt = () => { const n = Number(store.state.prefs.compactAtTokens) || 0; return n > 0 ? { compactAtTokens: n } : {}; };
  const noAiCredit = () => { try { return ctx.commitGuard && ctx.commitGuard.settings().level !== 'off' ? { noAiCredit: true } : {}; } catch { return {}; } };
  // A whole session read in a worker thread; null when there is none or it could not (then the route does it itself).
  const offThread = async (pr, method, h, opts) => { try { return ctx.offload ? await ctx.offload.read(pr.id, method, h, opts) : null; } catch { return null; } };
  // A chat opened from its end (./sessionView.js). The worker keeps the views it made; these are
  // the ones made here, when it could not.
  const views = createViews('m');
  const P = () => providers.default();
  const installer = ctx.installer || createInstaller();
  // Providers the user turned on (Settings > Providers). Sessions find their provider by id; other
  // requests name one with ?provider= (or `provider` in the body) and fall back to the default.
  const enabledList = () => (typeof providers.enabled === 'function' ? providers.enabled() : providers.list);
  const getProv = id => enabledList().find(pr => pr.id === id) || null;
  const sessionProv = id => (typeof providers.forSession === 'function' ? providers.forSession(id) : enabledList().find(pr => pr.isValidSessionId(id) && pr.findSession(id)) || null);
  const validSessionId = id => enabledList().some(pr => pr.isValidSessionId(id));
  const turnProvider = body => (body.sessionId ? (validSessionId(body.sessionId) ? sessionProv(body.sessionId) : null) : body.provider ? getProv(String(body.provider)) : P());
  const gitSvc = ctx.git || createGitService({ dataDir });
  const gitRoute = createGitRoutes({ git: gitSvc, json, readBody });
  // Before a turn: the chat's repositories catch up with their upstream (Settings > "Sync
  // repositories before each message"). What moved or could not move is told to the agent in a
  // <prompter-sync> block ahead of the message, which the window shows as one line.
  // The window starts a folder's sync while the message is being typed (warmSync, POST
  // /api/sync/warm), so the send finds it done: syncNote takes what that sync found, then asks once
  // more (throttled per repository, so that call only picks up what finished late).
  const syncOn = cwd => store.state.prefs.syncUpstream !== false && typeof cwd === 'string' && !!cwd && typeof gitSvc.syncUpstream === 'function';
  const warm = new Map(); // cwd -> { at, p: Promise<list> }
  function warmSync(cwd) {
    if (!syncOn(cwd)) return false;
    const w = warm.get(cwd);
    if (w && Date.now() - w.at < 60000) return true;
    if (warm.size > 50) warm.clear();
    warm.set(cwd, { at: Date.now(), p: gitSvc.syncUpstream(cwd).catch(() => []) });
    return true;
  }
  async function syncNote(cwd) {
    if (!syncOn(cwd)) return '';
    const w = warm.get(cwd); warm.delete(cwd);
    let list; try { const early = w && Date.now() - w.at < 300000 ? await w.p : []; const now = await gitSvc.syncUpstream(cwd); list = [...early.filter(e => !now.some(n => n.repo === e.repo)), ...now]; } catch { return ''; }
    // What needs the agent comes first, under an instruction to deal with it before the request:
    // told as one line among the pulled ones it was read as news and the work went on, on a stale tree.
    const rank = r => (r.result === 'blocked' || r.result === 'conflict' ? 0 : r.result === 'failed' ? 1 : 2);
    list.sort((a, b) => rank(a) - rank(b));
    const said = list.map(r => {
      const at = r.branch ? `${r.name} (${r.branch})` : r.name;
      if (r.result === 'pulled') return `${at}: pulled ${r.behind} new commit(s) from upstream.`;
      if (r.result === 'merged') return `${at}: merged ${r.behind} upstream commit(s) into ${r.ahead} local one(s); the merge goes out with the next push.`;
      if (r.result === 'blocked') {
        const f = r.files || [], shown = f.slice(0, 8).join(', ') + (f.length > 8 ? ` and ${f.length - 8} more` : '');
        return `${at}: ${r.behind} commit(s) behind upstream and NOT updated (${f.length ? `uncommitted edits in the way: ${shown}` : 'an incoming change touches a file with uncommitted edits'}). In ${r.repo}.`;
      }
      if (r.result === 'conflict') return `${at}: diverged from upstream with CONFLICTS (${r.ahead} local, ${r.behind} upstream). In ${r.repo}.`;
      return `${at}: could not be synced with upstream (${r.error || 'unknown error'}).`;
    });
    const stale = list.filter(r => rank(r) === 0);
    if (stale.length) {
      const todo = [stale.some(r => r.result === 'blocked') && 'where uncommitted edits are in the way, park them on a wip/ branch, update, then re-apply them', stale.some(r => r.result === 'conflict') && 'where it diverged, merge upstream and resolve the conflicts'].filter(Boolean).join('; ');
      said.unshift(`Before the request below, bring ${stale.map(r => r.name).join(', ')} up to date with upstream: ${todo}. Never discard the edits. Only then do the request; do not work on a stale tree.`);
    }
    return said.length ? `<prompter-sync>\n${said.join('\n')}\n</prompter-sync>\n\n` : '';
  }
  // Code view (src/server/code): the project's files and its language servers.
  const codeRoute = createCodeRoutes({
    code: ctx.code || createCodeService({ dataDir, hooks: () => platformHooks }),
    lsp: ctx.lsp || createLsp({ dataDir, prefs: () => store.state.prefs }), json, readBody,
  });

  function openFolder(dir) {
    if (platformHooks && typeof platformHooks.openPath === 'function') return platformHooks.openPath(dir);
    const { spawn } = require('child_process');
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    const p = spawn(opener, [dir], { detached: true, stdio: 'ignore', windowsHide: true });
    p.on('error', () => {});
    p.unref();
  }

  // Open / reveal / edit one local path. "default" never launches executables or scripts: those
  // are revealed in the file manager instead (the response says so).
  async function openTarget(abs, mode, line, col) {
    let st; try { st = fs.statSync(abs); } catch { const e = new Error('not found'); e.status = 404; throw e; }
    const hooks = platformHooks || {};
    const reveal = () => (hooks.showItemInFolder ? hooks.showItemInFolder(abs) : files.native.reveal(abs));
    if (mode === 'reveal') { await reveal(); return { ok: true, mode: 'reveal' }; }
    if (files.isExecutable(abs, st)) { await reveal(); return { ok: true, mode: 'reveal', reason: 'executable files are never opened, only shown in their folder' }; }
    if (st.isDirectory()) { await openFolder(abs); return { ok: true, mode: 'default' }; }
    await (hooks.openFile ? hooks.openFile(abs) : files.native.open(abs));
    return { ok: true, mode: 'default' };
  }
  function specialPath(name, pr = P()) {
    const pp = pr.paths ? pr.paths() : {};
    if (name === 'trash') { const t = path.join(dataDir, 'trash'); fs.mkdirSync(t, { recursive: true }); return t; }
    if (name === 'dataDir') return dataDir;
    if (name === 'settings') return pp.settingsFile || null;
    if (name === 'settingsBackup') return pp.settingsBackup || null;
    return null;
  }

  // Built-in MCP server (docs/MCP.md): a per-process grant for providers that can take it, unless
  // the user turned it off. Returns the extras for buildTurn / buildTerminal and a revoke().
  // One chat turn from a send body (the UI's Send, or the next queued message): validated, built
  // and started. Returns { runId, args }; throws with .status for the HTTP answer.
  // Each chat's permission mode as last picked in the window (a message sent or queued, a change
  // while a turn runs, a pick while it is idle). Turns Prompter starts by itself (queued messages,
  // wake-ups, auto-compact) use it, not the mode stored when they were queued: a chat switched to
  // Bypass kept asking in a turn a wake-up had started with the old mode.
  const sessionModes = () => (store.state.sessionModes = store.state.sessionModes || {});
  function noteMode(sid, mode) {
    if (!sid || !validSessionId(sid) || typeof mode !== 'string' || !/^[A-Za-z]{0,40}$/.test(mode)) return;
    const m = sessionModes(); if (m[sid] === mode) return;
    delete m[sid]; m[sid] = mode; // newest last
    const keys = Object.keys(m); if (keys.length > 500) delete m[keys[0]];
    store.save();
  }
  function currentMode(body) {
    const m = body && body.sessionId ? sessionModes()[body.sessionId] : undefined;
    if (m == null) return body;
    const out = { ...body }; if (m) out.permissionMode = m; else delete out.permissionMode;
    return out;
  }
  async function startTurn(provider, body, { noMcp = false, askOnly = false, noPin = false, noShell = false, auto = false } = {}) {
    const fail = (status, msg) => Object.assign(new Error(msg), { status });
    if (body.sessionId && !validSessionId(body.sessionId)) throw fail(400, 'bad session id');
    if (!provider) throw fail(body.sessionId ? 404 : 400, body.sessionId ? 'session not found' : 'that provider is not turned on (Settings > Providers)');
    if (!body.text || typeof body.text !== 'string') throw fail(400, 'text required');
    // Free-form options (env, extra flags): checked for this provider, dropped where it takes none.
    try { body = checkRunOptions(provider, body); } catch (e) { throw fail(400, e.message); }
    if (body.sessionId && !provider.isValidSessionId(body.sessionId)) throw fail(400, 'bad session id');
    // Before the busy checks below, so they hold after the wait. Not for slash commands (a turn's
    // whole input) or Prompter's own turns (compaction).
    const firstText0 = body.text;
    const sync = !auto && !/^\s*\//.test(body.text) ? await syncNote(body.cwd) : '';
    if (sync) body = { ...body, text: sync + body.text };
    if (body.sessionId && activeBySession.has(body.sessionId)) throw fail(409, String(activeBySession.get(body.sessionId)).startsWith('term:') ? 'this session is open in the Terminal view: send it there, or close that terminal first' : 'a reply is still running in this session: wait for it to end, or queue the message');
    if (body.sessionId && shellAgents.running(body.sessionId)) throw fail(409, 'an agent started from a shell command is at work in this chat; wait for it to finish');
    if (body.cwd === '__nofolder' && !body.sessionId) body.cwd = makeScratch(scratchRoot);
    if (body.cwd && !isDir(body.cwd)) throw fail(400, `folder not found: ${body.cwd}`);
    // askOnly (a delegated agent): of the built-in tools only the permission prompt, so what its
    // mode would refuse is asked in its chat instead of failing; none where the provider's CLI
    // cannot hand its prompts to a tool.
    const canAsk = !!(provider.capabilities && provider.capabilities.permissionPrompts);
    const g = noMcp || (askOnly && !canAsk) ? { extras: {}, revoke() {} } : mcpGrant(provider, body.cwd, body.sessionId, askOnly ? ['approve'] : null);
    const addDirs = attachDirsFor(dataDir, body.text); // pasted attachments the message refers to
    // A provider whose CLI can hand its permission prompts to a tool gets the built-in server's
    // approve tool: the turn asks in the chat instead of denying what would have prompted.
    const asks = !!(g.bind && provider.capabilities && provider.capabilities.permissionPrompts);
    const extras = { ...g.extras, ...(asks ? { permissionPromptTool: g.approveTool } : {}), ...(addDirs.length ? { addDirs } : {}), ...(noShell ? { noShell: true } : {}), ...noAiCredit(), ...compactAt() };
    let spec; try { spec = await provider.buildTurn(body, extras); } catch (e) { g.revoke(); throw fail(400, e.message); }
    // firstText: a new session is named from its first message at once (runs.js earlyTitle); not a command.
    const firstText = !body.sessionId && typeof firstText0 === 'string' && !/^\s*\//.test(firstText0) ? firstText0 : null;
    const runId = runs.start(provider, { sessionId: body.sessionId, cwd: body.cwd, noPin, firstText }, withRevoke(spec, g.revoke));
    if (body.sessionId) held.delete(body.sessionId);
    if (asks) g.bind(runId); // the approve tool only works for this turn's own grant
    if (g.attach) g.attach(runId);
    rememberOpts(runId, body);
    autoCompact.turnStarted(runId, provider, body, auto);
    if (body.sessionId && (auto || /^\/compact\b/.test(String(body.text || '').trim()))) quietStart.set(runId, sessTimes(provider, body.sessionId));
    turnStart.set(runId, { at: Date.now(), providerId: provider.id });
    if (onDevice && onDevice.warm) onDevice.warm(); // loaded by the time the name or the suggested message is asked for
    return { runId, args: spec.displayArgs, provider: provider.id, ...(sync ? { sync } : {}) };
  }
  // Lifetime usage (./stats.js): a chat is counted when one of its turns ends, and a sweep picks
  // up the chats from before tracking began or continued outside Prompter.
  const stats = createStats({ dataDir });
  const turnStart = new Map(); // runId -> { at, providerId }
  function countTurn(ev) {
    const t = turnStart.get(ev.runId);
    turnStart.delete(ev.runId);
    const p = t ? getProv(t.providerId) : sessionProv(ev.sessionId); // no start seen: a turn recovered after a restart
    if (!p) return;
    if (t) stats.turn(p.id, Date.now() - t.at);
    if (!usageFn(p)) return;
    (async () => {
      try { const h = p.findSession(ev.sessionId), c = h && await usageOf(p, h); if (c && c.byModel) stats.record(p.id, ev.sessionId, c.byModel, { byDay: c.byDay }); } catch {}
    })();
  }
  // A chat's figures for the statistics: its whole record is read, so off the main thread where
  // that can be done (./offload.js), and by the provider itself otherwise.
  async function usageOf(p, h) {
    if (typeof p.sessionCost === 'function') { const text = await offThread(p, 'sessionCost', h); if (text != null) return JSON.parse(text); }
    const usage = usageFn(p);
    return usage ? usage(h) : null;
  }
  // Other user folders on this computer (./statsImport.js), read with the providers' own readers
  // whether or not the provider is in use here. One sweep at a time; `other` is what the page shows.
  const other = { homes: [], busy: false, done: 0, total: 0 };
  const counting = { busy: false, done: 0, total: 0, what: '' }; // either sweep, for the page's progress bar
  // What each CLI keeps where is its provider's knowledge (`statsSource`: the folder in a home,
  // its chats there, a count of its own); the chats are read with the provider's own reader.
  const statsSources = () => {
    const out = {};
    for (const pr of providers.list) { const src = pr.statsSource, read = usageFn(pr); if (src && typeof src.chats === 'function' && read) out[pr.id] = { dir: src.dir, chats: src.chats, own: src.own, read: h => usageOf(pr, h) }; }
    return out;
  };
  const ownCountFiles = () => Object.values(statsSources()).filter(x => x.own).map(x => { try { return x.own(os.homedir()).file; } catch { return null; } }).filter(Boolean);
  async function sweepLocal() {
    if (counting.busy) return;
    Object.assign(counting, { busy: true, done: 0, total: 0, what: 'chats' });
    try { await sweepStats(stats, enabledList, { read: usageOf, progress: (d, t) => { counting.done = d; counting.total = t; } }); } catch {} finally { counting.busy = false; }
    // A CLI's own daily count in this user's home (it reaches back past the transcripts the CLI
    // has deleted since), for the providers that have one.
    for (const src of Object.values(statsSources())) { if (!src.own) continue; try { const o = src.own(os.homedir()); stats.extra(o.file, o.record); } catch {} }
  }
  // Each provider's own price list (USD per million tokens, by model), for estimates from such counts.
  const priceTables = () => { const out = {}; for (const pr of providers.list) if (typeof pr.priceTable === 'function') { try { out[pr.id] = pr.priceTable() || {}; } catch {} } return out; };
  async function sweepOther() {
    if (other.busy) return;
    const sources = statsSources();
    if (store.state.prefs.statsOtherHomes === false) { other.homes = []; statsImport.dropHomes(stats, Object.keys(sources), { keep: ownCountFiles() }); return; }
    other.busy = true; other.done = other.total = 0;
    Object.assign(counting, { busy: true, done: 0, total: 0, what: 'other folders' });
    try {
      other.homes = statsImport.otherHomes({ dirs: Object.values(sources).map(x => x.dir).filter(Boolean) });
      const local = (pid, id) => { try { const p = getProv(pid); return !!(p && p.findSession(id)); } catch { return false; } };
      await statsImport.sweepHomes({ stats, homes: other.homes, sources, local, progress: (d, t) => { other.done = counting.done = d; other.total = counting.total = t; } });
    } catch {} finally { other.busy = false; counting.busy = false; }
  }
  if (dataDir) {
    const run = () => sweepLocal().then(sweepOther);
    setTimeout(run, 20e3).unref();
    setInterval(run, 3600e3).unref();
  }
  // A compaction (automatic, or a /compact typed) writes to the transcript without saying anything
  // new: the session list reports what it wrote as `quiet` { from, to } (the session's time before
  // and after), so the window does not mark the chat as having a new message. Kept in the settings
  // file, so a restart does not turn every compacted chat unread. `apiAt` is the session's last request
  // before the compaction: the compaction's own request does not make the chat active, and while it
  // runs the item says `running: true`.
  const quietStart = new Map(); // runId -> the session's times ({ from, apiAt }) when its compaction started
  const sessTimes = (p, sid) => { try { const h = p.findSession(sid), m = h && p.sessionMeta(h); return { from: (m && m.mtime) || 0, apiAt: (m && m.lastApiAt) || 0 }; } catch { return { from: 0, apiAt: 0 }; } };
  function quietEnd(ev) {
    const { from, apiAt } = quietStart.get(ev.runId) || {};
    quietStart.delete(ev.runId);
    if (!from || !ev.sessionId) return;
    const p = sessionProv(ev.sessionId), to = p ? sessTimes(p, ev.sessionId).from : 0;
    if (!to) return;
    const q = store.state.quiet = store.state.quiet && typeof store.state.quiet === 'object' ? store.state.quiet : {};
    const prev = q[ev.sessionId];
    // One right after another (nothing else written in between) hides both.
    const joins = prev && from <= prev[1] + 3000;
    q[ev.sessionId] = [joins ? prev[0] : from, to, joins && prev.length > 2 ? prev[2] : apiAt];
    const keys = Object.keys(q);
    if (keys.length > 300) for (const k of keys.sort((a, b) => q[a][1] - q[b][1]).slice(0, keys.length - 300)) delete q[k];
    store.save();
  }
  // Idle sessions are compacted shortly before their prompt cache expires (./autocompact.js).
  // The window follows the turn the way it follows a wake-up's.
  const autoCompact = createAutoCompact({
    enabled: () => store.state.prefs.autoCompact !== false,
    provider: id => getProv(id),
    busy: sid => activeBySession.has(sid) || queue.list(sid).length > 0 || !!shellAgents.running(sid),
    start: (p, body) => startTurn(p, currentMode(body), { auto: true }),
    started: ev => { if (mcp && mcp.ui) mcp.ui.emit({ type: 'wake', sessionId: ev.sessionId, delivered: true, started: { runId: ev.runId, text: ev.text } }); },
    // Subchats (agents started with agent_run) are done once they answer: not compacted.
    skip: (sid, runId) => !!parentOfSession(sid, runId),
    file: dataDir ? path.join(dataDir, 'autocompact.json') : null,
  });
  autoCompact.start();
  // Messages sent into a running turn, by run: when the turn ends without having taken one up,
  // it goes back to the front of the queue with its options.
  const pushedByRun = new Map(); // runId -> [body]
  // A reply that has ended and only waits for its background work (agents, commands) takes the
  // next queued message: the session's agent is free to read it, and nothing is stopped. Not a
  // slash command, which is a turn's whole input (buildTurn).
  function sendWhileWaiting(sid) {
    const cur = runs.forSession(sid);
    if (!cur || typeof runs.waiting !== 'function' || !runs.waiting(cur)) return false;
    const first = queue.list(sid)[0];
    if (!first || /^\s*\//.test(first.text)) return false;
    const item = queue.take(sid, first.id);
    if (runs.push(cur, item.body.text)) { notePushed(cur, item.body); return true; }
    queue.front(sid, queue.add(sid, item.body).id);
    return false;
  }
  function notePushed(runId, body) { const l = pushedByRun.get(runId) || []; l.push(body); pushedByRun.set(runId, l); }
  /** A message sent into a running turn, taken back before the agent took it up: its queue view, or null when it was already taken up. */
  async function retractPushed(sid, text) {
    const cur = runs.forSession(sid);
    if (!cur || typeof runs.retract !== 'function' || !(await runs.retract(cur, text))) return null;
    const l = pushedByRun.get(cur) || [], i = l.findIndex(b => b.text === text);
    const body = i >= 0 ? l.splice(i, 1)[0] : { text };
    return { id: null, text: body.text, at: Date.now() };
  }
  function requeueUnsent(ev) {
    const bodies = pushedByRun.get(ev.runId) || [];
    pushedByRun.delete(ev.runId);
    const back = [];
    for (const text of ev.unsent || []) { const i = bodies.findIndex(b => b.text === text); if (i >= 0) back.push(bodies.splice(i, 1)[0]); }
    // Added at the end, then moved to the front, last first, so they keep their order.
    for (const item of back.map(b => queue.add(ev.sessionId, b)).reverse()) queue.front(ev.sessionId, item.id);
  }
  // When a turn of ours last ended in a session. A transcript written to after that, a short while
  // ago, is being written by a process that is not ours (an agent started from a shell whose
  // starter is gone, a CLI in a terminal): see the usage probe below.
  const ownEnd = new Map();
  const writtenElsewhere = (h, id) => {
    if (typeof h !== 'string') return false;
    try { const m = fs.statSync(h).mtimeMs; return Date.now() - m < 15 * 60e3 && m > (ownEnd.get(id) || 0) + 5000; } catch { return false; }
  };
  const queue = createQueue({ startTurn: body => startTurn(turnProvider(body), currentMode(body)), file: dataDir ? path.join(dataDir, 'queue.json') : null });
  if (typeof runs.onIdle === 'function') runs.onIdle(ev => { sendWhileWaiting(ev.sessionId); });
  // The turn let go of it only after retractPushed gave up waiting: back to the front of the queue.
  if (typeof runs.onLateRetract === 'function') runs.onLateRetract(ev => {
    const l = pushedByRun.get(ev.runId) || [], i = l.findIndex(b => b.text === ev.text);
    if (i >= 0) queue.front(ev.sessionId, queue.add(ev.sessionId, l.splice(i, 1)[0]).id);
  });
  // A reply that has ended waits a moment for the CLI's suggested next message, unless a message
  // is already queued for the session: that one goes out at once.
  if (typeof runs.onSuggestWait === 'function') runs.onSuggestWait(ev => !queue.list(ev.sessionId).length);
  // A message for a session: queued, and sent now when nothing runs there, into the reply when it
  // only waits for background work, else when the turn ends (at once when it only waits for its
  // suggested next message). { items, queued, started }.
  async function queueMessage(sid, body) {
    noteMode(sid, typeof body.permissionMode === 'string' ? body.permissionMode : '');
    const item = queue.add(sid, { ...body, sessionId: sid });
    // Nothing running any more (it ended while this was on its way): send it now.
    const started = activeBySession.has(sid) ? null : await queue.drain(sid);
    // Its reply has ended and only background work runs: into that turn at once.
    if (!started && !sendWhileWaiting(sid)) { const cur = runs.forSession(sid); if (cur && typeof runs.endSuggestWait === 'function') runs.endSuggestWait(cur); }
    const items = queue.list(sid);
    return { items, queued: items.some(q => q.id === item.id) ? item.id : null, started };
  }
  // A queued message (a wake-up's too) whose turn could not start when its moment came, because
  // the session was busy in a way that ends without a turn end (an agent started from a shell
  // command, a start that lost a race), had nothing left to send it: looked at again here. Not a
  // session whose reply the user stopped (`held`, until its next turn): that queue waits for them.
  const held = new Set();
  function retryQueued() {
    for (const sid of queue.waitingSessions()) {
      if (activeBySession.has(sid)) { if (!String(activeBySession.get(sid)).startsWith('term:')) sendWhileWaiting(sid); continue; }
      if (held.has(sid) || shellAgents.running(sid)) continue;
      queue.drain(sid).then(started => { if (started && mcp && mcp.ui) mcp.ui.emit({ type: 'wake', sessionId: sid, delivered: true, started: { runId: started.runId, text: started.text, ...(started.sync ? { sync: started.sync } : {}) } }); }).catch(() => {});
    }
  }
  if (dataDir) setInterval(() => { try { retryQueued(); } catch {} }, 15e3).unref();
  if (typeof runs.onEnd === 'function') {
    runs.onEnd(ev => { if (ev.sessionId) { ownEnd.set(ev.sessionId, Date.now()); if (ev.stopped) held.add(ev.sessionId); } try { requeueUnsent(ev); } catch {} autoCompact.turnEnded(ev); try { quietEnd(ev); } catch {} try { countTurn(ev); } catch {} if (mcp && mcp.revokeTurn) mcp.revokeTurn(ev.runId); return ev.stopped ? null : queue.drain(ev.sessionId); });
    // Turns left running (or finished) while Prompter was closed, then queues that can go on.
    if (typeof runs.recover === 'function') setImmediate(() => { let found = []; try { found = runs.recover() || []; } catch {} if (mcp && mcp.keepTurns) mcp.keepTurns(found); queue.resumeIdle(sid => !activeBySession.has(sid)); });
  }

  // ---- wake-ups (src/server/wakes.js): a session's agent asks to be sent a message later
  // The run options a turn was started with (model, permission mode, effort...), so a wake-up's
  // turn runs like the turn that set it. Without the message, the instructions (the session keeps
  // those) and the session id (a new session's is only known later).
  const turnOpts = new Map(); // runId -> options
  function rememberOpts(runId, body) {
    const { text, sessionId, instructions, appendSystemPrompt, ...opts } = body;
    turnOpts.set(runId, opts);
    for (const k of [...turnOpts.keys()].slice(0, Math.max(0, turnOpts.size - 200))) turnOpts.delete(k);
  }
  const wakes = createWakes({
    file: dataDir ? path.join(dataDir, 'wakes.json') : null,
    resolveSession: (sid, runId) => sid || (runId && runs.sessionOf ? runs.sessionOf(runId) : null),
    // A check-in only while the session has nothing going on: no reply running, nothing queued.
    canCheckIn: sid => !activeBySession.has(sid) && !queue.list(sid).length,
    changed: ev => { if (mcp && mcp.ui) mcp.ui.emit({ type: 'wake', ...ev }); },
    // Like a message the user queued: sent now when the session is idle, else after its reply.
    async deliver(w, text) {
      if (!w.sessionId || !validSessionId(w.sessionId)) return;
      queue.add(w.sessionId, { ...(w.body || {}), sessionId: w.sessionId, text });
      const started = activeBySession.has(w.sessionId) ? null : await queue.drain(w.sessionId);
      if (!started) sendWhileWaiting(w.sessionId);
      if (mcp && mcp.ui) mcp.ui.emit({ type: 'wake', sessionId: w.sessionId, id: w.id, delivered: true, started: started ? { runId: started.runId, text: started.text } : null });
    },
  });
  // The tools pass the turn that asks; its options travel with the wake-up.
  const wakeApi = {
    addTimer: o => wakes.addTimer({ ...o, body: turnOpts.get(o.runId) || null }),
    addCommand: o => wakes.addCommand({ ...o, body: turnOpts.get(o.runId) || null }),
    addTerminal: o => wakes.addTerminal({ ...o, body: turnOpts.get(o.runId) || null }),
    cancel: wakes.cancel, list: wakes.list, count: wakes.count, close: wakes.close,
  };
  setImmediate(() => { try { wakes.restore(); } catch {} });
  // A reply that started a workflow run and ended without waiting for it: Prompter waits for it
  // (src/server/runWatch.js), so the chat shows the wait and the agent hears how the run ended.
  const runWatch = createRunWatch({ wakes: wakeApi, log: m => console.log(m) });
  if (typeof runs.onReply === 'function') runs.onReply(ev => { runWatch.onReply(ev).catch(() => {}); });

  function mcpGrant(provider, cwd, sessionId, only = null) {
    if (!mcp || !provider.capabilities || !provider.capabilities.mcp || store.state.prefs.mcpServer === false) return { extras: {}, revoke() {} };
    // The socket failed to open (Settings says why): the session runs without the tools.
    let g;
    try { g = mcp.grant({ cwd: cwd || os.homedir(), sessionId: sessionId || null, provider: provider.id, ...(only ? { only } : {}) }); }
    catch { return { extras: {}, revoke() {} }; }
    return { extras: { mcpServers: g.servers }, revoke: g.revoke, bind: g.bind, attach: g.attach, approveTool: g.approveTool };
  }
  const withRevoke = (spec, revoke) => { const prev = spec.cleanup; spec.cleanup = () => { revoke(); if (prev) prev(); }; return spec; };

  function appInfo() {
    return {
      app: { name: app.name, version: app.version, desktop: !!(platformHooks && platformHooks.desktop) },
      platform: process.platform,
      paths: { home: os.homedir(), sep: path.sep, dataDir, scratchRoot, state: store.file, trash: path.join(dataDir, 'trash') },
      terminal: { backend: ptyBackend(), shell: ptyBackend() ? defaultShell().name : null },
      providers: enabledList().map(providerInfo),
      defaultProvider: P().id,
    };
  }
  // What the window needs to know about a provider to draw its controls. Everything the window
  // shows for one provider and not another comes from here: capabilities and the provider's own data.
  const okLink = l => !!l && typeof l.label === 'string' && typeof l.url === 'string' && /^https:\/\//.test(l.url);
  function providerInfo(p) {
    const cli = p.cliName || null;
    return {
      id: p.id, displayName: p.displayName, assistantName: p.assistantName, cliName: cli, kind: p.kind || 'cli',
      custom: !!p.custom, vendor: p.vendor || null, description: p.description || '', capabilities: p.capabilities || {}, paths: p.paths ? p.paths() : {},
      permissionModes: p.permissionModes || null, defaultPermissionMode: p.defaultPermissionMode || null, efforts: p.efforts || null,
      terminalCommands: p.terminalCommands || null,
      // Why this provider lacks a capability: { <capability>: 'reason' } (docs/PROVIDERS.md, "Provider parity").
      missing: p.missing && typeof p.missing === 'object' ? p.missing : {},
      // The shell command that resumes a session in the CLI ("codex resume {id}"), {id} to be filled in.
      resumeCommand: typeof p.resumeCommand === 'string' && p.resumeCommand.includes('{id}') ? p.resumeCommand : null,
      // Web pages of the provider: [{ id: 'docs' | 'usage' | 'site', label, url }].
      links: Array.isArray(p.links) ? p.links.filter(okLink).map(l => ({ id: String(l.id || ''), label: l.label, url: l.url })) : [],
      // Its sign-in commands as typed in a shell ("codex login"), for labels: { login, logout, status }.
      authCommands: cli && p.authCommands && typeof p.authCommands === 'object' ? Object.fromEntries(Object.entries(p.authCommands).filter(([, a]) => Array.isArray(a)).map(([k, a]) => [k, [cli, ...a].join(' ')])) : null,
      // Options of the Advanced window this provider's turns take (providers/runOptions.js), and
      // whether it lists its CLI's flags itself (GET /api/flags) or takes them as typed.
      runOptions: Array.isArray(p.runOptions) ? p.runOptions : [], flagList: typeof p.flags === 'function',
      // Where the CLI keeps an "Always allow" rule of a permission prompt, for the card's text.
      permissionRuleFile: p.permissionRuleFile || null,
      // Its agent keeps "Always allow" rules per folder itself: the window lists them (GET /api/rules).
      folderRules: typeof p.permissionRules === 'function' && typeof p.removePermissionRule === 'function',
      // The fields of its settings file the settings editor offers as controls (capability settingsFile).
      settingsEditor: p.settingsEditor || null,
      // Captured system prompts and sessions by where they came from: { <entrypoint>: { name, origin, note?, pick?, own? } }.
      promptSources: p.promptSources || null, ownPromptNote: p.ownPromptNote || null,
      // What the provider does with instructions when they are not simply its system prompt, for a note under the picker.
      instructionsNote: p.instructionsNote || null,
      // How its model IDs read: a regular expression with the named groups family, major, minor, long.
      modelIdPattern: typeof p.modelIdPattern === 'string' ? p.modelIdPattern : null,
      // Session names: the provider's own record, or Prompter's (./titles.js). Either way Rename works.
      titles: typeof p.renameSession === 'function' ? 'provider' : 'prompter',
      // Whether new chats get a generated name (Settings: Session names).
      autoTitle: typeof p.autoTitle === 'function',
    };
  }
  // Session names for providers without a rename record of their own.
  const titles = createTitles(store);
  const ownTitles = pr => !!pr && typeof pr.renameSession !== 'function';

  // ---- Settings > Providers
  const cfg = providers.config || null;
  function providerSettings(p) {
    const c = cfg ? cfg.get(p.id) : {};
    const fields = p.settingsFields || [];
    const settings = {};
    for (const f of fields) if (f.type !== 'secret' && f.type !== 'adminSecret' && c[f.key] != null) settings[f.key] = c[f.key];
    const envName = String(c.keyEnv || '').trim() || (fields.find(f => f.key === 'keyEnv') || {}).placeholder || '';
    return {
      ...providerInfo(p), enabled: providers.isEnabled ? providers.isEnabled(p.id) : true, isDefault: P().id === p.id,
      keyUrl: p.keyUrl || null, keyless: !!p.keyless, fields, settings,
      key: fields.some(f => f.type === 'secret') ? { stored: !!(cfg && cfg.keyStorage(p.id)), storage: cfg ? cfg.keyStorage(p.id) : null, env: /^[A-Za-z_][A-Za-z0-9_]*$/.test(envName) && process.env[envName] ? envName : null, keychain: !!(cfg && cfg.canEncrypt()) } : null,
      // The optional admin / management key, for the account's balance or spend (never sent back).
      adminKey: fields.some(f => f.type === 'adminSecret') ? { stored: !!(cfg && cfg.keyStorage(p.id, 'admin')), storage: cfg ? cfg.keyStorage(p.id, 'admin') : null } : null,
    };
  }
  // One settings value from the window, checked against the provider's field list.
  function checkSetting(p, key, v) {
    const f = (p.settingsFields || []).find(x => x.key === key && x.type !== 'secret' && x.type !== 'adminSecret');
    if (!f) throw new Error(`unknown setting ${String(key).slice(0, 40)}`);
    if (v == null || v === '') return null;
    if (f.type === 'select') {
      if (!f.options.some(o => o.id === v)) throw new Error(`Invalid choice for ${f.label}`);
      return v;
    }
    if (f.type === 'list') {
      const list = (Array.isArray(v) ? v : String(v).split('\n')).map(x => String(x).trim()).filter(Boolean);
      if (list.length > 200) throw new Error(`${f.label}: at most 200 entries`);
      for (const x of list) if (p.isValidModel ? !p.isValidModel(x) : !/^[\w.:\/@+-]{1,200}$/.test(x)) throw new Error(`${f.label}: "${x.slice(0, 60)}" is not a valid model ID`);
      return [...new Set(list)];
    }
    const sv = String(v).trim();
    if (sv.length > 1000 || /[\r\n\0]/.test(sv)) throw new Error(`${f.label} must be one line`);
    if (f.type === 'model' && (p.isValidModel ? !p.isValidModel(sv) : false)) throw new Error(`${f.label}: not a valid model ID`);
    if (key === 'baseUrl') return checkBaseUrl(sv);
    if (key === 'keyEnv' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(sv)) throw new Error(`${f.label} must be an environment variable name`);
    if (key === 'cacheMinutes' && !(/^\d{1,5}$/.test(sv) && Number(sv) <= 10080)) throw new Error(`${f.label}: minutes, as a whole number`);
    return sv;
  }

  // ---- agents of other providers (the built-in MCP server's agent_run tool; src/server/mcp/agentTools.js)
  const MAX_DELEGATED = 3;
  let delegated = 0;
  const delegatedSessions = new Map(); // session id -> folder: only these can be continued with agent_run
  // A delegate's session is a subchat of the session whose agent started it: state.subchats[child]
  // = { parent, provider, prompt, at }. While its first turn runs the child's id may not be known
  // yet, so the running ones are kept by run id too.
  const delegatedRuns = new Map(); // delegate's run id -> { parentOf: () => session id|null, provider, prompt, at }
  const subchatMap = () => { const st = store.state; if (!st.subchats || typeof st.subchats !== 'object' || Array.isArray(st.subchats)) st.subchats = {}; return st.subchats; };
  function noteSubchat(child, parent, d) {
    if (!child || !parent || child === parent) return;
    const m = subchatMap();
    if (m[child] && m[child].parent === parent) return;
    m[child] = { parent, provider: d.provider, prompt: d.prompt, at: d.at };
    const ids = Object.keys(m);
    if (ids.length > 2000) for (const id of ids.sort((a, b) => (m[a].at || 0) - (m[b].at || 0)).slice(0, ids.length - 2000)) delete m[id];
    store.save();
  }
  // Chats that were filed under another chat by mistake come back: a subchat is made by the agent
  // that started it, so one whose session is older than that start was a chat of its own that a
  // command merely resumed (shellAgents.js recorded those until it told them apart).
  function repairSubchats() {
    const m = subchatMap(); let n = 0;
    for (const id of Object.keys(m)) {
      const rec = m[id], pr = rec && enabledList().find(x => x.id === rec.provider);
      if (!pr || !rec.at || typeof pr.findSession !== 'function') continue;
      let born = null; try { const h = pr.findSession(id); born = typeof h === 'string' ? fs.statSync(h).birthtimeMs || null : null; } catch {}
      if (born != null && born < rec.at - 60000) { delete m[id]; n++; }
    }
    if (n) store.save();
    return n;
  }
  /** The parent session of a subchat, or null: recorded, or its first turn is running right now. */
  function parentOfSession(id, runId) {
    const d = runId && delegatedRuns.get(runId);
    if (d) noteSubchat(id, d.parentOf(), d);
    const rec = subchatMap()[id];
    return rec ? rec.parent : null;
  }
  // Agents a turn started from its shell (an agent CLI run in a command) are picked up from the
  // process table and shown as subchats of the turn's chat, running until their process ends.
  const shellAgents = createShellAgents({
    turns: () => (typeof runs.active === 'function' ? runs.active() : []),
    providers: enabledList,
    note: (child, parent, info) => noteSubchat(child, parent, info),
    file: dataDir ? path.join(dataDir, 'shell-agents.json') : null,
  });
  if (dataDir) { shellAgents.start(); setTimeout(() => { shellAgents.tick().catch(() => {}); }, 300).unref(); }
  if (dataDir) setTimeout(() => { try { repairSubchats(); } catch {} }, 1500).unref();
  // The mode a delegate runs in: read-only for `read`; for `edit` its provider's edit mode, or Full access
  // (no sandbox, never asks) when Settings allows it and the provider has that mode, so nobody has to answer
  // prompts in a subchat they may never open.
  const delegateMode = (p, readOnly) => {
    if (readOnly) return 'plan';
    const full = store.state.prefs.agentFullAccess === true && (p.permissionModes || []).some(m => (m && m.id || m) === 'bypassPermissions');
    return full ? 'bypassPermissions' : (p.defaultPermissionMode || 'acceptEdits');
  };
  const agents = {
    enabled: () => store.state.prefs.agentDelegation !== false,
    async list() {
      const out = [];
      for (const p of enabledList()) {
        let models = [], def = null;
        if (p.listModels) { try { const l = await p.listModels({}); models = (l.models || []).map(m => m.id); def = l.settingsModel || (l.defaultModel && l.defaultModel.resolvedModel) || null; } catch {} }
        out.push({ id: p.id, name: p.displayName, kind: p.kind || 'cli', defaultModel: def, models: models.slice(0, 40), moreModels: Math.max(0, models.length - 40) });
      }
      return out;
    },
    /** Run one turn on another provider and wait for it: { text, isError, sessionId, provider }. */
    async run({ provider: pid, prompt, model = null, cwd, sessionId = null, readOnly = false, parent = null }) {
      if (!agents.enabled()) throw new Error('Handing work to other providers is turned off in Settings.');
      const p = getProv(String(pid || ''));
      if (!p) throw new Error(`No provider "${String(pid).slice(0, 40)}" is turned on. Use agents_list to see the ones that are.`);
      if (sessionId && !(delegatedSessions.get(sessionId) === cwd && p.isValidSessionId(sessionId) && p.findSession(sessionId))) throw new Error(`No earlier agent_run conversation ${String(sessionId).slice(0, 60)} with ${p.displayName} in this folder (they last until Prompter restarts).`);
      if (model && p.isValidModel && !p.isValidModel(model)) throw new Error('bad model id');
      if (delegated >= MAX_DELEGATED) throw new Error(`${MAX_DELEGATED} delegated agents are running already; wait for one to finish.`);
      delegated++;
      let runId = null;
      try {
        const body = { text: prompt, cwd, ...(sessionId ? { sessionId } : {}), ...(model ? { model } : {}), permissionMode: delegateMode(p, readOnly) };
        // Of the built-in tools the delegate gets only the permission prompt (it can ask the user,
        // in its own chat, for what its mode refuses), so it can't delegate further; and it doesn't pin itself.
        // No shell either (the built-in agent's edit mode has one): the caller may not have one itself.
        ({ runId } = await startTurn(p, body, { askOnly: true, noPin: true, noShell: true }));
        const sub = { parentOf: () => (parent && (parent.sessionId || (parent.runId && runs.sessionOf && runs.sessionOf(parent.runId)))) || null, provider: p.id, prompt: String(prompt).slice(0, 200), at: Date.now() };
        delegatedRuns.set(runId, sub);
        const r = await runs.wait(runId);
        if (r && r.sessionId) noteSubchat(r.sessionId, sub.parentOf(), sub);
        const evs = (r && r.events) || [];
        const result = [...evs].reverse().find(e => e.type === 'result');
        const lastText = () => { for (const e of [...evs].reverse()) { if (e.type !== 'assistant' || !e.message || !Array.isArray(e.message.content)) continue; const t = e.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim(); if (t) return t; } return ''; };
        const errs = evs.filter(e => e.type === 'error').map(e => e.text).join('\n');
        if (r && r.sessionId) delegatedSessions.set(r.sessionId, cwd);
        const text = (result && typeof result.result === 'string' && result.result.trim()) || lastText() || errs || '(the agent ended without a reply)';
        return { text, isError: !!(result ? result.isError : true), sessionId: (r && r.sessionId) || null, provider: p.id, providerName: p.displayName };
      } finally { delegated--; if (runId) delegatedRuns.delete(runId); }
    },
  };

  async function route(req, res, url) {
    const p = url.pathname;
    const seg = p.split('/');
    // The provider this request is about: named in the query, the session's own (below), or the default.
    const named = url.searchParams.get('provider');
    let provider = named ? getProv(named) : P();
    if (!provider) return json(res, 404, { error: `provider "${String(named).slice(0, 40)}" is not turned on` });
    // Optional provider members (docs/PROVIDERS.md): answer 501 instead of crashing with a 500
    // when the active provider doesn't implement one.
    const lacks = (...names) => names.some(n => typeof provider[n] !== 'function');
    const unsupported = () => json(res, 501, { error: `not supported by ${provider.displayName || provider.id}` });

    if (p.startsWith('/api/git/') && await gitRoute(req, res, url)) return;
    if (p.startsWith('/api/code/') && await codeRoute(req, res, url)) return;
    if (req.method === 'GET' && p === '/api/app') return json(res, 200, appInfo());
    if (req.method === 'GET' && p === '/api/provider/detect') return json(res, 200, await provider.detect());
    if (seg[1] === 'api' && seg[2] === 'providers') {
      const all = providers.list;
      if (req.method === 'GET' && !seg[3]) return json(res, 200, { providers: all.map(providerSettings), defaultProvider: P().id });
      if (!cfg) return json(res, 501, { error: 'provider settings are not available' });
      if (req.method === 'POST' && !seg[3]) {
        // Add an OpenAI-compatible endpoint of the user's own.
        const b = await readBody(req);
        try { const id = cfg.addCustom({ name: b.name, baseUrl: b.baseUrl }); providers.rebuild(); return json(res, 200, { ok: true, id }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      const target = all.find(x => x.id === seg[3]);
      if (!target) return json(res, 404, { error: 'no such provider' });
      if (req.method === 'GET' && seg[4] === 'status') {
        // Is it usable right now: installed / reachable, signed in. Asked for one provider at a time.
        const out = { id: target.id };
        try { out.detect = await target.detect(); } catch (e) { out.detect = { installed: false, error: e.message }; }
        if (target.status) { try { out.status = await target.status(url.searchParams.has('refresh')); } catch (e) { out.status = { ok: false, error: e.message }; } }
        if (target.authStatus && out.detect.installed) { try { out.auth = await target.authStatus(); } catch {} }
        // How to install it when it is missing (./install.js). A CLI provider knows best whether it
        // is there (it honours the path set in its settings); a local server is looked up by name.
        if (installer.has(target.id)) { try { out.install = await installer.state(target.id, (target.kind || 'cli') === 'cli' ? out.detect : null); } catch {} }
        return json(res, 200, out);
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const b = await readBody(req);
      if (seg[4] === 'remove') {
        if (!target.custom) return json(res, 400, { error: 'only endpoints you added can be removed; turn this one off instead' });
        if ([...activeBySession.keys()].some(sid => { const o = sessionProv(sid); return o && o.id === target.id; })) return json(res, 409, { error: 'a session of this provider is running' });
        if (enabledList().length === 1 && enabledList()[0].id === target.id) return json(res, 400, { error: 'At least one provider has to stay on. Turn another one on first.' });
        cfg.removeCustom(target.id); providers.rebuild();
        return json(res, 200, { ok: true });
      }
      if (seg[4]) return json(res, 404, { error: 'not found' });
      try {
        const patch = {};
        if (b.settings != null) {
          if (typeof b.settings !== 'object' || Array.isArray(b.settings)) throw new Error('settings must be an object');
          for (const [k, v] of Object.entries(b.settings)) patch[k] = checkSetting(target, k, v);
        }
        if (b.enabled != null) {
          if (!b.enabled && enabledList().length === 1 && enabledList()[0].id === target.id) throw new Error('At least one provider has to stay on.');
          patch.enabled = !!b.enabled;
        }
        if ('apiKey' in b) {
          if (!(target.settingsFields || []).some(f => f.type === 'secret')) throw new Error(`${target.displayName} signs in through its own CLI; it takes no API key here`);
          cfg.setKey(target.id, b.apiKey == null ? null : String(b.apiKey));
        }
        if ('adminKey' in b) {
          if (!(target.settingsFields || []).some(f => f.type === 'adminSecret')) throw new Error(`${target.displayName} takes no admin key`);
          cfg.setKey(target.id, b.adminKey == null ? null : String(b.adminKey), 'admin');
        }
        if (Object.keys(patch).length) cfg.set(target.id, patch);
        if (b.default === true) {
          if (!providers.isEnabled(target.id)) throw new Error('Turn the provider on first.');
          store.state.prefs.defaultProvider = target.id; store.save();
        }
        if (target.onConfigChanged) target.onConfigChanged();
      } catch (e) { return json(res, 400, { error: e.message }); }
      return json(res, 200, { ok: true, provider: providerSettings(target), defaultProvider: P().id });
    }
    // What a session waits for (./wakes.js), and cancelling one from the UI.
    if (req.method === 'GET' && p === '/api/subchats') {
      // The sessions this session's agent started with agent_run, oldest first.
      const sid = url.searchParams.get('session');
      if (!sid || !validSessionId(sid)) return json(res, 400, { error: 'session required' });
      for (const [rid, d] of delegatedRuns) { const child = runs.sessionOf && runs.sessionOf(rid); if (child) noteSubchat(child, d.parentOf(), d); }
      const m = subchatMap();
      const subchats = Object.keys(m).filter(id => m[id].parent === sid).map(id => ({ id, provider: m[id].provider || null, prompt: m[id].prompt || '', at: m[id].at || 0, running: activeBySession.get(id) || null })).sort((a, b) => a.at - b.at);
      return json(res, 200, { subchats });
    }
    if (req.method === 'GET' && p === '/api/wakes') {
      const sid = url.searchParams.get('session');
      if (!sid || !validSessionId(sid)) return json(res, 400, { error: 'session required' });
      return json(res, 200, { wakes: wakes.list(sid), now: Date.now() });
    }
    if (req.method === 'POST' && seg[2] === 'wakes' && seg[3] && seg[4] === 'cancel' && !seg[5]) {
      return wakes.cancel(seg[3]) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'that wake-up is gone (it fired or was cancelled)' });
    }
    // Prompter's instruction sets (./instructions): the list for the picker, one set's text for the viewer.
    if (req.method === 'GET' && p === '/api/instructions') return json(res, 200, { sets: instructionSets.list(), default: instructionSets.DEFAULT_SET });
    if (req.method === 'GET' && seg[2] === 'instructions' && seg[3] && !seg[4]) {
      const t = instructionSets.text(seg[3]);
      return t == null ? json(res, 404, { error: 'unknown instruction set' }) : json(res, 200, { ...instructionSets.list().find(s => s.id === seg[3]), text: t });
    }
    // The on-device model (./ondevice): its state, and turning it on or off. Turning it on starts
    // the download; the window asks again while `state` is "installing".
    if (p === '/api/ondevice') {
      if (!onDevice) return json(res, 404, { error: 'not available' });
      if (req.method === 'GET') return json(res, 200, onDevice.status());
      if (req.method === 'POST') {
        const b = await readBody(req);
        try { return json(res, 200, b.remove ? await onDevice.remove() : onDevice.set({ enabled: b.enabled, asked: b.asked, names: b.names, replies: b.replies, model: b.model, agree: b.agree === true })); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
    }
    // Command-line tools Prompter can install (./install.js): what is there, and how each missing
    // one would be installed here. Installing is POST /api/term with kind "install".
    if (req.method === 'GET' && p === '/api/install') return json(res, 200, { tools: await installer.all() });
    if (req.method === 'GET' && seg[2] === 'install' && seg[3] && !seg[4]) {
      const st = installer.has(seg[3]) ? await installer.state(seg[3]) : null;
      return st ? json(res, 200, st) : json(res, 404, { error: 'unknown tool' });
    }
    // The slash commands this provider's CLI last said it runs in a chat turn: { names, commands }.
    if (req.method === 'GET' && p === '/api/commands') return json(res, 200, runs.commands(provider.id));
    if (req.method === 'GET' && p === '/api/catalog') return lacks('catalog') ? unsupported() : json(res, 200, await provider.catalog(url.searchParams.has('refresh')));
    // "Always allow" rules a provider's agent keeps for a folder itself (permissionRules): list them, take one back.
    if (p === '/api/rules') {
      if (lacks('permissionRules', 'removePermissionRule')) return unsupported();
      if (req.method === 'GET') return json(res, 200, { rules: provider.permissionRules(String(url.searchParams.get('cwd') || '')) });
      if (req.method === 'POST') {
        const b = await readBody(req), r = b && b.rule;
        if (!r || typeof r.toolName !== 'string' || (r.ruleContent != null && typeof r.ruleContent !== 'string')) return json(res, 400, { error: 'rule required' });
        return json(res, 200, { removed: provider.removePermissionRule(String(b.cwd || ''), { toolName: r.toolName, ...(r.ruleContent != null ? { ruleContent: r.ruleContent } : {}) }), rules: provider.permissionRules(String(b.cwd || '')) });
      }
    }
    if (req.method === 'GET' && p === '/api/flags') return lacks('flags') ? unsupported() : json(res, 200, (await provider.flags()).filter(f => !f.blocked));
    if (req.method === 'GET' && p === '/api/models') {
      if (lacks('listModels')) return unsupported();
      const list = await provider.listModels({ recheck: url.searchParams.has('recheck'), probe: url.searchParams.has('probe') || url.searchParams.has('recheck') });
      // A provider that keeps no "not available" record of its own gets Prompter's (./modelMarks.js).
      return json(res, 200, lacks('markModelUnavailable') ? withMarks(store, provider.id, list) : list);
    }
    if (req.method === 'POST' && p === '/api/models/mark') {
      // A reply failed because the model isn't available: remember it so the UI falls back next time.
      const b = await readBody(req);
      const id = String(b.id || '');
      if (lacks('isValidModel') ? !/^[A-Za-z0-9][\w.:\/@+\[\]-]{0,199}$/.test(id) : !provider.isValidModel(id)) return json(res, 400, { error: 'bad model' });
      if (lacks('markModelUnavailable')) markModel(store, provider.id, id, b.error);
      else provider.markModelUnavailable(id, b.error);
      return json(res, 200, { ok: true });
    }
    // The command a turn with these options would run, as the provider builds it: the same
    // displayArgs a real turn reports. Nothing is started and nothing is kept.
    if (req.method === 'POST' && p === '/api/preview') {
      const b = await readBody(req);
      const pr = b.sessionId ? (validSessionId(String(b.sessionId)) ? sessionProv(String(b.sessionId)) : null) : b.provider ? getProv(String(b.provider)) : P();
      if (!pr) return json(res, 404, { error: 'provider not found' });
      try {
        const body = checkRunOptions(pr, { ...b, text: typeof b.text === 'string' && b.text.trim() ? b.text : '...' });
        if (body.cwd === '__nofolder' || !isDir(body.cwd)) delete body.cwd;
        // A provider that keeps something when a turn is built (the instructions a session was
        // given) says so by not being `purePreview`: the preview then leaves those options out.
        if (!pr.purePreview) { delete body.instructions; delete body.appendSystemPrompt; }
        const spec = await pr.buildTurn(body, { preview: true });
        try { if (spec.cleanup) spec.cleanup(); } catch {}
        return json(res, 200, { cli: pr.cliName || null, args: spec.displayArgs || null, env: Object.keys(body.env || {}) });
      } catch (e) { return json(res, 200, { cli: pr.cliName || null, args: null, error: String(e.message || e) }); }
    }
    if (req.method === 'POST' && p === '/api/models/probe') {
      if (lacks('isValidModel', 'probeModel')) return unsupported();
      const b = await readBody(req);
      if (!provider.isValidModel(b.id)) return json(res, 400, { error: 'bad model' });
      provider.probeModel(String(b.id)); return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/settings') return lacks('readSettings') ? unsupported() : json(res, 200, provider.readSettings());
    if (req.method === 'POST' && p === '/api/settings') {
      const b = await readBody(req);
      if (typeof b.text === 'string') {
        // A settings file that is not JSON (TOML): the provider takes the text and checks it itself.
        if (typeof provider.saveSettingsText === 'function') { try { return json(res, 200, { text: provider.saveSettingsText(b.text) }); } catch (e) { return json(res, 400, { error: String(e.message || e) }); } }
        if (lacks('saveSettings')) return unsupported();
        let obj; try { obj = JSON.parse(b.text); } catch (e) { return json(res, 400, { error: 'Invalid JSON: ' + e.message }); }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return json(res, 400, { error: 'settings must be a JSON object' });
        return json(res, 200, { text: provider.saveSettings(obj) });
      }
      if (b.set && typeof b.set === 'object') {
        if (lacks('setSettingKeys')) return unsupported();
        try { return json(res, 200, { text: provider.setSettingKeys(b.set) }); }
        catch (e) { return json(res, 400, { error: e instanceof SyntaxError ? 'the settings file is not valid JSON; fix it in the editor first' : e.message }); }
      }
      return json(res, 400, { error: 'nothing to save' });
    }
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'session' && seg[3] && seg[4]) {
      const id = seg[3];
      if (!validSessionId(id)) return json(res, 400, { error: 'bad id' });
      const body = await readBody(req);
      if (seg[4] === 'restore') {
        const t = (store.state.trash || {})[id];
        if (t && t.provider && !getProv(t.provider)) return json(res, 404, { error: 'the provider this session belongs to is turned off' });
        if (t && t.provider) provider = getProv(t.provider);
        if (lacks('restoreSession')) return unsupported();
        if (!t) return json(res, 404, { error: 'nothing to restore' });
        try { provider.restoreSession(id, t.from, t.to); } catch (e) { return json(res, 409, { error: e.message }); }
        store.forgetTrash(id);
        return json(res, 200, { ok: true });
      }
      if (seg[4] === 'pin') { store.setListFlag('pins', id, body.on !== false); return json(res, 200, { ok: true }); }
      if (seg[4] === 'archive') { store.setListFlag('archived', id, body.on !== false); if (body.on !== false) store.setListFlag('pins', id, false); return json(res, 200, { ok: true }); }
      provider = sessionProv(id);
      const h = provider && provider.findSession(id);
      if (!h) return json(res, 404, { error: 'not found' });
      // The suggested next message from the on-device model, for a reply whose provider gave
      // none (the window asks once a turn has ended without one). { text } or { text: null }.
      if (seg[4] === 'suggest') {
        // body.afterResult: the reply is complete though its run has not ended yet (it waits for
        // the provider's own suggestion, or for background work).
        if (!onDevice || !onDevice.ready('replies') || (activeBySession.has(id) && !body.afterResult)) return json(res, 200, { text: null });
        // The provider's own suggestion is used where there is one: while the reply may still bring
        // it, the on-device model is not asked (the window asks again when the turn ends without one).
        if (typeof runs.suggestDue === 'function' && runs.suggestDue(id)) return json(res, 200, { text: null });
        let last = null;
        try { last = lastExchange(provider.transcript(h).messages); } catch {}
        return json(res, 200, { text: last ? await onDevice.suggest(last) : null });
      }
      if (activeBySession.has(id)) return json(res, 409, { error: 'session is busy' });
      if (seg[4] === 'rename') {
        const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!title) return json(res, 400, { error: 'title required' });
        // The provider's own rename record where it has one (its CLI shows the name too), else Prompter's.
        // (Awaited: a provider may rename through its CLI, as Codex does with thread/name/set.)
        if (ownTitles(provider)) titles.rename(id, title);
        else { try { await provider.renameSession(h, id, title); } catch (e) { return json(res, 400, { error: e.message }); } titles.dropEarly(id); }
        return json(res, 200, { ok: true });
      }
      if (seg[4] === 'trash') {
        if (lacks('trashSession')) return unsupported();
        const from = provider.sessionFile ? provider.sessionFile(h) : null;
        const dest = provider.trashSession(h);
        store.setListFlag('pins', id, false);
        if (from && dest) store.rememberTrash(id, dest, from, provider.id);
        return json(res, 200, { ok: true, movedTo: dest, restorable: !!(from && dest && provider.restoreSession) });
      }
      if (seg[4] === 'fork') {
        if (lacks('forkSession')) return unsupported();
        if (body.atUuid != null && (typeof body.atUuid !== 'string' || !/^[\w-]{1,100}$/.test(body.atUuid))) return json(res, 400, { error: 'bad message id' });
        const title = body.title == null ? null : String(body.title).slice(0, 200);
        // (Awaited: a provider may fork through its CLI, as Codex does with thread/fork.)
        try { return json(res, 200, { ok: true, sessionId: (await provider.forkSession(h, { atUuid: body.atUuid || null, title })).sessionId, cwd: provider.sessionMeta(h).cwd || null }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (seg[4] === 'open-folder') {
        const cwd = provider.sessionMeta(h).cwd;
        if (!cwd || !fs.existsSync(cwd)) return json(res, 404, { error: 'folder not found' });
        await openFolder(cwd); return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'unknown action' });
    }
    if (req.method === 'POST' && p === '/api/sessions/bulk') {
      // One request (and one Undo) for multi-session menu actions.
      const b = await readBody(req);
      const ACTIONS = ['pin', 'unpin', 'top', 'untop', 'archive', 'unarchive', 'trash', 'restore'];
      if (!ACTIONS.includes(b.action)) return json(res, 400, { error: 'unknown action' });
      if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > 500) return json(res, 400, { error: 'ids must be a list of 1 to 500 session ids' });
      const results = [];
      for (const raw of b.ids) {
        const id = String(raw);
        if (!validSessionId(id)) { results.push({ id, error: 'bad id' }); continue; }
        try {
          if (b.action === 'pin' || b.action === 'unpin') store.setListFlag('pins', id, b.action === 'pin'); // favourites
          else if (b.action === 'top' || b.action === 'untop') store.setListFlag('tops', id, b.action === 'top'); // pinned to the top of its folder
          else if (b.action === 'archive' || b.action === 'unarchive') { store.setListFlag('archived', id, b.action === 'archive'); if (b.action === 'archive') store.setListFlag('pins', id, false); }
          else if (b.action === 'restore') {
            const t = (store.state.trash || {})[id]; if (!t) throw new Error('nothing to restore');
            const pr = t.provider ? getProv(t.provider) : provider;
            if (!pr) throw new Error('its provider is turned off');
            if (typeof pr.restoreSession !== 'function') throw new Error('not supported');
            pr.restoreSession(id, t.from, t.to); store.forgetTrash(id);
          } else {
            if (activeBySession.has(id)) throw new Error('session is busy');
            const pr = sessionProv(id);
            const h = pr && pr.findSession(id); if (!h) throw new Error('not found');
            if (typeof pr.trashSession !== 'function') throw new Error('not supported');
            const from = pr.sessionFile ? pr.sessionFile(h) : null;
            const dest = pr.trashSession(h); store.setListFlag('pins', id, false);
            if (from && dest) store.rememberTrash(id, dest, from, pr.id);
          }
          results.push({ id, ok: true });
        } catch (e) { results.push({ id, error: e.message }); }
      }
      return json(res, 200, { results, ok: results.filter(r => r.ok).length });
    }
    if (req.method === 'POST' && p === '/api/open') {
      const b = await readBody(req);
      const mode = b.mode || 'default';
      if (!['default', 'reveal'].includes(mode)) return json(res, 400, { error: 'mode must be default or reveal' });
      let abs = null;
      if (b.special != null) {
        if (!['trash', 'settings', 'settingsBackup', 'dataDir'].includes(b.special)) return json(res, 400, { error: 'unknown special path' });
        abs = specialPath(b.special, provider);
      } else abs = files.resolveUserPath(String(b.path || ''), b.cwd);
      if (!abs) return json(res, 400, { error: 'path must be absolute, ~/..., or relative to a session folder' });
      const line = Number.isInteger(b.line) && b.line > 0 ? b.line : null, col = Number.isInteger(b.col) && b.col > 0 ? b.col : null;
      try { return json(res, 200, await openTarget(abs, mode, line, col)); }
      catch (e) { return json(res, e.status || 500, { error: e.message }); }
    }
    // "@" mentions in the message box: files and folders matching what was typed (names only).
    if (req.method === 'GET' && p === '/api/files/search') {
      const q = String(url.searchParams.get('q') || '').slice(0, 1000), cwd = url.searchParams.get('cwd') || '';
      // more: an index is being built or files are still being checked on disk, the window asks again.
      try { const items = await fileSearch.search(cwd, q); return json(res, 200, { items, more: fileSearch.busy() }); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (req.method === 'POST' && p === '/api/paths/stat') {
      const b = await readBody(req);
      if (!Array.isArray(b.paths) || b.paths.length > 200) return json(res, 400, { error: 'paths must be a list of at most 200' });
      return json(res, 200, await files.statPaths(typeof b.cwd === 'string' ? b.cwd : null, b.paths.map(x => String(x).slice(0, 4096))));
    }
    if (req.method === 'GET' && p === '/api/prefs') return json(res, 200, store.state.prefs);
    if (req.method === 'POST' && p === '/api/prefs') {
      const b = await readBody(req);
      if (b.autoTrust != null) store.state.prefs.autoTrust = !!b.autoTrust;
      if (b.theme != null && !Object.hasOwn(THEMES, b.theme)) return json(res, 400, { error: `theme must be one of ${Object.keys(THEMES).join(', ')}` });
      if (b.mode != null && !MODES.includes(b.mode)) return json(res, 400, { error: 'mode must be system, dark or light' });
      if (b.theme != null) store.state.prefs.theme = b.theme;
      if (b.mode != null) store.state.prefs.mode = b.mode;
      if (b.cacheWarn != null) {
        if (!['both', 'pct', 'usd', 'off'].includes(b.cacheWarn)) return json(res, 400, { error: 'cacheWarn must be both, pct, usd or off' });
        store.state.prefs.cacheWarn = b.cacheWarn;
      }
      if (b.costShow != null) {
        if (!['both', 'pct', 'usd', 'off'].includes(b.costShow)) return json(res, 400, { error: 'costShow must be both, pct, usd or off' });
        store.state.prefs.costShow = b.costShow;
      }
      // Sidebar order: groupOrder is the list of group keys; sessionOrder maps a group key to its
      // session ids (null clears one group). Only the groups sent are replaced.
      const okList = (a, max, len) => Array.isArray(a) && a.length <= max && a.every(x => typeof x === 'string' && x.length > 0 && x.length <= len);
      if (b.groupOrder != null) {
        if (!okList(b.groupOrder, 1000, 4096)) return json(res, 400, { error: 'groupOrder must be a list of group keys' });
        store.state.prefs.groupOrder = [...new Set(b.groupOrder)];
      }
      if (b.topOrder != null) {
        if (!okList(b.topOrder, 1000, 4096)) return json(res, 400, { error: 'topOrder must be a list of group keys' });
        store.state.prefs.topOrder = [...new Set(b.topOrder)];
      }
      if (b.pinnedFolders != null) {
        if (!okList(b.pinnedFolders, 1000, 4096)) return json(res, 400, { error: 'pinnedFolders must be a list of group keys' });
        store.state.prefs.pinnedFolders = [...new Set(b.pinnedFolders)];
      }
      if (b.sessionOrder != null) {
        const so = b.sessionOrder;
        if (typeof so !== 'object' || Array.isArray(so) || Object.keys(so).length > 50) return json(res, 400, { error: 'sessionOrder must map group keys to session ids' });
        for (const [k, v] of Object.entries(so)) if (k.length > 4096 || (v !== null && !okList(v, 2000, 200))) return json(res, 400, { error: 'sessionOrder must map group keys to session ids' });
        const cur = store.state.prefs.sessionOrder && typeof store.state.prefs.sessionOrder === 'object' ? { ...store.state.prefs.sessionOrder } : {};
        for (const [k, v] of Object.entries(so)) { if (v === null) delete cur[k]; else cur[k] = [...new Set(v)]; }
        store.state.prefs.sessionOrder = cur;
      }
      if (b.confirmAboveTokens != null) {
        const n = Number(b.confirmAboveTokens);
        if (!(Number.isFinite(n) && n >= 0 && n <= 1e8)) return json(res, 400, { error: 'token threshold must be 0 or more' });
        store.state.prefs.confirmAboveTokens = Math.round(n);
      }
      if (b.compactAtTokens != null) {
        const n = Number(b.compactAtTokens);
        if (!(n === 0 || (Number.isFinite(n) && n >= 10000 && n <= 1e8))) return json(res, 400, { error: 'compact at 10000 tokens or more (0 = the model\'s limit)' });
        store.state.prefs.compactAtTokens = Math.round(n);
      }
      if (b.contextWarnTokens != null) {
        const n = Number(b.contextWarnTokens);
        if (!(Number.isFinite(n) && n >= 0 && n <= 1e8)) return json(res, 400, { error: 'token threshold must be 0 or more' });
        store.state.prefs.contextWarnTokens = Math.round(n);
      }
      if (b.searchEngineUrl != null) {
        const v = String(b.searchEngineUrl).trim();
        let ok = false; try { ok = /^https?:$/.test(new URL(v).protocol); } catch {}
        if (!ok || v.length > 500) return json(res, 400, { error: 'search engine must be an http(s) URL' });
        store.state.prefs.searchEngineUrl = v;
      }
      if (b.showDevItems != null) store.state.prefs.showDevItems = !!b.showDevItems;
      if (b.mcpServer != null) store.state.prefs.mcpServer = !!b.mcpServer;
      if (b.agentDelegation != null) store.state.prefs.agentDelegation = !!b.agentDelegation;
      if (b.agentFullAccess != null) store.state.prefs.agentFullAccess = !!b.agentFullAccess;
      if (b.autoTitle != null) store.state.prefs.autoTitle = !!b.autoTitle;
      if (b.syncUpstream != null) store.state.prefs.syncUpstream = !!b.syncUpstream;
      if (b.autoCompact != null) store.state.prefs.autoCompact = !!b.autoCompact;
      if (b.statsOtherHomes != null) { store.state.prefs.statsOtherHomes = !!b.statsOtherHomes; sweepOther(); }
      if (b.agentWindowControl != null) store.state.prefs.agentWindowControl = !!b.agentWindowControl;
      if (b.keepAwake != null) store.state.prefs.keepAwake = !!b.keepAwake;
      if (b.keepAwakeWarm != null) store.state.prefs.keepAwakeWarm = !!b.keepAwakeWarm;
      if (b.unpinAfterHours != null) {
        const h = Number(b.unpinAfterHours);
        if (!(h >= 0 && h <= 24 * 365)) return json(res, 400, { error: 'hours must be 0 or more' });
        store.state.prefs.unpinAfterHours = h;
      }
      // Sidebar widths in CSS px (null = back to the default) and the right sidebar's state.
      for (const k of ['sideWidth', 'rightWidth']) {
        if (!(k in b)) continue;
        if (b[k] === null) { delete store.state.prefs[k]; continue; }
        const n = Number(b[k]);
        if (!(Number.isFinite(n) && n >= 100 && n <= 5000)) return json(res, 400, { error: `${k} must be between 100 and 5000` });
        store.state.prefs[k] = Math.round(n);
      }
      if (b.rightOpen != null) store.state.prefs.rightOpen = !!b.rightOpen;
      // Commit checks for agents (src/server/commitGuard): { level, scope, push, identity, copyright, tickets, skipCi, extra }.
      if (b.commitGuard != null) {
        try { store.state.prefs.commitGuard = normalizeGuard({ ...(store.state.prefs.commitGuard || {}), ...b.commitGuard }, true); }
        catch (e) { return json(res, 400, { error: e.message }); }
        if (ctx.commitGuard) { try { ctx.commitGuard.writeConfig(); } catch (e) { return json(res, 500, { error: `could not write the commit checks: ${e.message}` }); } }
      }
      // Code view language servers: { [serverId]: { command?, off? } } (src/server/code/lsp.js).
      if (b.codeLsp != null) {
        const v = b.codeLsp, out = {};
        if (typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length > 100) return json(res, 400, { error: 'codeLsp must map server ids to settings' });
        for (const [k, c] of Object.entries(v)) {
          if (!/^[a-z0-9-]{1,40}$/.test(k) || !c || typeof c !== 'object') return json(res, 400, { error: 'codeLsp must map server ids to settings' });
          const command = String(c.command || '').trim();
          if (command.length > 500 || /[\r\n\0]/.test(command)) return json(res, 400, { error: 'a language server command must be one line' });
          if (command || c.off) out[k] = { ...(command ? { command } : {}), ...(c.off ? { off: true } : {}) };
        }
        store.state.prefs.codeLsp = out;
      }
      if (b.rightSidebar != null) {
        if (!['last', 'show', 'hide'].includes(b.rightSidebar)) return json(res, 400, { error: 'rightSidebar must be last, show or hide' });
        store.state.prefs.rightSidebar = b.rightSidebar;
      }
      store.save();
      return json(res, 200, store.state.prefs);
    }
    if (req.method === 'GET' && p === '/api/limits') return json(res, 200, { rateLimit: getRateLimit(store, provider.id) });
    if (req.method === 'GET' && p === '/api/usage') {
      // What is left with every provider that is on: plan windows (a percent each) or an account
      // balance. The last known figures are kept in state.usage, so they are there after a restart
      // and when a provider can't be asked right now.
      const st = store.state;
      if (!st.usage || typeof st.usage !== 'object' || Array.isArray(st.usage)) st.usage = {};
      const refresh = url.searchParams.has('refresh');
      let dirty = false;
      const out = await Promise.all(enabledList().map(async pr => {
        const caps = pr.capabilities || {};
        let cur = null;
        try {
          if (caps.planLimits && typeof pr.plan === 'function') { const pl = await pr.plan(false); if (pl && Array.isArray(pl.limits) && pl.limits.length) cur = { limits: pl.limits, at: pl.at || Date.now() }; }
          else if (typeof pr.usage === 'function') cur = await pr.usage(refresh);
        } catch {}
        const rl = caps.rateLimits ? getRateLimit(store, pr.id) : null;
        // What the provider's last reply reported, when that is newer than what it answered.
        // Request-rate limits (`rate`: an API's per-minute headers) are shown beside what it answered, until they reset.
        const rateOnly = !!rl && rl.windows.every(w => w.rate), live = rl ? rl.windows.filter(w => !w.rate || !w.resetsAt || w.resetsAt > Date.now()) : [];
        if (live.length && (rateOnly || !cur || (rl.at || 0) > (cur.at || 0))) cur = { limits: [...live, ...(cur ? cur.limits.filter(w => rateOnly || (w.percent == null && w.amount != null)) : [])], at: rateOnly && cur ? cur.at : rl.at || Date.now() };
        // A provider with no plan windows to show (an API service, Gemini CLI, a local model) gets
        // what its chats used over the last 7 days, as counted from its transcripts (stats.js):
        // the API-priced cost where it is priced (to 1/100 cent: a few replies cost under a cent), else the tokens.
        if (!(cur && cur.limits.some(w => w.percent != null && !w.rate)) && typeof stats.recent === 'function') {
          const r = stats.recent(pr.id, 7);
          if (r.replies > 0) cur = { limits: [...(cur ? cur.limits : []), { label: 'Last 7 days', spent: true, period: '7d', amount: Math.round(r.usd * 1e4) / 1e4, currency: 'USD', tokens: r.tokens, replies: r.replies }], at: (cur && cur.at) || Date.now() };
        }
        if (cur && cur.limits.length) {
          const limits = cur.limits.map(w => ({ label: w.label, short: w.short, percent: w.percent, resetsAt: w.resetsAt, active: w.active, amount: w.amount, currency: w.currency, ...(w.spent ? { spent: true, period: w.period || '7d', ...(w.account ? { account: true } : {}), ...(w.tokens != null ? { tokens: w.tokens, replies: w.replies } : {}) } : {}) }));
          if (JSON.stringify(st.usage[pr.id] && st.usage[pr.id].limits) !== JSON.stringify(limits)) dirty = true;
          st.usage[pr.id] = { limits, at: cur.at };
          stats.percent(pr.id, limits);
        }
        const u = st.usage[pr.id];
        return u ? { id: pr.id, name: pr.displayName, limits: u.limits, at: u.at } : null;
      }));
      if (dirty) store.save();
      return json(res, 200, { providers: out.filter(Boolean) });
    }
    if (req.method === 'GET' && p === '/api/stats') {
      if (url.searchParams.has('counting')) return json(res, 200, counting);
      if (url.searchParams.has('refresh')) sweepLocal().then(sweepOther);
      return json(res, 200, { ...statsImport.withOwnCounts(stats.summary(Object.fromEntries(providers.list.map(x => [x.id, x.displayName]))), priceTables()), counting, other: { enabled: store.state.prefs.statsOtherHomes !== false, homes: other.homes, busy: other.busy, done: other.done, total: other.total } });
    }
    if (req.method === 'GET' && p === '/api/plan') return lacks('plan') ? unsupported() : json(res, 200, await provider.plan(url.searchParams.has('refresh')));
    if (req.method === 'GET' && p === '/api/auth') return lacks('authStatus') ? unsupported() : json(res, 200, await provider.authStatus());
    if (req.method === 'GET' && p === '/api/prompts') return lacks('capturedPrompts') ? unsupported() : json(res, 200, provider.capturedPrompts());
    if (req.method === 'GET' && p === '/api/sessions') {
      // Every enabled provider's sessions in one list, newest first. One that fails doesn't hide the rest.
      const limit = Number(url.searchParams.get('limit') || 400);
      let list = [];
      for (const pr of enabledList()) {
        let own = []; try { if (pr.prepareSessionMeta) await pr.prepareSessionMeta(); own = pr.listSessions(limit); } catch {}
        for (const s of own) { s.provider = pr.id; titles.apply(s, ownTitles(pr)); if (providers.noteSession) providers.noteSession(s.id, pr.id); }
        list = list.concat(own);
      }
      if (enabledList().length > 1) list = list.sort((a, b) => (b.mtime || 0) - (a.mtime || 0)).slice(0, limit);
      // Favourites stay until you remove them (they used to expire as "pins").
      const quiet = store.state.quiet || {}, pins = new Set(store.state.pins), tops = new Set(store.state.tops), arch = new Set(store.state.archived);
      for (const s of list) { s.running = activeBySession.get(s.id) || null; s.asking = !!(s.running && runs.asking && runs.asking(s.running)); s.queued = queue.list(s.id).length; s.waiting = wakes.count(s.id); if (s.waiting) s.wake = wakes.next(s.id); s.pinned = pins.has(s.id); if (s.pinned) s.pinnedAt = store.state.pinnedAt[s.id] || null; s.top = tops.has(s.id); if (s.top) s.topAt = store.state.topAt[s.id] || null; s.archived = arch.has(s.id); const qt = quiet[s.id], qs = s.running && quietStart.get(s.running); if (qs && qs.from) s.quiet = { from: qs.from, apiAt: qs.apiAt, running: true }; else if (Array.isArray(qt) && s.mtime <= qt[1] + 3000) s.quiet = { from: qt[0], to: qt[1], ...(qt.length > 2 ? { apiAt: qt[2] } : {}) }; }
      for (const s of list) { const par = parentOfSession(s.id, s.running); if (par) s.parent = par; s.external = !s.running && !!shellAgents.running(s.id); }
      return json(res, 200, list);
    }
    // Stop the agent a shell command started in this chat (./shellAgents.js). It is not a turn of
    // ours, so its process is told directly: an interrupt, and an end for one that ignores it.
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'session' && seg[3] && seg[4] === 'stop' && !seg[5]) {
      if (!validSessionId(seg[3])) return json(res, 400, { error: 'bad id' });
      const pid = shellAgents.running(seg[3]);
      if (!pid) return json(res, 404, { error: 'no agent is at work in this chat' });
      const sig = s => { try { if (shellAgents.running(seg[3]) === pid) process.kill(pid, s); } catch {} };
      sig('SIGINT');
      setTimeout(() => sig('SIGTERM'), 5000).unref();
      setTimeout(() => sig('SIGKILL'), 10000).unref();
      return json(res, 200, { ok: true, pid });
    }
    if (req.method === 'GET' && seg[1] === 'api' && seg[2] === 'session' && seg[3]) {
      const id = seg[3];
      if (!validSessionId(id)) return json(res, 400, { error: 'bad id' });
      provider = sessionProv(id);
      const h = provider && provider.findSession(id);
      if (!h) return json(res, 404, { error: 'not found' });
      if (seg[4] === 'prompt') return lacks('sessionPrompt') ? unsupported() : json(res, 200, provider.sessionPrompt(h));
      if (seg[4] === 'usage') {
        // A provider without a detailed answer of its own: what its session metadata says about
        // the context (tokens in it, the model's window), so every provider shows "X of Y tokens".
        if (lacks('sessionUsage')) {
          const m = provider.sessionMeta(h) || {};
          const used = Number(m.contextTokens) > 0 ? Math.round(Number(m.contextTokens)) : null, max = Number(m.contextWindow) > 0 ? Math.round(Number(m.contextWindow)) : null;
          return json(res, 200, { context: used == null ? null : { totalTokens: used, maxTokens: max, percentage: max ? Math.min(100, Math.round(used / max * 100)) : null, categories: [], source: 'session' }, usage: null });
        }
        // The probe resumes the session in a process of its own. On one that is at work elsewhere
        // (an agent started from a shell command) the CLI then writes into its transcript that its
        // background tasks were stopped, which they were not.
        if (activeBySession.has(id) || shellAgents.running(id) || writtenElsewhere(h, id)) return json(res, 409, { error: 'session busy' });
        const r = await provider.sessionUsage(h, id, { refresh: url.searchParams.has('refresh') });
        if (r.rateLimit) setRateLimit(store, provider.id, r.rateLimit);
        return json(res, 200, r.data);
      }
      if (seg[4] === 'cost') {
        if (lacks('sessionCost')) return unsupported();
        const text = await offThread(provider, 'sessionCost', h);
        return text != null ? jsonText(res, 200, text) : json(res, 200, provider.sessionCost(h));
      }
      if (seg[4] === 'file') return lacks('sessionFile') ? unsupported() : json(res, 200, { path: provider.sessionFile(h) });
      if (seg[4] === 'export') {
        if (lacks('exportSession')) return unsupported();
        const format = url.searchParams.get('format') === 'jsonl' ? 'jsonl' : 'md';
        const x = provider.exportSession(h, format);
        const name = `${id}.${x.ext}`;
        res.writeHead(200, { 'Content-Type': x.type + '; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` });
        return res.end(x.text);
      }
      // The messages before the recent part of a chat opened with ?tail=1, a piece at a time.
      if (seg[4] === 'older') {
        const token = url.searchParams.get('token') || '', from = Number(url.searchParams.get('from')) || 0;
        let text = null;
        if (views.owns(token)) text = views.older(token, from);
        else if (ctx.offload && ctx.offload.owns(token)) { try { text = await ctx.offload.older(token, from); } catch {} }
        return text ? jsonText(res, 200, text) : json(res, 410, { error: 'gone' });
      }
      // The whole record, read and turned into JSON off the main thread (./offload.js). Its text is
      // passed on as it is; only the few fields added here are put into it. With ?tail=1 the recent
      // part only: what the window draws at once (older.token leads to the rest).
      const tail = url.searchParams.get('tail') === '1';
      const state = () => ({ running: activeBySession.get(id) || null, external: !activeBySession.get(id) && !!shellAgents.running(id), provider: provider.id });
      if (provider.prepareSessionMeta) await provider.prepareSessionMeta();
      const text = await offThread(provider, 'transcript', h, { tail });
      if (text != null && text.startsWith('{"meta":')) {
        // The session's name can be Prompter's own (titles): its metadata is read here, which is cheap.
        const meta = provider.sessionMeta(h);
        if (meta) titles.apply(meta, ownTitles(provider));
        const add = JSON.stringify({ ...state(), ...(meta ? { meta } : {}) });
        return jsonText(res, 200, text.length > 2 ? `${text.slice(0, -1)},${add.slice(1)}` : add);
      }
      let tr = provider.transcript(h);
      if (tail && tr) tr = views.open(tr);
      if (tr && tr.meta) titles.apply(tr.meta, ownTitles(provider));
      return json(res, 200, { ...tr, ...state() });
    }
    if (req.method === 'POST' && p === '/api/sync/warm') {
      const body = await readBody(req).catch(() => ({}));
      return json(res, 200, { ok: warmSync(body && body.cwd) });
    }
    if (req.method === 'POST' && p === '/api/send') {
      try {
        const body = await readBody(req);
        if (body && body.sessionId) noteMode(body.sessionId, typeof body.permissionMode === 'string' ? body.permissionMode : '');
        // A chat turn of this session still runs (the window lost track of it: its stream broke,
        // or the reply had ended and the CLI was still finishing): the message is queued for that
        // turn instead of failing with "session busy". Not slash commands, which are a turn's whole input.
        const cur = body.sessionId && validSessionId(body.sessionId) ? activeBySession.get(body.sessionId) : null;
        if (cur && !String(cur).startsWith('term:') && typeof body.text === 'string' && body.text.trim() && !/^\s*\//.test(body.text) && turnProvider(body)) {
          const r = await queueMessage(body.sessionId, body);
          return json(res, 200, { ...r, runId: r.started ? r.started.runId : null, running: r.started ? null : cur });
        }
        return json(res, 200, await startTurn(turnProvider(body), body));
      }
      catch (e) { return json(res, e.status || 400, { error: e.message }); }
    }
    // Messages queued while a session's reply runs (src/server/queue.js): they are sent in order,
    // one per turn, whether or not the UI is still showing that session.
    if (seg[1] === 'api' && seg[2] === 'queue' && seg[3]) {
      const sid = seg[3];
      if (!validSessionId(sid)) return json(res, 400, { error: 'bad session id' });
      if (req.method === 'GET') return json(res, 200, { items: queue.list(sid) });
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const b = await readBody(req);
      try {
        if (!seg[4]) {
          if (!b.text || typeof b.text !== 'string') return json(res, 400, { error: 'text required' });
          return json(res, 200, await queueMessage(sid, b));
        }
        if (seg[4] === 'edit') {
          if (typeof b.text !== 'string' || !b.text.trim()) return json(res, 400, { error: 'text required' });
          if (!queue.edit(sid, Number(b.id), b.text)) return json(res, 404, { error: 'not queued' });
          return json(res, 200, { items: queue.list(sid) });
        }
        if (seg[4] === 'remove') { const item = queue.take(sid, Number(b.id)); return json(res, 200, { items: queue.list(sid), item: item ? queue.view(item) : null }); }
        // Take back a message that is on its way into the running reply ({ text }): out of the turn
        // when the agent has not taken it up yet (item), else item is null.
        if (seg[4] === 'retract') {
          if (typeof b.text !== 'string' || !b.text) return json(res, 400, { error: 'text required' });
          return json(res, 200, { items: queue.list(sid), item: await retractPushed(sid, b.text) });
        }
        if (seg[4] === 'now') {
          // mode 'now' (Send now: interrupts what the agent is writing), 'faster' (Send faster: at
          // its next step) or 'stop' (Stop and send). A reply that takes messages while it runs
          // gets the first two sent into it, and nothing is stopped (runs.js push): a message that
          // waits behind a long tool call waits, it never ends the reply and its background
          // agents by itself, nor does one the reply cannot take. Only 'stop' does, and says so.
          const cur0 = runs.forSession(sid), mode = b.mode === 'faster' || b.mode === 'stop' ? b.mode : 'now';
          // Stop and send without an id: for the messages on their way into the reply. They go
          // back to the front of the queue as the turn ends, and the queue sends them.
          if (mode === 'stop' && b.id == null) {
            if (!cur0) return json(res, 200, { items: queue.list(sid), started: activeBySession.has(sid) ? null : await queue.drain(sid) });
            runs.stop(cur0); runs.resumeAfterStop(cur0);
            return json(res, 200, { items: queue.list(sid), stopping: cur0 });
          }
          if (mode !== 'stop' && cur0 && runs.canPush(cur0)) {
            const item = queue.take(sid, Number(b.id));
            if (!item) return json(res, 404, { error: 'not queued' });
            if (runs.push(cur0, item.body.text, mode === 'now')) { notePushed(cur0, item.body); return json(res, 200, { items: queue.list(sid), pushed: true }); }
            queue.add(sid, item.body); // the reply ended meanwhile: back in the queue, which sends it
            return json(res, 200, { items: queue.list(sid), pushed: false });
          }
          // A reply that cannot take messages while it runs (another provider, a slash command, an
          // input pipe lost) keeps the message queued, for Send now as for Send faster: it goes out
          // when the reply ends. Stopping here would end its background agents and commands.
          if (cur0 && mode !== 'stop') return json(res, 200, { items: queue.list(sid), pushed: false, kept: true });
          if (!queue.front(sid, Number(b.id))) return json(res, 404, { error: 'not queued' });
          const cur = runs.forSession(sid);
          if (cur) { runs.stop(cur); runs.resumeAfterStop(cur); return json(res, 200, { items: queue.list(sid), stopping: cur }); }
          if (activeBySession.has(sid)) return json(res, 409, { error: 'session is open in a terminal' });
          return json(res, 200, { started: await queue.drain(sid), items: queue.list(sid) });
        }
      } catch (e) { return json(res, e.status || 400, { error: e.message }); }
      return json(res, 404, { error: 'not found' });
    }
    if (req.method === 'GET' && seg[1] === 'api' && seg[2] === 'run' && seg[3]) {
      if (!runs.attach(seg[3], req, res)) return json(res, 404, { error: 'no such run' });
      return;
    }
    // The permission mode was changed while the turn runs: its prompts follow the new one.
    // A message is about to be sent to a chat whose reply has ended: its turn stops waiting for the
    // CLI's suggested next message and ends now (the window sends once it has).
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'run' && seg[3] && seg[4] === 'settle' && !seg[5]) {
      return json(res, 200, { ok: typeof runs.endSuggestWait === 'function' && runs.endSuggestWait(seg[3]) });
    }
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'run' && seg[3] && seg[4] === 'mode' && !seg[5]) {
      const b = await readBody(req);
      if (typeof b.mode !== 'string' || !/^[A-Za-z]{1,40}$/.test(b.mode)) return json(res, 400, { error: 'mode is required' });
      noteMode(runs.sessionOf(seg[3]), b.mode);
      return runs.setMode(seg[3], b.mode) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'no such running turn' });
    }
    // The permission mode picked for a chat while nothing runs in it: for the turns Prompter starts.
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'session' && seg[3] && seg[4] === 'mode' && !seg[5]) {
      const b = await readBody(req);
      if (!validSessionId(seg[3]) || typeof b.mode !== 'string' || !/^[A-Za-z]{0,40}$/.test(b.mode)) return json(res, 400, { error: 'session id and mode are required' });
      noteMode(seg[3], b.mode);
      return json(res, 200, { ok: true });
    }
    // The user's answer to a permission prompt of a running turn (the card in the chat). Only a
    // prompt that is still waiting in that run can be answered; the rule "Always allow" adds is
    // the one the server offered with the prompt, never one from the request.
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'run' && seg[3] && seg[4] === 'permission' && !seg[5]) {
      const b = await readBody(req);
      const gone = { error: 'that permission prompt is not waiting for an answer (already answered, or the turn ended)' };
      // { id, hold: true }: do not allow it by itself (Bypass permissions mode); it waits for an answer.
      if (typeof b.id === 'string' && /^[0-9a-f-]{36}$/.test(b.id) && b.hold === true && b.allow == null) return runs.hold(seg[3], b.id) ? json(res, 200, { ok: true }) : json(res, 404, gone);
      if (typeof b.id !== 'string' || !/^[0-9a-f-]{36}$/.test(b.id) || typeof b.allow !== 'boolean') return json(res, 400, { error: 'id and allow (true or false) are required' });
      if (b.message != null && typeof b.message !== 'string') return json(res, 400, { error: 'message must be text' });
      const reason = String(b.message || '').replace(/[\0-\x1f\x7f]+/g, ' ').trim().slice(0, 500);
      // Answers to a question card (AskUserQuestion): question text -> the chosen label(s) or the
      // user's own text. The approve tool keeps only those for questions that were really asked.
      let answers = null;
      if (b.answers != null) {
        if (typeof b.answers !== 'object' || Array.isArray(b.answers) || Object.keys(b.answers).length > 20) return json(res, 400, { error: 'answers must be an object of question to answer' });
        answers = {};
        for (const [q, a] of Object.entries(b.answers)) {
          if (typeof a !== 'string' || q.length > 10000) return json(res, 400, { error: 'each answer must be text' });
          answers[q] = a.replace(/[\0-\x08\x0b-\x1f\x7f]+/g, ' ').trim().slice(0, 4000);
        }
      }
      const ok = runs.answer(seg[3], b.id, { allow: b.allow, always: b.always === true, turn: b.turn === true, answers, message: reason ? `The user denied this action and said: ${reason}` : null });
      return ok ? json(res, 200, { ok: true }) : json(res, 404, gone);
    }
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'stop' && seg[3]) { runs.stop(seg[3]); return json(res, 200, { ok: true }); }

    // The built-in MCP server for Settings: is it listening (or why not), and the exact command an
    // MCP client outside Prompter runs for this install (docs/MCP.md).
    if (req.method === 'GET' && p === '/api/mcp/info') {
      const st = mcpStatus();
      const cmd = st.command || st.bridge;
      return json(res, 200, {
        state: st.state, error: st.error, socket: st.socket, enabled: store.state.prefs.mcpServer !== false,
        agentWindowControl: store.state.prefs.agentWindowControl === true,
        command: cmd ? { ...describeBridgeCommand(cmd), stable: !!(st.command && st.command.stable) } : null,
        // The line that registers the server with a provider's CLI, for the CLIs that have such a command.
        add: cmd ? enabledList().filter(pr => typeof pr.mcpAddCommand === 'function').map(pr => { try { return { provider: pr.id, name: pr.displayName, line: String(pr.mcpAddCommand(SERVER_NAME, describeBridgeCommand(cmd).line)) }; } catch { return null; } }).filter(Boolean) : [],
      });
    }
    // UI events from the built-in MCP server (terminal tabs it opened, notifications).
    if (req.method === 'GET' && p === '/api/mcp/events') { if (!mcp) return json(res, 404, { error: 'not found' }); return mcp.ui.attach(req, res); }

    // terminals
    if (req.method === 'GET' && p === '/api/terms') return json(res, 200, terms.list());
    if (req.method === 'POST' && p === '/api/term') {
      const body = await readBody(req);
      if (body.kind === 'shell') {
        // A plain shell for the terminal pane: provider-independent, never tied to a session.
        const cwd = shellCwd(body.cwd === '__nofolder' ? null : body.cwd);
        try {
          const r = ctx.startShell(cwd, { cols: body.cols, rows: body.rows });
          return json(res, 200, { cwd, termId: r.termId, shell: r.shell, args: null });
        } catch (e) { return json(res, 500, { error: e.message }); }
      }
      if (body.kind === 'install') {
        // Install a command-line tool in a terminal the user watches. The window names a tool and
        // a method; the command itself comes from the catalog in ./install.js.
        let spec; try { spec = await installer.terminal(body.tool, body.method == null ? null : String(body.method)); } catch (e) { return json(res, 400, { error: e.message }); }
        const owner = providers.list.find(x => x.id === body.tool);
        try {
          const termId = terms.start({ command: spec.command, env: spec.env, cwd: spec.cwd, cols: body.cols, rows: body.rows, kind: 'install', label: spec.label,
            onExit: code => { if (!code && owner && owner.onAuthChanged) { try { owner.onAuthChanged(); } catch {} } } });
          return json(res, 200, { cwd: spec.cwd, termId, args: null, command: spec.display, label: spec.label });
        } catch (e) { return json(res, 500, { error: e.message }); }
      }
      if (body.sessionId && !validSessionId(body.sessionId)) return json(res, 400, { error: 'bad session id' });
      // The session's own provider, else the one named, else the default. Sign-in terminals may be
      // for a provider that is still off (signing in is part of setting it up).
      if (body.sessionId) provider = sessionProv(body.sessionId);
      else if (body.provider) provider = providers.list.find(x => x.id === String(body.provider)) || null;
      if (!provider) return json(res, 404, { error: body.sessionId ? 'session not found' : 'no such provider' });
      // kind 'agent' (or none): the provider's interactive CLI itself; any other kind is one of its sign-in commands.
      const agentKind = !body.kind || body.kind === 'agent';
      if (agentKind && !enabledList().includes(provider)) return json(res, 404, { error: `${provider.displayName || provider.id} is not turned on (Settings > Providers)` });
      if (lacks('buildTerminal')) return unsupported();
      if (body.sessionId && activeBySession.has(body.sessionId)) {
        const cur = activeBySession.get(body.sessionId);
        if (String(cur).startsWith('term:')) return json(res, 200, { termId: cur.slice(5), reused: true });
        return json(res, 409, { error: 'session is running a chat turn' });
      }
      if (body.cwd === '__nofolder' && !body.sessionId) body.cwd = makeScratch(scratchRoot);
      const isAgent = agentKind;
      let opts = body;
      if (isAgent) { try { opts = checkRunOptions(provider, body); } catch (e) { return json(res, 400, { error: e.message }); } }
      if (isAgent && store.state.prefs.autoTrust && isDir(body.cwd) && provider.trustFolder) { try { provider.trustFolder(fs.realpathSync(body.cwd)); } catch {} }
      // Only the agent itself gets the built-in tools, not sign-in / sign-out terminals.
      const g = isAgent ? mcpGrant(provider, isDir(body.cwd) ? body.cwd : null, body.sessionId) : { extras: {}, revoke() {} };
      let spec;
      try { spec = await provider.buildTerminal({ kind: isAgent ? null : body.kind, sessionId: body.sessionId, cwd: body.cwd, opts, ...g.extras, ...(isAgent ? { ...noAiCredit(), ...compactAt() } : {}) }); }
      catch (e) { g.revoke(); return json(res, 400, { error: e.message }); }
      withRevoke(spec, g.revoke);
      const cwd = isDir(body.cwd) ? body.cwd : os.homedir();
      let termId;
      try {
        termId = terms.start({ command: spec.command, env: isAgent && ctx.commitGuard ? ctx.commitGuard.env(spec.env, 'agent') : spec.env, cwd, cols: body.cols, rows: body.rows, sessionId: isAgent ? body.sessionId : null, kind: isAgent ? 'agent' : body.kind,
          onExit: () => {
            if (spec.cleanup) spec.cleanup(); if (spec.authChange && provider.onAuthChanged) provider.onAuthChanged();
            // Messages queued while the session was open here go out now that it is free.
            if (isAgent && body.sessionId && !activeBySession.has(body.sessionId)) queue.drain(body.sessionId).catch(() => {});
          } });
      } catch (e) { if (spec.cleanup) spec.cleanup(); return json(res, 500, { error: e.message }); }
      return json(res, 200, { cwd: body.cwd, termId, args: spec.displayArgs });
    }
    if (seg[1] === 'api' && seg[2] === 'term' && seg[3]) {
      const t = terms.get(seg[3]);
      if (!t) return json(res, 404, { error: 'no such terminal' });
      if (req.method === 'GET' && seg[4] === 'stream') return terms.attach(t, req, res);
      if (req.method === 'POST' && seg[4] === 'input') { const b = await readBody(req); terms.input(t, b.data); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && seg[4] === 'resize') { const b = await readBody(req); terms.resize(t, b.cols, b.rows); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && seg[4] === 'kill') { terms.kill(t); return json(res, 200, { ok: true }); }
      if (req.method === 'GET' && seg[4] === 'info') return json(res, 200, { ...terms.info(t), written: terms.output(t).end });
      // "Run in terminal" from a reply: the text printed since a point (escape codes removed), the
      // program in the foreground (the shell again = the command finished) and the byte count.
      if (req.method === 'GET' && seg[4] === 'output') {
        const { buf, end } = terms.output(t), since = Math.max(0, Number(url.searchParams.get('since')) || 0);
        const part = buf.slice(Math.max(0, buf.length - Math.max(0, end - since)));
        const i = terms.info(t);
        return json(res, 200, { text: screenText(part.toString('utf8')), end, process: i.process, pid: i.pid, alive: i.alive });
      }
      if (req.method === 'POST' && seg[4] === 'signal') {
        const b = await readBody(req);
        if (!['SIGINT', 'SIGTERM', 'SIGKILL'].includes(b.signal)) return json(res, 400, { error: 'signal must be SIGINT, SIGTERM or SIGKILL' });
        terms.signal(t, b.signal); return json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'not found' });
  }
  route.agents = agents;
  route.wakes = wakeApi;
  // Sessions in their warm-cache period that auto-compact still has to compact (autocompact.js):
  // for the desktop shell's keep-awake (prefs.keepAwakeWarm), so the compaction is not missed by a
  // machine asleep when the cache runs out.
  route.warmSessions = () => (store.state.prefs.autoCompact !== false ? autoCompact.watching().length : 0);
  return route;
}

module.exports = { lastExchange, createRouter, json, readBody };
