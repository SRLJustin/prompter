'use strict';
// Prompter desktop app (Electron main process).
//
// Starts Prompter's local server in this process (127.0.0.1, per-launch token), then shows the
// UI in a locked-down window. The server runs the user's own installed agent CLI; nothing here
// touches the CLI's credentials. Also hosts the in-app browser pane (WebContentsViews), while
// terminals run in the server's pseudo-terminals (node-pty).

const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeImage, nativeTheme, safeStorage, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { createBrowserPane, isWebUrl, isLocalDevUrl } = require('./browserPane');
const { createDesktopState } = require('./windowState');
const { buildMenu } = require('./menu');
const { importLoginPath } = require('./loginPath');
const contextMenu = require('./contextMenu');
const { createMcpBridge, smokeMcp } = require('./mcp-bridge');
const { createUpdater } = require('./updater');
const { createTray } = require('./tray');
const { isExecutable } = require('../src/server/files');
const themes = require('../src/web/theme');

const APP_ID = 'com.roe69.prompter';
const ROOT = path.join(__dirname, '..');
const SMOKE = process.argv.includes('--smoke') || process.env.PROMPTER_SMOKE === '1';

let server = null;     // { url, loginUrl, port, close }
let appOrigin = null;  // http://127.0.0.1:<port>
let win = null;
let pane = null;
let appMenus = null;   // native edit menus for the app window (contextMenu.attachAppMenus)
let tray = null;       // status-area icon (electron/tray.js)
let updater = null;    // self-updater (electron/updater, docs/UPDATES.md)
let quitting = false;

// PROMPTER_DATA_DIR moves all app data (state, scratch folders, window state, browser profile)
// elsewhere, e.g. for development or a portable install. Must happen before the instance lock.
if (process.env.PROMPTER_DATA_DIR) app.setPath('userData', path.resolve(process.env.PROMPTER_DATA_DIR));
// A smoke run never touches the real profile.
else if (SMOKE) {
  // Chromium keeps writing to the profile until the process is gone, so a smoke run can't delete
  // its own profile; it reuses one fixed folder and clears it on the next run instead.
  const tmp = path.join(require('os').tmpdir(), 'prompter-smoke');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  app.setPath('userData', tmp);
}

if (require('./squirrel').handleSquirrelEvent(app)) {
  // Windows installer event: shortcuts are being created/removed; the app quits on its own.
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  main();
}

function isAppUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' && (x.hostname === '127.0.0.1' || x.hostname === 'localhost') && Number(x.port) === server.port;
  } catch { return false; }
}

/** IPC must come from Prompter's own page in the main window, nothing else. */
function fromApp(event) {
  return !!(win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame && isAppUrl(event.senderFrame.url));
}

// Windows and macOS take the icon from the app bundle; Linux window managers need it here.
function windowIcon() {
  if (process.platform !== 'linux') return undefined;
  const p = path.join(ROOT, 'build', 'icon.png');
  return fs.existsSync(p) ? p : undefined;
}

function isDirectory(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

// shell.openPath would also *run* a file it is given, so only ever hand it directories.
async function openFolder(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || !isDirectory(dir)) throw new Error('Not a folder');
  const err = await shell.openPath(dir);
  if (err) throw new Error(err);
}

function openExternal(url) {
  if (isWebUrl(url) || /^mailto:/i.test(url)) return shell.openExternal(url);
  return Promise.resolve();
}

function existingAbsolute(p) {
  if (typeof p !== 'string' || p.length > 4096 || !path.isAbsolute(p)) throw new Error('Not an absolute path');
  if (!fs.existsSync(p)) throw new Error('Not found');
  return p;
}
// shell.openPath runs programs too; the same executable guard as the server's /api/open applies.
async function openFile(p) {
  existingAbsolute(p);
  if (isExecutable(p)) throw new Error('Executable files are only shown in their folder, never opened');
  const err = await shell.openPath(p);
  if (err) throw new Error(err);
}
function showItemInFolder(p) { shell.showItemInFolder(existingAbsolute(p)); }

// Inspect element / developer tools: always in development, in packaged builds only when the
// user turned on the developer items preference.
function devAllowed() { return !app.isPackaged || !!(server && server.prefs && server.prefs().showDevItems); }

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/**
 * Where a link clicked in the UI goes: local dev servers, and anything while the browser pane is
 * showing, open in the pane; other links open in the system browser. Ctrl/Cmd/Shift-click
 * always uses the system browser.
 */
