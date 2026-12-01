'use strict';
// HTTP routes: static UI files and the JSON/SSE API the UI talks to.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeScratch } = require('./scratch');
const { ptyBackend } = require('./pty');
const { resolveVendor } = require('./vendor');
const { defaultShell, shellCwd } = require('./shell');
const files = require('./files');
const { createGitService } = require('./git/service');
const { createGitRoutes } = require('./git/routes');
const { THEMES, MODES } = require('../web/theme');

const STATIC = {
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/favicon.ico': ['icon.svg', 'image/svg+xml'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/panes.js': ['panes.js', 'text/javascript; charset=utf-8'],
  '/resize.js': ['resize.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/updates.js': ['updates.js', 'text/javascript; charset=utf-8'],
  '/helpers.js': ['helpers.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/themes.css': ['themes.css', 'text/css; charset=utf-8'],
  '/git.js': ['git.js', 'text/javascript; charset=utf-8'],
  '/git.css': ['git.css', 'text/css; charset=utf-8'],
  // Context menus: the core and one file per surface family (src/web/contextmenu/).
  ...Object.fromEntries(['menu', 'actions', 'sidebar', 'thread', 'composer', 'panes'].map(n => [`/contextmenu/${n}.js`, [`contextmenu/${n}.js`, 'text/javascript; charset=utf-8']])),
};
const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };
// Everything the UI needs is served from this origin (libraries come from /vendor). Inline
// style attributes are used by the UI's templates; inline scripts are not allowed. Remote
// images in replies are blocked so viewing a transcript can't ping third-party servers.
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "font-src 'self' data:", "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
].join('; ');

// Working folders from the UI must be absolute paths to existing directories (a relative path
// would resolve against wherever Prompter happened to start).
function isDir(p) { try { return typeof p === 'string' && path.isAbsolute(p) && fs.statSync(p).isDirectory(); } catch { return false; } }
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', ...SECURITY_HEADERS }); res.end(JSON.stringify(obj)); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 5e6) { reject(new Error('request body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const UNAUTHORIZED_PAGE = `<!doctype html><meta charset="utf-8"><title>Prompter</title>
<body style="font:15px system-ui;padding:40px;max-width:560px;margin:auto">
<h2>Prompter</h2><p>This page needs the link Prompter printed when it started (it includes a one-time token).
Open that link, or restart Prompter.</p></body>`;

