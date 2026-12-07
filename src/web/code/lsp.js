// Language servers in the Code view: completion, go to definition, find usages, rename,
// diagnostics, formatting and the rest from the servers installed on this computer
// (src/server/code/lsp.js starts them; the editor ships the client, monaco.lsp).
//
// This file is the wire between the two: a message transport over Prompter's IPC, which also
// does what the editor's client leaves out: the project folder in `initialize`, the answers to
// a server's own questions (configuration, workspace folders, progress tokens), keeping each
// server to the languages it is for, and loading the files a server points at (a definition in
// a file that is not open) before the editor needs them.
// Uses helpers from app.js (openStream, postJSON, getJSON, toast) and CodeEditor.
'use strict';

const CodeLsp = (() => {
  const enc = encodeURIComponent;
  const MAX_SYNC_CHARS = 2e6;   // larger files are not sent to a server
  const MAX_PRELOAD = 60;       // files loaded for one answer (find usages across many files)
  const MAX_EDIT_FILES = 2000;  // ... and for one refactoring: every file it changes has to be loaded
  // The editor's language ids that the protocol calls something else, by file extension.
  const LSP_ID = [[/\.tsx$/i, 'typescriptreact'], [/\.jsx$/i, 'javascriptreact'], [/\.(sh|bash|zsh)$/i, 'shellscript'], [/\.mm$/i, 'objective-cpp']];
  const active = new Map(); // server id -> connection
  let servers = [], serversRoot = null, root = null, onChange = () => {};
  const hooks = { ensureModel: async () => {}, status: () => {}, applyEdit: async () => false };
  // The last messages to and from the servers, for looking into a server that misbehaves:
  // CodeLsp.trace() in the developer tools.
  const traced = [];
  const log = (dir, msg) => { traced.push(`${dir} ${JSON.stringify(msg).slice(0, 600)}`); if (traced.length > 300) traced.shift(); };

  const fileUri = p => CodeEditor.monaco.Uri.file(p).toString();
  const folderName = p => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop();

  /** Every file: URI in an answer (locations, links, workspace edits). */
  function urisIn(v, out = new Set(), depth = 0) {
    if (!v || depth > 8 || out.size > 400) return out;
    if (Array.isArray(v)) { for (const x of v) urisIn(x, out, depth + 1); return out; }
    if (typeof v !== 'object') return out;
    for (const [k, x] of Object.entries(v)) {
      if ((k === 'uri' || k === 'targetUri') && typeof x === 'string' && x.startsWith('file:')) out.add(x);
      else if (k === 'changes' && x && typeof x === 'object') { for (const u of Object.keys(x)) if (u.startsWith('file:')) out.add(u); }
      else if (x && typeof x === 'object') urisIn(x, out, depth + 1);
    }
    return out;
  }

  function connect(def, projectRoot) {
    const M = CodeEditor.monaco;
    const langs = new Set(def.languages);
    const conn = { def, root: projectRoot, state: 'starting', error: null, progress: new Map(), client: null, stream: null, sid: null, closed: false, command: '' };
    let listener = null, inbox = [], outbox = [], sending = false, st = { state: 'connecting' };
    const stListeners = new Set();
    const setState = s => { st = s; for (const f of [...stListeners]) { try { f(s); } catch {} } };
    const docs = new Map();    // uri -> accepted (sent to this server)?
    const asked = new Map();   // request id -> method, for our own bookkeeping

    const deliver = msg => { if (listener) { try { listener(msg); } catch (e) { console.error('[lsp]', e); } } else inbox.push(msg); };
    const flush = async () => {
      if (sending || !conn.sid || !outbox.length) return;
      sending = true;
      try { while (outbox.length && !conn.closed) { const msgs = outbox; outbox = []; await postJSON('/api/code/lsp/send', { sid: conn.sid, msgs }); } }
      catch (e) { if (!conn.closed) console.warn('[lsp] send failed:', e.message); }
      finally { sending = false; }
    };
    const post = msg => { log('>', msg); outbox.push(msg); flush(); };
    const reply = (id, result) => post({ jsonrpc: '2.0', id, result });
    // Requests of our own (file renames), next to the editor client's: their answers come back here.
    const mine = new Map(); let mineSeq = 0;
    conn.request = (method, params, ms = 8000) => new Promise(resolve => {
      if (conn.closed || conn.state !== 'running') return resolve(null);
      const id = `prompter-${++mineSeq}`, p = JSON.parse(JSON.stringify(params || {}));
      mapUris(p, proper);
      const t = setTimeout(() => { mine.delete(id); resolve(null); }, ms);
      mine.set(id, r => { clearTimeout(t); resolve(r); });
      post({ jsonrpc: '2.0', id, method, params: p });
    });
    conn.notify = (method, params) => { if (conn.closed) return; const p = JSON.parse(JSON.stringify(params || {})); mapUris(p, proper); post({ jsonrpc: '2.0', method, params: p }); };

    // ---- file addresses
    // The editor's client names a document in lower case when it opens it and as written when it
    // asks about it, and never escapes the path. A server takes those for different files, so on
    // the way out every address becomes the model's proper one, and on the way in the form the
    // client looks its models up by.
    let byLower = new Map();
    function proper(u) {
      const k = u.toLowerCase();
      if (!byLower.has(k)) { byLower = new Map(); for (const m of M.editor.getModels()) byLower.set(m.uri.toString(true).toLowerCase(), m.uri.toString()); }
      return byLower.get(k) || u;
    }
    function mapUris(v, f, depth = 0) {
      if (!v || typeof v !== 'object' || depth > 8) return;
      if (Array.isArray(v)) { for (const x of v) mapUris(x, f, depth + 1); return; }
      for (const k of Object.keys(v)) {
        const x = v[k];
        if ((k === 'uri' || k === 'targetUri' || k === 'oldUri' || k === 'newUri') && typeof x === 'string' && x.startsWith('file:')) v[k] = f(x);
        else if (k === 'changes' && x && typeof x === 'object' && !Array.isArray(x)) { for (const u of Object.keys(x)) { const n = f(u); if (n !== u) { x[n] = x[u]; delete x[u]; } } }
        else if (x && typeof x === 'object') mapUris(x, f, depth + 1);
      }
    }
    const inForm = u => { try { return M.Uri.parse(u).toString(true); } catch { return u; } };

    // ---- client -> server
    function outgoing(msg) {
      const p = msg.params, td = p && p.textDocument;
      if (p && msg.method !== 'initialize') mapUris(p, proper);
      if (msg.method === 'initialize') {
        p.processId = null; p.rootUri = fileUri(projectRoot); p.rootPath = projectRoot;
        p.workspaceFolders = [{ uri: fileUri(projectRoot), name: folderName(projectRoot) }];
        p.clientInfo = { name: 'Prompter', version: (typeof APP !== 'undefined' && APP && APP.version) || '' };
        p.capabilities = p.capabilities || {};
        p.capabilities.workspace = { ...(p.capabilities.workspace || {}), workspaceFolders: true, configuration: true, applyEdit: true,
          workspaceEdit: { documentChanges: true, resourceOperations: ['create', 'rename', 'delete'] }, fileOperations: { willRename: true, didRename: true } };
        p.capabilities.window = { ...(p.capabilities.window || {}), workDoneProgress: true };
      } else if (msg.method === 'textDocument/didOpen') {
        const ok = td.uri.startsWith('file:') && langs.has(td.languageId) && String(td.text || '').length <= MAX_SYNC_CHARS;
        docs.set(td.uri, ok);
        if (!ok) return;
        const alias = LSP_ID.find(([re]) => re.test(td.uri)); if (alias) td.languageId = alias[1];
      } else if (td && typeof td.uri === 'string' && docs.get(td.uri) !== true) {
        // A document this server was never given: nothing to tell it, and nothing it can answer.
        if (msg.method === 'textDocument/didClose') docs.delete(td.uri);
        if (msg.id != null) setTimeout(() => deliver({ jsonrpc: '2.0', id: msg.id, result: null }), 0);
        return;
      } else if (msg.method === 'textDocument/didClose') docs.delete(td.uri);
      if (msg.id != null && msg.method) asked.set(msg.id, msg.method);
      post(msg);
    }

    // ---- server -> client
    async function incoming(msg) {
      log('<', msg);
      mapUris(msg.method ? msg.params : msg.result, inForm);
      if (!msg.method && typeof msg.id === 'string' && mine.has(msg.id)) { const f = mine.get(msg.id); mine.delete(msg.id); f(msg.error ? null : msg.result); return; }
      if (msg.method && msg.id != null) {
        // The server asks. The editor's client answers what it knows; these it does not.
        if (msg.method === 'workspace/configuration') return reply(msg.id, ((msg.params && msg.params.items) || []).map(() => null));
        if (msg.method === 'window/workDoneProgress/create') return reply(msg.id, null);
        if (msg.method === 'workspace/workspaceFolders') return reply(msg.id, [{ uri: fileUri(projectRoot), name: folderName(projectRoot) }]);
        if (msg.method === 'window/showMessageRequest') return reply(msg.id, null);
        // A refactoring the server worked out (extract, move to a file...): applied to every file it names.
        if (msg.method === 'workspace/applyEdit') {
          let applied = false; try { applied = !!(await hooks.applyEdit(msg.params.edit, msg.params.label || '')); } catch (e) { console.error('[lsp]', e); }
          return reply(msg.id, { applied });
        }
        if (msg.method === 'workspace/semanticTokens/refresh' || msg.method === 'workspace/inlayHint/refresh' || msg.method === 'workspace/codeLens/refresh' || msg.method === 'workspace/diagnostic/refresh') { /* the client decides */ }
      } else if (msg.method === '$/progress') {
        const v = msg.params && msg.params.value, tok = msg.params && msg.params.token;
        if (v && v.kind === 'end') conn.progress.delete(tok);
        else if (v) conn.progress.set(tok, { ...(conn.progress.get(tok) || {}), ...(v.title ? { title: v.title } : {}), message: v.message || '', percentage: v.percentage });
        hooks.status();
      } else if (msg.method === 'window/showMessage') {
        const p = msg.params || {};
        if (p.type === 1) toast(`${def.name}: ${String(p.message).slice(0, 300)}`, { ms: 6000 }); else console.info('[lsp]', def.id, p.message);
      } else if (msg.method === 'window/logMessage') {
        console.debug('[lsp]', def.id, msg.params && msg.params.message);
      } else if (!msg.method && msg.id != null) {
        const method = asked.get(msg.id); asked.delete(msg.id);
        if (method === 'initialize' && msg.error) { conn.exit = { error: String(msg.error.message || 'could not start').split('\n')[0].slice(0, 200) }; setTimeout(() => { try { s.close(); } catch {} s.onerror && s.onerror(); }, 0); }
        if (method === 'initialize' && msg.result) { conn.state = 'running'; conn.caps = msg.result.capabilities || {}; conn.serverInfo = msg.result.serverInfo || null; hooks.status(); onChange(); }
        // Files the answer points at are loaded first: the editor can only show (peek, rename
        // preview, jump into) files it has a model for.
        if (msg.result && method && /definition|declaration|implementation|references|rename|typeDefinition|codeAction|hierarchy|symbol/i.test(method)) {
          const need = [...urisIn(msg.result)].filter(u => !M.editor.getModel(M.Uri.parse(u))).slice(0, /rename|codeAction/i.test(method) ? MAX_EDIT_FILES : MAX_PRELOAD);
          if (need.length) await Promise.all(need.map(u => hooks.ensureModel(M.Uri.parse(u)).catch(() => {})));
        }
      }
      deliver(msg);
    }

    const transport = {
      state: { get value() { return st; }, get onChange() { return f => { stListeners.add(f); return { dispose() { stListeners.delete(f); } }; }; } },
      send(msg) { try { outgoing(JSON.parse(JSON.stringify(msg))); } catch (e) { console.error('[lsp]', e); } return Promise.resolve(); },
      setListener(l) { listener = l; if (l) { const q = inbox; inbox = []; for (const m of q) deliver(m); } },
      toString() { return `prompter-lsp:${def.id}`; },
    };

    // Messages are handled one at a time, in order (loading files for an answer must not let a
    // later message overtake it).
    let chain = Promise.resolve();
    const s = conn.stream = openStream(`/api/code/lsp/open?root=${enc(projectRoot)}&id=${enc(def.id)}`);
    s.onmessage = e => {
      let ev; try { ev = JSON.parse(e.data); } catch { return; }
      if (ev.sid) { conn.sid = ev.sid; conn.command = ev.command; conn.init = ev.init || null;
        // (`initialize` is already waiting to go out: the server's own options are added to it here.)
        if (conn.init) for (const m of outbox) if (m.method === 'initialize') m.params.initializationOptions = { ...(m.params.initializationOptions || {}), ...conn.init }; setState({ state: 'open' }); flush(); }
      else if (ev.msg) chain = chain.then(() => incoming(ev.msg)).catch(err => console.error('[lsp]', err));
      else if (ev.exit) { conn.exit = ev; }
    };
    s.onerror = () => {
      if (conn.closed) return;
      const was = conn.state;
      conn.state = 'stopped'; conn.closed = true;
      conn.error = conn.exit ? (conn.exit.error || (was === 'starting' ? `ended while starting${conn.exit.stderr ? ': ' + conn.exit.stderr.split('\n').pop() : ''}` : `ended (exit code ${conn.exit.code})`)) : 'could not be started';
      setState({ state: 'closed', error: undefined });
      dispose(); active.delete(def.id);
      hooks.status(); onChange();
    };

    // The editor's client. Its features are kept so they can be taken down again.
    class Client extends M.lsp.MonacoLspClient { createFeatures() { const d = super.createFeatures(); this.prompterFeatures = d; return d; } }
    function dispose() {
      const c = conn.client; conn.client = null;
      if (c) { try { c.prompterFeatures && c.prompterFeatures.dispose(); } catch {} try { c._bridge && c._bridge.dispose && c._bridge.dispose(); } catch {} }
      // Diagnostics of a server that is gone would stay forever.
      try { for (const m of M.editor.getModels()) for (const owner of new Set(M.editor.getModelMarkers({ resource: m.uri }).map(x => x.owner))) if (/lsp/i.test(owner)) M.editor.setModelMarkers(m, owner, []); } catch {}
    }
    try { conn.client = new Client(transport); }
    catch (e) { conn.state = 'stopped'; conn.error = e.message; s.close(); return conn; }
    conn.close = () => { if (conn.closed) return; conn.closed = true; conn.state = 'stopped'; setState({ state: 'closed', error: undefined }); try { s.close(); } catch {} dispose(); };
    return conn;
  }

  // The editor's own JavaScript/TypeScript service steps back while a real server is running,
  // so nothing is listed twice.
  function builtinTs(on) {
    const ts = CodeEditor.monaco && CodeEditor.monaco.typescript; if (!ts) return;
    const mode = { completionItems: on, hovers: on, documentSymbols: on, definitions: on, references: on, documentHighlights: on, rename: on, diagnostics: on, documentRangeFormattingEdits: on, signatureHelp: on, onTypeFormattingEdits: on, codeActions: on, inlayHints: on };
    try { ts.javascriptDefaults.setModeConfiguration(mode); ts.typescriptDefaults.setModeConfiguration(mode); } catch {}
    // What it had already reported would stay next to the server's own.
    if (!on) { const M = CodeEditor.monaco; try { for (const m of M.editor.getModels()) for (const owner of ['javascript', 'typescript']) M.editor.setModelMarkers(m, owner, []); } catch {} }
  }

  async function loadServers(projectRoot, force) {
    if (!force && serversRoot === projectRoot && servers.length) return servers;
    try { servers = (await getJSON(`/api/code/lsp/servers?root=${enc(projectRoot || '')}`)).servers; serversRoot = projectRoot; } catch { servers = []; }
    return servers;
  }
  /**
   * Make the running servers match the project and the languages of the open files: starts what
   * is needed and found, stops everything of another project.
   */
  async function sync(projectRoot, languages) {
    if (!CodeEditor.monaco || !CodeEditor.monaco.lsp) return;
    if (!CodeEditor.settings.languageServers || !projectRoot) { stopAll(); return; }
    if (root !== projectRoot) { stopAll(); root = projectRoot; }
    await loadServers(projectRoot);
    if (root !== projectRoot) return;
    for (const def of servers) {
      if (active.has(def.id) || def.off || !def.found || !def.languages.some(l => languages.has(l))) continue;
      const c = connect(def, projectRoot);
      active.set(def.id, c);
      if (def.id === 'typescript') builtinTs(false);
    }
    hooks.status(); onChange();
  }
  function stop(id) { const c = active.get(id); if (!c) return; active.delete(id); c.close && c.close(); if (id === 'typescript') builtinTs(true); hooks.status(); onChange(); }
  function stopAll() { for (const id of [...active.keys()]) stop(id); root = null; }
  async function restart(id, languages) { stop(id); await loadServers(root || serversRoot, true); if (serversRoot) await sync(serversRoot, languages); }

  // ---- files renamed or moved: the servers say which imports and references to rewrite
  const fileOps = (c, kind) => c.state === 'running' && c.caps && c.caps.workspace && c.caps.workspace.fileOperations && c.caps.workspace.fileOperations[kind];
  /** The edits that keep references right when files are renamed: [{ from, to }] paths. One WorkspaceEdit per server that answers. */
  async function willRename(moves) {
    const M = CodeEditor.monaco; if (!M) return [];
    const files = moves.map(m => ({ oldUri: M.Uri.file(m.from).toString(), newUri: M.Uri.file(m.to).toString() }));
    const out = await Promise.all([...active.values()].filter(c => fileOps(c, 'willRename')).map(c => c.request('workspace/willRenameFiles', { files })));
    return out.filter(Boolean);
  }
  function didRename(moves) {
    const M = CodeEditor.monaco; if (!M) return;
    const files = moves.map(m => ({ oldUri: M.Uri.file(m.from).toString(), newUri: M.Uri.file(m.to).toString() }));
    for (const c of active.values()) if (fileOps(c, 'didRename')) c.notify('workspace/didRenameFiles', { files });
  }
  /** Can a running server keep references right when a file moves? */
  const canRename = () => [...active.values()].some(c => fileOps(c, 'willRename'));

  /** What the status bar says: the server for a language and what it is doing. */
  function statusFor(language) {
    const def = servers.find(s => s.languages.includes(language));
    if (!def) return null;
    const c = active.get(def.id);
    const busy = c ? [...c.progress.values()].pop() : null;
    return { def, state: c ? c.state : def.off ? 'off' : def.found ? 'idle' : 'missing', error: c ? c.error : null, busy: busy ? [busy.title, busy.message, busy.percentage != null ? Math.round(busy.percentage) + '%' : ''].filter(Boolean).join(' ') : '' };
  }

  return {
    sync, stop, stopAll, restart, loadServers, statusFor, urisIn, willRename, didRename, canRename, trace: () => traced.slice(),
    servers: () => servers, active: () => [...active.values()],
    configure(o) { Object.assign(hooks, o.hooks || {}); if (o.onChange) onChange = o.onChange; },
  };
})();
