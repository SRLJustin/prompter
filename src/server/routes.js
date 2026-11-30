'use strict';
// HTTP routes: static UI files and the JSON/SSE API the UI talks to.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeScratch } = require('./scratch');
const { ptyBackend } = require('./pty');
const { resolveVendor } = require('./vendor');
const { defaultShell, shellEnv, shellCwd } = require('./shell');

const STATIC = {
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/favicon.ico': ['icon.svg', 'image/svg+xml'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/panes.js': ['panes.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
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
  const { providers, store, runs, terms, activeBySession, dataDir, platformHooks, webRoot, app } = ctx;
  const scratchRoot = path.join(dataDir, 'scratch');
  const P = () => providers.default();

  function openFolder(dir) {
    if (platformHooks && typeof platformHooks.openPath === 'function') return platformHooks.openPath(dir);
    const { spawn } = require('child_process');
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    const p = spawn(opener, [dir], { detached: true, stdio: 'ignore', windowsHide: true });
    p.on('error', () => {});
    p.unref();
  }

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
      if (seg[4] === 'trash') { if (lacks('trashSession')) return unsupported(); const dest = provider.trashSession(h); store.setListFlag('pins', id, false); return json(res, 200, { ok: true, movedTo: dest }); }
      if (seg[4] === 'open-folder') {
        const cwd = provider.sessionMeta(h).cwd;
        if (!cwd || !fs.existsSync(cwd)) return json(res, 404, { error: 'folder not found' });
        await openFolder(cwd); return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'unknown action' });
    }
    if (req.method === 'GET' && p === '/api/prefs') return json(res, 200, store.state.prefs);
    if (req.method === 'POST' && p === '/api/prefs') {
      const b = await readBody(req);
      if (b.autoTrust != null) store.state.prefs.autoTrust = !!b.autoTrust;
      if (b.theme != null) {
        if (!['system', 'dark', 'light'].includes(b.theme)) return json(res, 400, { error: 'theme must be system, dark or light' });
        store.state.prefs.theme = b.theme;
      }
      if (b.cacheWarn != null) {
        if (!['both', 'pct', 'usd', 'off'].includes(b.cacheWarn)) return json(res, 400, { error: 'cacheWarn must be both, pct, usd or off' });
        store.state.prefs.cacheWarn = b.cacheWarn;
      }
      if (b.confirmAboveTokens != null) {
        const n = Number(b.confirmAboveTokens);
        if (!(Number.isFinite(n) && n >= 0 && n <= 1e8)) return json(res, 400, { error: 'token threshold must be 0 or more' });
        store.state.prefs.confirmAboveTokens = Math.round(n);
      }
      if (b.unpinAfterHours != null) {
        const h = Number(b.unpinAfterHours);
        if (!(h >= 0 && h <= 24 * 365)) return json(res, 400, { error: 'hours must be 0 or more' });
        store.state.prefs.unpinAfterHours = h;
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
      return json(res, 200, { ...provider.transcript(h), running: activeBySession.get(id) || null });
    }
    if (req.method === 'POST' && p === '/api/send') {
      const body = await readBody(req);
      if (!body.text || typeof body.text !== 'string') return json(res, 400, { error: 'text required' });
      if (body.sessionId && !provider.isValidSessionId(body.sessionId)) return json(res, 400, { error: 'bad session id' });
      if (body.sessionId && activeBySession.has(body.sessionId)) return json(res, 409, { error: 'session busy (running or open in terminal)' });
      if (body.cwd === '__nofolder' && !body.sessionId) body.cwd = makeScratch(scratchRoot);
      if (body.cwd && !isDir(body.cwd)) return json(res, 400, { error: `folder not found: ${body.cwd}` });
      let spec; try { spec = await provider.buildTurn(body); } catch (e) { return json(res, 400, { error: e.message }); }
      return json(res, 200, { runId: runs.start(provider, body, spec), args: spec.displayArgs });
    }
    if (req.method === 'GET' && seg[1] === 'api' && seg[2] === 'run' && seg[3]) {
      if (!runs.attach(seg[3], req, res)) return json(res, 404, { error: 'no such run' });
      return;
    }
    if (req.method === 'POST' && seg[1] === 'api' && seg[2] === 'stop' && seg[3]) { runs.stop(seg[3]); return json(res, 200, { ok: true }); }

    // terminals
    if (req.method === 'GET' && p === '/api/terms') return json(res, 200, terms.list());
    if (req.method === 'POST' && p === '/api/term') {
      const body = await readBody(req);
      if (body.kind === 'shell') {
        // A plain shell for the terminal pane: provider-independent, never tied to a session.
        const sh = defaultShell();
        const scrub = env => providers.list.reduce((e, pr) => (pr.scrubShellEnv ? pr.scrubShellEnv(e) : e), env);
        const cwd = shellCwd(body.cwd === '__nofolder' ? null : body.cwd);
        try {
          const termId = terms.start({ command: { file: sh.file, args: sh.args }, env: shellEnv(scrub), cwd, cols: body.cols, rows: body.rows, kind: 'shell', label: sh.name });
          return json(res, 200, { cwd, termId, shell: sh.name, args: null });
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
      let spec;
      try { spec = await provider.buildTerminal({ kind: isAgent ? null : body.kind, sessionId: body.sessionId, cwd: body.cwd, opts: body }); }
      catch (e) { return json(res, 400, { error: e.message }); }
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
    }
    json(res, 404, { error: 'not found' });
  };
}

module.exports = { createRouter, json, UNAUTHORIZED_PAGE, SECURITY_HEADERS };