function createRouter(ctx) {
  const { providers, store, runs, terms, activeBySession, dataDir, platformHooks, webRoot, app, mcp } = ctx;
  const scratchRoot = path.join(dataDir, 'scratch');
  const P = () => providers.default();
  const gitRoute = createGitRoutes({ git: ctx.git || createGitService({ dataDir }), json, readBody });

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
    if (mode === 'editor' && await files.openInEditor(abs, line, col, store.state.prefs.editorCommand)) return { ok: true, mode: 'editor' };
    if (files.isExecutable(abs, st)) { await reveal(); return { ok: true, mode: 'reveal', reason: 'executable files are never opened, only shown in their folder' }; }
    if (st.isDirectory()) { await openFolder(abs); return { ok: true, mode: 'default' }; }
    await (hooks.openFile ? hooks.openFile(abs) : files.native.open(abs));
    return { ok: true, mode: 'default' };
  }
  function specialPath(name) {
    const pp = P().paths ? P().paths() : {};
    if (name === 'trash') { const t = path.join(dataDir, 'trash'); fs.mkdirSync(t, { recursive: true }); return t; }
    if (name === 'dataDir') return dataDir;
    if (name === 'settings') return pp.settingsFile || null;
    if (name === 'settingsBackup') return pp.settingsBackup || null;
    return null;
  }

  // Built-in MCP server (docs/MCP.md): a per-process grant for providers that can take it, unless
  // the user turned it off. Returns the extras for buildTurn / buildTerminal and a revoke().
  function mcpGrant(provider, cwd, sessionId) {
    if (!mcp || !provider.capabilities || !provider.capabilities.mcp || store.state.prefs.mcpServer === false) return { extras: {}, revoke() {} };
    const g = mcp.grant({ cwd: cwd || os.homedir(), sessionId: sessionId || null });
    return { extras: { mcpServers: g.servers }, revoke: g.revoke };
  }
  const withRevoke = (spec, revoke) => { const prev = spec.cleanup; spec.cleanup = () => { revoke(); if (prev) prev(); }; return spec; };

  function appInfo() {
    return {
      app: { name: app.name, version: app.version, desktop: !!(platformHooks && platformHooks.desktop) },
      platform: process.platform,
      paths: { home: os.homedir(), sep: path.sep, dataDir, scratchRoot, state: store.file, trash: path.join(dataDir, 'trash') },
      terminal: { backend: ptyBackend(), shell: ptyBackend() ? defaultShell().name : null },
      providers: providers.list.map(p => ({ id: p.id, displayName: p.displayName, assistantName: p.assistantName, cliName: p.cliName, capabilities: p.capabilities, paths: p.paths ? p.paths() : {} })),
      defaultProvider: P().id,
    };
  }

  return async function route(req, res, url) {
    const p = url.pathname;
    const seg = p.split('/');
    const provider = P();
    // Optional provider members (docs/PROVIDERS.md): answer 501 instead of crashing with a 500
    // when the active provider doesn't implement one.
    const lacks = (...names) => names.some(n => typeof provider[n] !== 'function');
    const unsupported = () => json(res, 501, { error: `not supported by ${provider.displayName || provider.id}` });

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Security-Policy': CSP, ...SECURITY_HEADERS });
      return fs.createReadStream(path.join(webRoot, 'index.html')).pipe(res);
    }
    if (req.method === 'GET' && p.startsWith('/vendor/')) {
      const v = resolveVendor(p);
      if (!v) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': v.type, 'Cache-Control': 'max-age=86400', ...SECURITY_HEADERS });
      return fs.createReadStream(v.file).pipe(res);
    }
    if (req.method === 'GET' && STATIC[p]) {
      res.writeHead(200, { 'Content-Type': STATIC[p][1], 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
      return fs.createReadStream(path.join(webRoot, STATIC[p][0])).pipe(res);
    }
    if (p.startsWith('/api/git/') && await gitRoute(req, res, url)) return;
    if (req.method === 'GET' && p === '/api/app') return json(res, 200, appInfo());
    if (req.method === 'GET' && p === '/api/provider/detect') return json(res, 200, await provider.detect());
    if (req.method === 'GET' && p === '/api/commands') return json(res, 200, runs.commands());
    if (req.method === 'GET' && p === '/api/catalog') return lacks('catalog') ? unsupported() : json(res, 200, await provider.catalog(url.searchParams.has('refresh')));
    if (req.method === 'GET' && p === '/api/flags') return lacks('flags') ? unsupported() : json(res, 200, (await provider.flags()).filter(f => !f.blocked));
    if (req.method === 'GET' && p === '/api/models') return lacks('listModels') ? unsupported() : json(res, 200, await provider.listModels({ recheck: url.searchParams.has('recheck'), probe: url.searchParams.has('probe') || url.searchParams.has('recheck') }));
    if (req.method === 'POST' && p === '/api/models/mark') {
      // A reply failed because the model isn't available: remember it so the UI falls back next time.
      if (lacks('isValidModel', 'markModelUnavailable')) return unsupported();
      const b = await readBody(req);
      const id = String(b.id || '');
      if (!provider.isValidModel(id)) return json(res, 400, { error: 'bad model' });
      provider.markModelUnavailable(id, b.error);
      return json(res, 200, { ok: true });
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
        if (lacks('saveSettings')) return unsupported();
        let obj; try { obj = JSON.parse(b.text); } catch (e) { return json(res, 400, { error: 'Invalid JSON: ' + e.message }); }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return json(res, 400, { error: 'settings must be a JSON object' });
        return json(res, 200, { text: provider.saveSettings(obj) });
      }
      if (b.set && typeof b.set === 'object') {
        if (lacks('setSettingKeys')) return unsupported();
        try { return json(res, 200, { text: provider.setSettingKeys(b.set) }); }
        catch (e) { return json(res, 400, { error: e instanceof SyntaxError ? 'settings.json is not valid JSON; fix it in the editor first' : e.message }); }
      }
      return json(res, 400, { error: 'nothing to save' });
    }
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'session' && seg[3] && seg[4]) {
      const id = seg[3];
      if (!provider.isValidSessionId(id)) return json(res, 400, { error: 'bad id' });
      const body = await readBody(req);
      if (seg[4] === 'restore') {
        if (lacks('restoreSession')) return unsupported();
        const t = (store.state.trash || {})[id];
        if (!t) return json(res, 404, { error: 'nothing to restore' });
        try { provider.restoreSession(id, t.from, t.to); } catch (e) { return json(res, 409, { error: e.message }); }
        store.forgetTrash(id);
        return json(res, 200, { ok: true });
      }
      if (seg[4] === 'pin') { store.setListFlag('pins', id, body.on !== false); return json(res, 200, { ok: true }); }
      if (seg[4] === 'archive') { store.setListFlag('archived', id, body.on !== false); if (body.on !== false) store.setListFlag('pins', id, false); return json(res, 200, { ok: true }); }
      const h = provider.findSession(id);
      if (!h) return json(res, 404, { error: 'not found' });
      if (activeBySession.has(id)) return json(res, 409, { error: 'session is busy' });
      if (seg[4] === 'rename') {
        if (lacks('renameSession')) return unsupported();
        const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!title) return json(res, 400, { error: 'title required' });
        provider.renameSession(h, id, title); return json(res, 200, { ok: true });
      }
      if (seg[4] === 'trash') {
        if (lacks('trashSession')) return unsupported();
        const from = provider.sessionFile ? provider.sessionFile(h) : null;
        const dest = provider.trashSession(h);
        store.setListFlag('pins', id, false);
        if (from && dest) store.rememberTrash(id, dest, from);
        return json(res, 200, { ok: true, movedTo: dest, restorable: !!(from && dest && provider.restoreSession) });
      }
      if (seg[4] === 'fork') {
        if (lacks('forkSession')) return unsupported();
        if (body.atUuid != null && (typeof body.atUuid !== 'string' || !/^[\w-]{1,100}$/.test(body.atUuid))) return json(res, 400, { error: 'bad message id' });
        const title = body.title == null ? null : String(body.title).slice(0, 200);
        try { return json(res, 200, { ok: true, sessionId: provider.forkSession(h, { atUuid: body.atUuid || null, title }).sessionId, cwd: provider.sessionMeta(h).cwd || null }); }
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
      const ACTIONS = ['pin', 'unpin', 'archive', 'unarchive', 'trash', 'restore'];
      if (!ACTIONS.includes(b.action)) return json(res, 400, { error: 'unknown action' });
      if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > 500) return json(res, 400, { error: 'ids must be a list of 1 to 500 session ids' });
      const results = [];
      for (const raw of b.ids) {
        const id = String(raw);
        if (!provider.isValidSessionId(id)) { results.push({ id, error: 'bad id' }); continue; }
        try {
          if (b.action === 'pin' || b.action === 'unpin') store.setListFlag('pins', id, b.action === 'pin');
          else if (b.action === 'archive' || b.action === 'unarchive') { store.setListFlag('archived', id, b.action === 'archive'); if (b.action === 'archive') store.setListFlag('pins', id, false); }
          else if (b.action === 'restore') {
            if (lacks('restoreSession')) throw new Error('not supported');
            const t = (store.state.trash || {})[id]; if (!t) throw new Error('nothing to restore');
            provider.restoreSession(id, t.from, t.to); store.forgetTrash(id);
          } else {
            if (lacks('trashSession')) throw new Error('not supported');
            if (activeBySession.has(id)) throw new Error('session is busy');
            const h = provider.findSession(id); if (!h) throw new Error('not found');
            const from = provider.sessionFile ? provider.sessionFile(h) : null;
            const dest = provider.trashSession(h); store.setListFlag('pins', id, false);
            if (from && dest) store.rememberTrash(id, dest, from);
          }
          results.push({ id, ok: true });
        } catch (e) { results.push({ id, error: e.message }); }
      }
      return json(res, 200, { results, ok: results.filter(r => r.ok).length });
    }
    if (req.method === 'POST' && p === '/api/open') {
      const b = await readBody(req);
      const mode = b.mode || 'default';
      if (!['default', 'reveal', 'editor'].includes(mode)) return json(res, 400, { error: 'mode must be default, reveal or editor' });
      let abs = null;
      if (b.special != null) {
        if (!['trash', 'settings', 'settingsBackup', 'dataDir'].includes(b.special)) return json(res, 400, { error: 'unknown special path' });
        abs = specialPath(b.special);
      } else abs = files.resolveUserPath(String(b.path || ''), b.cwd);
      if (!abs) return json(res, 400, { error: 'path must be absolute, ~/..., or relative to a session folder' });
      const line = Number.isInteger(b.line) && b.line > 0 ? b.line : null, col = Number.isInteger(b.col) && b.col > 0 ? b.col : null;
      try { return json(res, 200, await openTarget(abs, mode, line, col)); }
      catch (e) { return json(res, e.status || 500, { error: e.message }); }
    }
    if (req.method === 'POST' && p === '/api/paths/stat') {
      const b = await readBody(req);
      if (!Array.isArray(b.paths) || b.paths.length > 200) return json(res, 400, { error: 'paths must be a list of at most 200' });
      return json(res, 200, files.statPaths(typeof b.cwd === 'string' ? b.cwd : null, b.paths.map(x => String(x).slice(0, 4096))));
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
      if (b.editorCommand != null) {
        const v = String(b.editorCommand).trim();
        if (v.length > 500 || /[\r\n\0]/.test(v)) return json(res, 400, { error: 'editor command must be one line' });
        if (v && !v.includes('{path}')) return json(res, 400, { error: 'editor command must contain {path}' });
        store.state.prefs.editorCommand = v;
      }
      if (b.searchEngineUrl != null) {
        const v = String(b.searchEngineUrl).trim();
        let ok = false; try { ok = /^https?:$/.test(new URL(v).protocol); } catch {}
        if (!ok || v.length > 500) return json(res, 400, { error: 'search engine must be an http(s) URL' });
        store.state.prefs.searchEngineUrl = v;
      }
      if (b.showDevItems != null) store.state.prefs.showDevItems = !!b.showDevItems;
      if (b.mcpServer != null) store.state.prefs.mcpServer = !!b.mcpServer;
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
      if (b.rightSidebar != null) {
        if (!['last', 'show', 'hide'].includes(b.rightSidebar)) return json(res, 400, { error: 'rightSidebar must be last, show or hide' });
        store.state.prefs.rightSidebar = b.rightSidebar;
      }
      store.save();
      return json(res, 200, store.state.prefs);
    }
    if (req.method === 'GET' && p === '/api/limits') return json(res, 200, { rateLimit: store.state.rateLimit });
    if (req.method === 'GET' && p === '/api/plan') return lacks('plan') ? unsupported() : json(res, 200, await provider.plan(url.searchParams.has('refresh')));
    if (req.method === 'GET' && p === '/api/auth') return lacks('authStatus') ? unsupported() : json(res, 200, await provider.authStatus());
    if (req.method === 'GET' && p === '/api/prompts') return lacks('capturedPrompts') ? unsupported() : json(res, 200, provider.capturedPrompts());
    if (req.method === 'GET' && p === '/api/sessions') {
      const list = provider.listSessions(Number(url.searchParams.get('limit') || 400));
      store.expirePins(list);
      const pins = new Set(store.state.pins), arch = new Set(store.state.archived);
      for (const s of list) { s.running = activeBySession.get(s.id) || null; s.pinned = pins.has(s.id); s.archived = arch.has(s.id); s.provider = provider.id; }
      return json(res, 200, list);
    }
    if (req.method === 'GET' && seg[1] === 'api' && seg[2] === 'session' && seg[3]) {
      const id = seg[3];
      if (!provider.isValidSessionId(id)) return json(res, 400, { error: 'bad id' });
      const h = provider.findSession(id);
      if (!h) return json(res, 404, { error: 'not found' });
      if (seg[4] === 'prompt') return lacks('sessionPrompt') ? unsupported() : json(res, 200, provider.sessionPrompt(h));
      if (seg[4] === 'usage') {
        if (lacks('sessionUsage')) return unsupported();
        if (activeBySession.has(id)) return json(res, 409, { error: 'session busy' });
        const r = await provider.sessionUsage(h, id, { refresh: url.searchParams.has('refresh') });
        if (r.rateLimit) { store.state.rateLimit = { ...r.rateLimit, at: Date.now() }; store.save(); }
        return json(res, 200, r.data);
      }
      if (seg[4] === 'cost') return lacks('sessionCost') ? unsupported() : json(res, 200, provider.sessionCost(h));
      if (seg[4] === 'file') return lacks('sessionFile') ? unsupported() : json(res, 200, { path: provider.sessionFile(h) });
      if (seg[4] === 'export') {
        if (lacks('exportSession')) return unsupported();
        const format = url.searchParams.get('format') === 'jsonl' ? 'jsonl' : 'md';
        const x = provider.exportSession(h, format);
        const name = `${id}.${x.ext}`;
        res.writeHead(200, { 'Content-Type': x.type + '; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
        return res.end(x.text);
      }
      return json(res, 200, { ...provider.transcript(h), running: activeBySession.get(id) || null });
    }
    if (req.method === 'POST' && p === '/api/send') {
      const body = await readBody(req);
      if (!body.text || typeof body.text !== 'string') return json(res, 400, { error: 'text required' });
      if (body.sessionId && !provider.isValidSessionId(body.sessionId)) return json(res, 400, { error: 'bad session id' });
      if (body.sessionId && activeBySession.has(body.sessionId)) return json(res, 409, { error: 'session busy (running or open in terminal)' });
      if (body.cwd === '__nofolder' && !body.sessionId) body.cwd = makeScratch(scratchRoot);
      if (body.cwd && !isDir(body.cwd)) return json(res, 400, { error: `folder not found: ${body.cwd}` });
      const g = mcpGrant(provider, body.cwd, body.sessionId);
      let spec; try { spec = await provider.buildTurn(body, g.extras); } catch (e) { g.revoke(); return json(res, 400, { error: e.message }); }
      return json(res, 200, { runId: runs.start(provider, body, withRevoke(spec, g.revoke)), args: spec.displayArgs });
    }
    if (req.method === 'GET' && seg[1] === 'api' && seg[2] === 'run' && seg[3]) {
      if (!runs.attach(seg[3], req, res)) return json(res, 404, { error: 'no such run' });
      return;
    }
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'stop' && seg[3]) { runs.stop(seg[3]); return json(res, 200, { ok: true }); }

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
      if (lacks('buildTerminal')) return unsupported();
      if (body.sessionId && !provider.isValidSessionId(body.sessionId)) return json(res, 400, { error: 'bad session id' });
      if (body.sessionId && activeBySession.has(body.sessionId)) {
        const cur = activeBySession.get(body.sessionId);
        if (String(cur).startsWith('term:')) return json(res, 200, { termId: cur.slice(5), reused: true });
        return json(res, 409, { error: 'session is running a chat turn' });
      }
      if (body.cwd === '__nofolder' && !body.sessionId) body.cwd = makeScratch(scratchRoot);
      const isAgent = !body.kind || body.kind === 'claude' || body.kind === 'agent';
      if (isAgent && store.state.prefs.autoTrust && isDir(body.cwd) && provider.trustFolder) { try { provider.trustFolder(fs.realpathSync(body.cwd)); } catch {} }
      // Only the agent itself gets the built-in tools, not sign-in / sign-out terminals.
      const g = isAgent ? mcpGrant(provider, isDir(body.cwd) ? body.cwd : null, body.sessionId) : { extras: {}, revoke() {} };
      let spec;
      try { spec = await provider.buildTerminal({ kind: isAgent ? null : body.kind, sessionId: body.sessionId, cwd: body.cwd, opts: body, ...g.extras }); }
      catch (e) { g.revoke(); return json(res, 400, { error: e.message }); }
      withRevoke(spec, g.revoke);
      const cwd = isDir(body.cwd) ? body.cwd : os.homedir();
      let termId;
      try {
        termId = terms.start({ command: spec.command, env: spec.env, cwd, cols: body.cols, rows: body.rows, sessionId: isAgent ? body.sessionId : null, kind: body.kind,
          onExit: () => { if (spec.cleanup) spec.cleanup(); if (spec.authChange && provider.onAuthChanged) provider.onAuthChanged(); } });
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
      if (req.method === 'GET' && seg[4] === 'info') return json(res, 200, terms.info(t));
      if (req.method === 'POST' && seg[4] === 'signal') {
        const b = await readBody(req);
        if (!['SIGINT', 'SIGTERM', 'SIGKILL'].includes(b.signal)) return json(res, 400, { error: 'signal must be SIGINT, SIGTERM or SIGKILL' });
        terms.signal(t, b.signal); return json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'not found' });
  };
}

module.exports = { createRouter, json, UNAUTHORIZED_PAGE, SECURITY_HEADERS };