function routeLink(url, disposition) {
  if (/^mailto:/i.test(url)) { shell.openExternal(url); return; }
  if (!isWebUrl(url) || isAppUrl(url)) return;
  const forceExternal = disposition === 'background-tab' || disposition === 'new-window';
  if (!forceExternal && pane && (isLocalDevUrl(url) || pane.isOpen())) {
    try { pane.open(url); return; } catch {}
  }
  shell.openExternal(url);
}

async function startServer(state) {
  const { start } = require(path.join(ROOT, 'src', 'server'));
  const opts = {
    host: '127.0.0.1',
    dataDir: app.getPath('userData'),
    // browser: the built-in MCP server's browser tools act on this window's browser pane.
    platformHooks: { desktop: true, openPath: openFolder, openFile, showItemInFolder, browser: createMcpBridge({ getPane: () => pane }).browser },
  };
  // The port is picked at random once, then reused: the UI keeps its preferences in browser
  // storage, which is per origin, so a new port every launch would forget them.
  const saved = Number(state.get('port'));
  let srv;
  if (saved > 1024 && saved < 65536) {
    try { srv = await start({ ...opts, port: saved }); } catch (e) { if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e; }
  }
  if (!srv) srv = await start({ ...opts, port: 0 });
  if (srv.port !== saved) state.set('port', srv.port);
  return srv;
}

function lockDownSession() {
  const ses = session.defaultSession;
  // The app page only needs notifications ("reply finished") and clipboard writes (copy buttons).
  const allowed = new Set(['notifications', 'clipboard-sanitized-write']);
  ses.setPermissionRequestHandler((wc, permission, cb, details) => cb(allowed.has(permission) && isAppUrl(details.requestingUrl || wc.getURL())));
  ses.setPermissionCheckHandler((_wc, permission, origin) => allowed.has(permission) && isAppUrl(origin + '/'));
}

// Paint the window in the UI's own background before the page loads, so there's no flash, and
// give the native title bar (Windows, macOS) the theme's dark or light look. Follows the Theme
// and Mode settings (src/web/theme.js); the page calls setTheme again whenever they change.
// nativeTheme.themeSource also drives the page's prefers-color-scheme, so it stays 'system'
// whenever the Mode is System for a theme with both variants (otherwise System could never flip).
let appearance = null;
function applyAppearance(a) {
  const prefs = (server && server.prefs && server.prefs()) || {};
  const theme = a && Object.hasOwn(themes.THEMES, a.theme) ? a.theme : Object.hasOwn(themes.THEMES, prefs.theme) ? prefs.theme : themes.THEME_DEFAULT;
  const mode = a && themes.MODES.includes(a.mode) ? a.mode : themes.MODES.includes(prefs.mode) ? prefs.mode : themes.MODE_DEFAULT;
  appearance = { theme, mode };
  const both = themes.themeVariants(theme).length > 1;
  nativeTheme.themeSource = 'system';
  const variant = themes.resolveVariant(theme, mode, nativeTheme.shouldUseDarkColors);
  if (!(both && mode === 'system')) nativeTheme.themeSource = variant;
  const bg = themes.themeBackground(theme, variant);
  if (win && !win.isDestroyed()) win.setBackgroundColor(bg);
  return bg;
}
function windowBackground() { return applyAppearance(appearance); }

function createWindow(state) {
  const bounds = state.windowBounds({ width: 1320, height: 860 });
  win = new BrowserWindow({
    ...bounds,
    minWidth: 640,
    minHeight: 440,
    show: false,
    title: 'Prompter',
    backgroundColor: windowBackground(),
    icon: windowIcon(),
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: true,
    },
  });
  if (state.wasMaximized()) win.maximize();
  state.track(win);
  pane = createBrowserPane({ window: win, isAppUrl, prefs: () => (server && server.prefs()) || {}, devAllowed });
  appMenus = contextMenu.attachAppMenus({ win, devAllowed });

  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url, disposition }) => { routeLink(url, disposition); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => { if (!isAppUrl(url)) { e.preventDefault(); routeLink(url, 'foreground-tab'); } });
  wc.on('will-attach-webview', e => e.preventDefault());
  wc.on('render-process-gone', (_e, d) => { if (d.reason !== 'clean-exit' && !quitting) setTimeout(() => { if (win && !win.isDestroyed()) wc.loadURL(server.loginUrl); }, 500); });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { if (pane) pane.destroy(); pane = null; win = null; });

  // The one-time login URL trades the launch token for an HttpOnly cookie, then redirects to /.
  wc.loadURL(server.loginUrl);
}

function registerIpc() {
  const guard = fn => async (event, ...args) => {
    if (!fromApp(event)) throw new Error('forbidden');
    return fn(...args);
  };
  ipcMain.handle('prompter:app-info', guard(() => ({
    name: app.getName(), version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome,
    platform: process.platform, arch: process.arch, dataDir: app.getPath('userData'), devTools: devAllowed(),
  })));
  ipcMain.handle('prompter:theme', guard(a => { applyAppearance(a && typeof a === 'object' ? { theme: String(a.theme || ''), mode: String(a.mode || '') } : null); }));
  ipcMain.handle('prompter:open-folder', guard(dir => openFolder(dir)));
  ipcMain.handle('prompter:open-external', guard(url => openExternal(String(url))));
  ipcMain.handle('prompter:browser', guard((op, a, b) => {
    if (!pane) throw new Error('no window');
    return pane.handle(String(op), a, b);
  }));
  // Context menus (see contextMenu.js): native popups for menus over the browser pane, and the
  // extras an editable field adds to its native edit menu.
  ipcMain.handle('prompter:menu-popup', guard((items, pos) => (win ? contextMenu.popup(win, items, pos) : null)));
  ipcMain.handle('prompter:menu-extras', guard((fieldId, items) => { if (appMenus) appMenus.setExtras(fieldId, items); }));
  ipcMain.handle('prompter:inspect', guard((x, y) => {
    if (!devAllowed() || !win) throw new Error('developer tools are off');
    const z = win.webContents.getZoomFactor() || 1;
    win.webContents.inspectElement(Math.round(Number(x) * z) || 0, Math.round(Number(y) * z) || 0);
  }));
  ipcMain.handle('prompter:clipboard', guard((op, a) => {
    const str = v => { const t = String(v == null ? '' : v); if (t.length > 20e6) throw new Error('too large'); return t; };
    switch (op) {
      case 'readText': return clipboard.readText();
      case 'writeText': clipboard.writeText(str(a)); return;
      case 'write': clipboard.write({ text: str(a && a.text), html: str(a && a.html) }); return;
      case 'writeImage': {
        const u = str(a);
        if (!/^data:image\/(png|jpeg|gif|webp);base64,/.test(u)) throw new Error('not an image');
        const img = nativeImage.createFromDataURL(u);
        if (img.isEmpty()) throw new Error('not an image');
        clipboard.writeImage(img); return;
      }
      default: throw new Error('unknown clipboard op');
    }
  }));
  ipcMain.handle('prompter:shell', guard((op, a) => {
    if (op === 'openExternal') return openExternal(String(a));
    if (op === 'openPath') return openFile(a);
    if (op === 'showItemInFolder') return showItemInFolder(a);
    throw new Error('unknown shell op');
  }));
  ipcMain.handle('prompter:dialog', guard(async (op, o) => {
    o = o && typeof o === 'object' ? o : {};
    const defaultPath = typeof o.defaultPath === 'string' && o.defaultPath.length < 4096 ? o.defaultPath : undefined;
    if (op === 'openFile' || op === 'openFolder') {
      const props = op === 'openFolder' ? ['openDirectory'] : ['openFile'];
      if (o.multi) props.push('multiSelections');
      const r = await dialog.showOpenDialog(win, { defaultPath, properties: props });
      return r.canceled ? [] : r.filePaths;
    }
    if (op === 'saveText') {
      const content = String(o.content == null ? '' : o.content);
      if (content.length > 50e6) throw new Error('too large');
      const filters = Array.isArray(o.filters) ? o.filters.slice(0, 5).map(f => ({ name: String(f.name || 'File').slice(0, 60), extensions: (Array.isArray(f.extensions) ? f.extensions : []).map(String).filter(x => /^[\w*]{1,12}$/.test(x)).slice(0, 10) })) : undefined;
      // The user picks the destination in the dialog; nothing is written without it.
      const r = await dialog.showSaveDialog(win, { defaultPath, filters });
      if (r.canceled || !r.filePath) return null;
      await fs.promises.writeFile(r.filePath, content, 'utf8');
      return r.filePath;
    }
    throw new Error('unknown dialog op');
  }));
  // Self-updater (docs/UPDATES.md): state, check, install, release notes, channel/auto-check,
  // GitHub token. The token is validated and encrypted in the main process and never returned.
  ipcMain.handle('prompter:updates', guard((op, arg) => {
    if (!updater) throw new Error('updater unavailable');
    return updater.handle(String(op), op === 'setToken' ? String(arg || '') : arg && typeof arg === 'object' ? { channel: arg.channel == null ? undefined : String(arg.channel), autoCheck: arg.autoCheck == null ? undefined : !!arg.autoCheck } : undefined);
  }));
}

function registerShutdown() {
  // Stop chat runs and kill every terminal before exiting, so no CLI or shell outlives the app.
  app.on('before-quit', e => {
    if (quitting) return;
    quitting = true;
    if (!server) return;
    e.preventDefault();
    if (pane) pane.destroy();
    const done = () => app.quit();
    Promise.race([server.close(), new Promise(r => setTimeout(r, 3000))]).then(done, done);
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}

function main() {
  app.setAppUserModelId(APP_ID);
  app.setAboutPanelOptions({
    applicationName: 'Prompter',
    applicationVersion: app.getVersion(),
    copyright: 'Not affiliated with Anthropic. Runs your own agent CLI.',
    website: 'https://github.com/roe69/prompter',
  });
  registerShutdown();

  app.whenReady().then(async () => {
    await importLoginPath().catch(() => false);
    const state = createDesktopState(app.getPath('userData'));
    try { server = await startServer(state); }
    catch (e) {
      dialog.showErrorBox('Prompter could not start', String((e && e.stack) || e));
      app.exit(1);
      return;
    }
    appOrigin = new URL(server.url).origin;
    lockDownSession();
    updater = createUpdater({ app, dialog, shell, safeStorage, dataDir: app.getPath('userData'), send, getWindow: () => win, smoke: SMOKE });
    registerIpc();
    Menu.setApplicationMenu(buildMenu({
      send: name => send('prompter:command', name),
      openDataDir: () => openFolder(app.getPath('userData')).catch(() => {}),
      // The page runs the check so its result shows as a toast / banner like a Settings check.
      checkForUpdates: () => send('prompter:command', 'check-updates'),
    }));
    createWindow(state);
    app.on('activate', () => { if (!win) createWindow(state); });
    if (!SMOKE) {
      tray = createTray({
        root: ROOT,
        appName: app.name,
        getWindow: () => win,
        showWindow: () => { if (!win || win.isDestroyed()) createWindow(state); else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } },
        send: name => send('prompter:command', name),
        quit: () => app.quit(),
      });
    }
    if (SMOKE) runSmoke();
    else updater.start();
  });
}

// --smoke (or PROMPTER_SMOKE=1): load the UI, open a terminal tab and a browser tab, print a
// JSON report on stdout and quit. Used by `npm run smoke` and CI to prove the app starts.
function runSmoke() {
  const http = require('http');
  const wc = win.webContents;
  const errors = [];
  wc.on('console-message', details => { if (details.level === 'error') errors.push(details.message); });
  wc.on('did-fail-load', (_e, code, desc, url) => errors.push(`load failed ${code} ${desc} ${url}`));
  // A stand-in "dev server" for the browser pane.
  const dev = http.createServer((_q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<title>smoke page</title>ok'); });
  dev.listen(0, '127.0.0.1');
  wc.once('did-finish-load', () => setTimeout(async () => {
    let ui = null;
    try {
      ui = await wc.executeJavaScript(`(async () => {
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const out = {
          title: document.title, url: location.href, bridge: !!window.prompter, desktop: document.body.classList.contains('desktop'),
          libs: { marked: typeof marked, DOMPurify: typeof DOMPurify, hljs: typeof hljs, Terminal: typeof Terminal, FitAddon: typeof FitAddon },
          app: await fetch('/api/app').then(r => r.json()).then(j => j.terminal),
        };
        window.prompter.terminal.newTab();
        // Hosted CI runners can take several seconds to print the first prompt: poll, do not guess.
        const termText = () => [...document.querySelectorAll('#dockHost .xterm-rows')].map(e => e.textContent).join('').trim().length > 0;
        for (let i = 0; i < 40 && !termText(); i++) await sleep(250);
        out.terminal = { open: document.body.classList.contains('dockopen'), tabs: document.querySelectorAll('#dockTabs .ptab').length, text: termText() };
        await window.prompter.browser.open('http://127.0.0.1:${dev.address().port}/');
        await sleep(1500);
        const st = await window.prompter.browser.list();
        out.browser = { open: document.body.classList.contains('browseropen'), tabs: st.tabs.map(t => t.title) };
        return out;
      })()`);
    } catch (e) { errors.push(String(e)); }
    try { ui && (ui.mcp = await smokeMcp({ port: server.port, token: server.token, pageUrl: `http://127.0.0.1:${dev.address().port}/`, cwd: app.getPath('userData') })); }
    catch (e) { errors.push('mcp: ' + ((e && e.message) || e)); }
    if (process.env.PROMPTER_SMOKE_SHOT) {
      try { fs.writeFileSync(process.env.PROMPTER_SMOKE_SHOT, (await wc.capturePage()).toPNG()); } catch (e) { errors.push('screenshot: ' + e.message); }
    }
    console.log('PROMPTER_SMOKE ' + JSON.stringify({ origin: appOrigin, ui, errors }));
    dev.close();
    app.quit();
  }, 1500));
}
