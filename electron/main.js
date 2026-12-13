'use strict';
// Prompter desktop app (Electron main process).
//
// One self-contained app, no server: the back end (src/server: agent CLI runs, terminals, Git
// view, built-in MCP server) runs in this process and the UI reaches it over IPC. The UI is
// loaded from the app:// protocol, in a locked-down window. Nothing listens on TCP; the built-in
// MCP server listens on a local per-user socket (src/server/mcp/socket.js) that agents reach
// through `prompter --mcp` (./mcp-stdio.js). The back end runs the user's own installed agent
// CLI; nothing here touches the CLI's credentials. Also hosts the in-app browser pane
// (WebContentsViews), while terminals run in pseudo-terminals (node-pty).

const { app, BrowserWindow, ClipboardItem, Menu, clipboard, dialog, ipcMain, nativeImage, nativeTheme, powerSaveBlocker, protocol, safeStorage, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { createBrowserPane, isWebUrl, isLocalDevUrl } = require('./browserPane');
const { createDesktopState } = require('./windowState');
const { buildMenu } = require('./menu');
const { importLoginPath } = require('./loginPath');
const contextMenu = require('./contextMenu');
const { createMcpBridge } = require('./mcp-bridge');
const { createAppControl, captureMainLog } = require('./appControl');
const { resolveAsset } = require('../src/server/assets');
const { createUpdater } = require('./updater');
const { createTray } = require('./tray');
const { createCrashLog } = require('./crashLog');
const { isExecutable } = require('../src/server/files');
const attachments = require('../src/server/attachments');
const themes = require('../src/web/theme');

const APP_ID = 'com.roe69.prompter';
const ROOT = path.join(__dirname, '..');
const SMOKE = process.argv.includes('--smoke') || process.env.PROMPTER_SMOKE === '1';
// A throwaway copy started by scripts/dev-instance.js for testing: its window opens without
// taking the focus from the Prompter (and the person) it runs next to.
const DEV_INSTANCE = process.env.PROMPTER_DEV_INSTANCE === '1';
// The smoke test must not depend on the macOS keychain. A CI runner's service user has no
// unlocked login keychain, so Chromium's first write to it (the safe-storage key) makes macOS
// try to show an unlock dialog and the main thread waits in SecItemAdd until the test times
// out (seen on the x64 build after the runner VM restarted). The mock keychain keeps that key
// in memory instead.
if (SMOKE && process.platform === 'darwin') app.commandLine.appendSwitch('use-mock-keychain');
const MCP_STDIO = process.argv.includes('--mcp');
// `prompter --agent-turn`: one chat turn of the built-in agent (API providers), no window.
const AGENT_TURN = process.argv.includes('--agent-turn');
const HEADLESS = MCP_STDIO || AGENT_TURN;
const APP_ORIGIN = 'app://prompter';
const APP_URL = APP_ORIGIN + '/';

// What the window last said about its providers (IPC prompter:provider-info), for the native menus.
let providerUi = { assistant: '', docs: [] };
function setAppMenu() {
  Menu.setApplicationMenu(buildMenu({
    send: name => send('prompter:command', name),
    openDataDir: () => openFolder(app.getPath('userData')).catch(() => {}),
    // The page runs the check so its result shows as a toast / banner like a Settings check.
    checkForUpdates: () => send('prompter:command', 'check-updates'),
    docs: providerUi.docs,
  }));
}
let core = null;       // the back end: { request, stream, appToken, mcpSocket, prefs, close } (src/server)
let win = null;
let desktopState = null; // window bounds etc. (./windowState.js), set once the app is ready
let pane = null;
let appMenus = null;   // native edit menus for the app window (contextMenu.attachAppMenus)
let tray = null;       // status-area icon (electron/tray.js)
let updater = null;    // self-updater (electron/updater, docs/UPDATES.md)
let quitting = false;
let crashLog = null;   // how a run ended, for the next one to read (./crashLog.js)
let control = null;    // app_* MCP tools (./appControl.js)
const mainLog = HEADLESS ? null : captureMainLog();

// PROMPTER_DATA_DIR moves all app data (state, scratch folders, window state, browser profile)
// elsewhere, e.g. for development or a portable install. Must happen before the instance lock.
if (HEADLESS) {
  // `prompter --mcp`: only the stdio bridge to the running app's MCP socket, no window.
  // `prompter --agent-turn`: only the built-in agent's turn process, no window.
} else if (process.env.PROMPTER_DATA_DIR) app.setPath('userData', path.resolve(process.env.PROMPTER_DATA_DIR));
// A smoke run never touches the real profile.
else if (SMOKE) {
  // Chromium keeps writing to the profile until the process is gone, so a smoke run can't delete
  // its own profile; it reuses one fixed folder and clears it on the next run instead.
  const tmp = path.join(require('os').tmpdir(), 'prompter-smoke');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  app.setPath('userData', tmp);
}

if (MCP_STDIO) {
  require('./mcp-stdio').runFromElectron(app);
} else if (AGENT_TURN) {
  require('./agent-turn').runFromElectron(app);
} else if (require('./squirrel').handleSquirrelEvent(app)) {
  // Windows installer event: shortcuts are being created/removed; the app quits on its own.
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Prompter opened again (Finder, Spotlight, a second launch) while it runs: show the window, and
  // make one if it was closed. It used to return when there was no window, so after closing it
  // (macOS keeps the app running) opening Prompter did nothing.
  app.on('second-instance', () => showWindow());
  // The UI's origin: a secure, standard scheme so storage, notifications and the clipboard work.
  protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false, stream: true } }]);
  main();
}

/**
 * Keep the computer from sleeping while Prompter works (prefs.keepAwake, on by default): a chat
 * turn running or a wake-up waiting (core.busy), and (prefs.keepAwakeWarm, on by default) while a
 * session's prompt cache is warm and auto-compact has yet to compact it (core.warm): asleep, the
 * machine would miss that compaction and the next turn would resend the whole conversation at
 * full price. A sleeping machine also stalls the agent mid-reply and the build a wake-up watches. 'prevent-app-suspension' keeps the system up but lets the display
 * sleep, and it is not user activity: other apps (Discord and the like) still go idle.
 */
let awakeId = null;
function keepAwake() {
  const tick = () => {
    let want = false;
    try {
      const p = core && core.prefs();
      want = !!p && p.keepAwake !== false && (core.busy() || (p.keepAwakeWarm !== false && core.warm()));
    } catch {}
    const held = awakeId != null && powerSaveBlocker.isStarted(awakeId);
    if (want && !held) awakeId = powerSaveBlocker.start('prevent-app-suspension');
    else if (!want && held) { powerSaveBlocker.stop(awakeId); awakeId = null; }
  };
  tick();
  const t = setInterval(tick, 5000); t.unref();
  app.on('will-quit', () => { clearInterval(t); if (awakeId != null && powerSaveBlocker.isStarted(awakeId)) powerSaveBlocker.stop(awakeId); });
}

/**
 * For app_state: where the updater stands, so an agent sees at once whether a version is out, staged
 * and waiting for a restart, or already installed (instead of watching the disk for it).
 */
function updateSummary() {
  if (!updater) return null;
  try {
    const u = updater.state();
    return { current: u.current, phase: u.phase, latest: (u.lastCheck && u.lastCheck.latest) || null, available: (u.available && u.available.version) || null, restartPending: u.phase === 'restart', autoInstall: u.autoInstall, lastCheck: u.lastCheck ? { at: u.lastCheck.at, ok: u.lastCheck.ok, message: u.lastCheck.message } : null, error: u.error || null };
  } catch { return null; }
}

/** Show the main window: restore, unhide and focus it, or make a new one if it was closed. */
function showWindow() {
  if (!desktopState) return; // not ready yet: the window is on its way
  if (!win || win.isDestroyed()) { createWindow(desktopState); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
}

function isAppUrl(u) {
  try { const x = new URL(u); return x.protocol === 'app:' && x.host === 'prompter'; } catch { return false; }
}

/** IPC must come from Prompter's own page in the main window, nothing else. */
function fromApp(event) {
  return !!(win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame && isAppUrl(event.senderFrame.url));
}

// Windows and macOS take the icon from the app bundle; Linux window managers need it here.
// Loaded as a nativeImage (the file sits inside app.asar), so X11 docks get _NET_WM_ICON.
function windowIcon() {
  if (process.platform !== 'linux') return undefined;
  const img = nativeImage.createFromPath(path.join(ROOT, 'build', 'icon.png'));
  // 512px is about 1 MB of _NET_WM_ICON data, more than X11 window managers take; 256 is plenty.
  return img.isEmpty() ? undefined : img.resize({ width: 256, height: 256, quality: 'best' });
}

// Linux docks (GNOME, KDE) show an app's name and icon from a .desktop entry whose name or
// StartupWMClass matches the window class ("prompter"). Packages (.deb/.rpm) install one; a
// home-folder (.tar.gz) or AppImage copy registers its own on start, with icons at the standard
// sizes, and keeps Exec pointing at wherever this copy lives now.
function registerLinuxDesktopEntry() {
  if (process.platform !== 'linux' || !app.isPackaged) return;
  let exe = process.env.APPIMAGE || process.execPath.replace(/\.bin$/, '');
  if (exe.startsWith('/usr/') || exe.startsWith('/opt/')) return; // a package owns its entry
  // A copy reached through a symlink next to it (Prompter -> Prompter-local, scripts/use-build.js)
  // keeps Exec on the symlink, so the entry starts whichever build the symlink points at.
  try {
    const dir = path.dirname(exe), link = path.join(path.dirname(dir), 'Prompter');
    if (!process.env.APPIMAGE && fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === dir) exe = path.join(link, path.basename(exe));
  } catch {}
  try {
    const share = process.env.XDG_DATA_HOME || path.join(require('os').homedir(), '.local', 'share');
    const src = nativeImage.createFromPath(path.join(ROOT, 'build', 'icon.png'));
    if (!src.isEmpty()) {
      for (const n of [512, 256, 128, 64, 48, 32, 16]) {
        const dir = path.join(share, 'icons', 'hicolor', `${n}x${n}`, 'apps');
        fs.mkdirSync(dir, { recursive: true });
        const img = n === 512 ? src : src.resize({ width: n, height: n, quality: 'best' });
        fs.writeFileSync(path.join(dir, 'prompter.png'), img.toPNG());
      }
    }
    const appsDir = path.join(share, 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    const file = path.join(appsDir, 'prompter.desktop');
    const q = p => (/[\s"'\\$`]/.test(p) ? `"${p.replace(/(["\\$`])/g, '\\$1')}"` : p);
    const entry = [
      '[Desktop Entry]', 'Type=Application', 'Name=Prompter',
      'Comment=Prompting and Git in one desktop app',
      // X11 keeps the collapsible title bar and dock matching on GNOME (Xwayland).
      `Exec=${q(exe)} --ozone-platform=x11 %U`, 'Icon=prompter', 'StartupWMClass=prompter',
      'Categories=Development;', 'Terminal=false', '',
    ].join('\n');
    let old = ''; try { old = fs.readFileSync(file, 'utf8'); } catch {}
    if (old !== entry) fs.writeFileSync(file, entry, { mode: 0o644 });
  } catch (e) { console.error('desktop entry:', e.message); }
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
// shell.openPath runs programs too; the same executable guard as the back end's /api/open applies.
async function openFile(p) {
  existingAbsolute(p);
  if (isExecutable(p)) throw new Error('Executable files are only shown in their folder, never opened');
  const err = await shell.openPath(p);
  if (err) throw new Error(err);
}
function showItemInFolder(p) { shell.showItemInFolder(existingAbsolute(p)); }

// Inspect element / developer tools: always in development, in packaged builds only when the
// user turned on the developer items preference.
function devAllowed() { return !app.isPackaged || !!(core && core.prefs().showDevItems); }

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

/** This same executable with a flag (--mcp, --agent-turn): no window, no profile. */
function selfCommand(flag) {
  const args = app.isPackaged ? [] : [app.getAppPath()];
  // These open no renderer, so Chromium's sandbox has nothing to protect there, and some systems
  // (AppImage on Ubuntu 23.10+) cannot start it at all.
  if (process.platform === 'linux') args.push('--no-sandbox');
  args.push(flag);
  return { command: process.execPath, args };
}

/**
 * How an MCP client starts the stdio bridge. macOS (packaged): prompter-mcp in the bundle's
 * Resources (native/mcp-relay.c), a plain command-line program; every process started from the
 * app bundle itself is born a regular app, and each chat turn's bridge showed in the Dock until
 * it hid itself. Elsewhere, and as a fallback: this same executable with --mcp.
 */
function mcpBridgeCommand() {
  if (process.platform === 'darwin' && app.isPackaged) {
    const relay = path.join(process.resourcesPath, 'prompter-mcp');
    if (fs.existsSync(relay)) return { command: relay, args: [] };
  }
  return selfCommand('--mcp');
}

/** How the API providers start the built-in agent's turn process: this same executable with --agent-turn. */
function agentTurnCommand() {
  return selfCommand('--agent-turn');
}

// API keys of API providers (Settings > Providers) are encrypted with the OS keychain when there is one.
// macOS and Windows always have one, so available() does not ask safeStorage there: on macOS that
// question itself reads "Prompter Safe Storage" from the keychain, which after every update (a new
// ad-hoc signature) is a password prompt, twice, just for opening Settings. The keychain is only
// touched when a key is actually saved or read.
const keySecrets = {
  available: () => {
    if (process.platform === 'darwin' || process.platform === 'win32') return true;
    try { return safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend() !== 'basic_text'; } catch { return false; }
  },
  encrypt: s => safeStorage.encryptString(String(s)).toString('base64'),
  decrypt: b64 => safeStorage.decryptString(Buffer.from(String(b64), 'base64')),
};

/**
 * The command an MCP client outside Prompter should run, shown in Settings. On a Squirrel install
 * (Windows) that is the version-free %LOCALAPPDATA%\Prompter\prompter-mcp.cmd shim, refreshed here
 * too in case the install event could not write it; the Prompter.exe next to it is only a
 * launcher stub that exits at once. Elsewhere it is the bridge command itself.
 */
function mcpClientCommand() {
  const b = mcpBridgeCommand();
  if (process.platform === 'win32' && app.isPackaged) {
    const shim = require('./squirrel').writeMcpShim();
    if (shim) return { command: shim, args: [], stable: true };
  }
  return { ...b, stable: false };
}

async function startCore() {
  const { start } = require(path.join(ROOT, 'src', 'server'));
  const bridge = createMcpBridge({ getPane: () => pane });
  control = createAppControl({
    getWindow: () => win, getPane: () => pane, log: mainLog,
    info: () => ({ name: app.getName(), version: app.getVersion(), electron: process.versions.electron, platform: process.platform, arch: process.arch, packaged: app.isPackaged, dataDir: app.getPath('userData'), update: updateSummary(), keepAwake: awakeId != null && powerSaveBlocker.isStarted(awakeId) }),
  });
  return start({
    dataDir: app.getPath('userData'),
    mcpBridge: mcpBridgeCommand(),
    mcpCommand: mcpClientCommand(),
    agentCommand: agentTurnCommand(),
    secrets: keySecrets,
    // browser / app: the built-in MCP server's tools act on this window and its browser pane.
    platformHooks: { desktop: true, openPath: openFolder, openFile, showItemInFolder, trashItem: p => shell.trashItem(existingAbsolute(p)), browser: bridge.browser, app: control.app },
  });
}

/** Serves the UI's own files (src/server/assets.js) at app://prompter/. */
function registerAppProtocol() {
  protocol.handle('app', async req => {
    let u;
    try { u = new URL(req.url); } catch { return new Response('bad request', { status: 400 }); }
    if (u.host !== 'prompter' || req.method !== 'GET') return new Response('not found', { status: 404 });
    const a = resolveAsset(u.pathname);
    if (!a) return new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
    try { return new Response(await fs.promises.readFile(a.file), { headers: { 'Content-Type': a.type, ...a.headers } }); }
    catch { return new Response('not found', { status: 404 }); }
  });
}

/**
 * Versions with a local server kept the UI's browser storage (model picker, sidebar state...)
 * under http://127.0.0.1:<port>. Copy its prompter.* keys to app://prompter once, without a
 * server: that origin is answered from here for a moment, read in a hidden window, then let go.
 */
let migrating = false; // its hidden windows closing must not count as "all windows closed"
const MIGRATE_TIMEOUT_MS = 10000;
async function migrateLegacyStorage(state) {
  const port = state.legacyPort;
  if (!port) return;
  migrating = true;
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), MIGRATE_TIMEOUT_MS); });
  try {
    // Startup never waits longer than this; a timed-out copy is tried again next launch.
    const r = await Promise.race([copyLegacyStorage(port), timeout]);
    if (r === 'timeout') console.warn('[prompter] storage migration timed out; trying again next launch');
    else if (r === true) state.forgetLegacyPort();
  } finally { clearTimeout(timer); migrating = false; }
}
/** Resolves true once the copy finished (or there was nothing to copy), false after an error. */
async function copyLegacyStorage(port) {
  const ses = session.defaultSession;
  const opts = { show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } };
  const origin = `http://127.0.0.1:${port}`;
  let items = null;
  try {
    // Only the old origin is answered (with an empty page); nothing else may load meanwhile.
    ses.protocol.handle('http', req => (new URL(req.url).origin === origin
      ? new Response('<!doctype html><title>Prompter</title>', { headers: { 'Content-Type': 'text/html' } })
      : new Response('', { status: 404 })));
    const w = new BrowserWindow(opts);
    try {
      await w.loadURL(origin + '/');
      items = await w.webContents.executeJavaScript('Object.fromEntries(Object.keys(localStorage).filter(k => k.startsWith("prompter.")).map(k => [k, localStorage.getItem(k)]))');
    } finally { w.destroy(); }
  } catch (e) { console.warn('[prompter] storage migration failed:', e.message); return false; }
  finally { try { ses.protocol.unhandle('http'); } catch {} }
  if (!items || !Object.keys(items).length) return true;
  const w = new BrowserWindow(opts);
  try {
    await w.loadURL(APP_URL + 'icon.svg');
    await w.webContents.executeJavaScript(`(() => { const items = ${JSON.stringify(items)}; for (const [k, v] of Object.entries(items)) if (localStorage.getItem(k) == null) localStorage.setItem(k, v); })()`);
    return true;
  } catch (e) { console.warn('[prompter] storage migration failed:', e.message); return false; }
  finally { w.destroy(); }
}

function lockDownSession() {
  const ses = session.defaultSession;
  const allowed = new Set(['notifications', 'clipboard-sanitized-write']);
  // Only Prompter's chat window (including the split chat) may capture audio. The browser
  // pane has a separate session. Never grant a mixed camera/microphone request.
  const chat = wc => win && !win.isDestroyed() && wc === win.webContents;
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    const mic = permission === 'media' && chat(wc) && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio';
    cb(!!((mic || allowed.has(permission)) && isAppUrl(details.requestingUrl || wc?.getURL())));
  });
  ses.setPermissionCheckHandler((wc, permission, origin, details) => {
    const mic = permission === 'media' && chat(wc) && details.mediaType === 'audio';
    return !!((mic || allowed.has(permission)) && isAppUrl(origin + '/'));
  });
}

// Paint the window in the UI's own background before the page loads, so there's no flash, and
// give the native title bar (Windows, macOS) the theme's dark or light look. Follows the Theme
// and Mode settings (src/web/theme.js); the page calls setTheme again whenever they change.
// nativeTheme.themeSource also drives the page's prefers-color-scheme, so it stays 'system'
// whenever the Mode is System for a theme with both variants (otherwise System could never flip).
let appearance = null;
function applyAppearance(a) {
  const prefs = (core && core.prefs()) || {};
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

// How long a start took, step by step (ms since the process began), in <data dir>/startup.json:
// for finding out what a slow start is spent on.
const startup = { at: Date.now(), main: {}, page: null };
const began = Date.now() - Math.round(process.uptime() * 1000);
function mark(name) { startup.main[name] = Date.now() - began; }
// Stalls of this process in the first 15 seconds ([ms since the process began, length]): while it
// is stalled, nothing the window asks for is answered, so a click does nothing.
startup.stalls = [];
{
  let last = Date.now();
  const t = setInterval(() => {
    const now = Date.now(), lag = now - last - 20;
    if (lag > 40 && startup.stalls.length < 60) startup.stalls.push([last - began, lag]);
    last = now;
    if (now - began > 15000) clearInterval(t);
  }, 20);
  t.unref();
}
function writeStartup() { try { fs.writeFileSync(path.join(app.getPath('userData'), 'startup.json'), JSON.stringify(startup, null, 1)); } catch {} }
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
      // The split view's second chat is this same page in a frame (src/web/split.js); it needs
      // the bridge too. Frames can only hold app://prompter/ (CSP frame-src, and fromApp below).
      nodeIntegrationInSubFrames: true,
      webviewTag: false,
      spellcheck: true,
    },
  });
  if (state.wasMaximized()) win.maximize();
  state.track(win);
  pane = createBrowserPane({ window: win, isAppUrl, prefs: () => (core && core.prefs()) || {}, devAllowed, assistant: () => providerUi.assistant });
  appMenus = contextMenu.attachAppMenus({ win, devAllowed });
  if (control) control.watch(win);

  const wc = win.webContents;
  if (crashLog) crashLog.watchWindow(win);
  wc.setWindowOpenHandler(({ url, disposition }) => { routeLink(url, disposition); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => { if (!isAppUrl(url)) { e.preventDefault(); routeLink(url, 'foreground-tab'); } });
  wc.on('will-frame-navigate', e => { if (!e.isMainFrame && !isAppUrl(e.url)) e.preventDefault(); });
  wc.on('will-attach-webview', e => e.preventDefault());
  wc.on('render-process-gone', (_e, d) => { closeStreams(wc); if (d.reason !== 'clean-exit' && !quitting) setTimeout(() => { if (win && !win.isDestroyed()) wc.loadURL(APP_URL); }, 500); });
  // A reload starts a fresh page, which announces a new nonce (prompter:stream-page) and so closes
  // the old page's streams. Nothing is closed when a navigation merely starts: one that is then
  // refused (will-navigate above, a dropped file) would leave the page running without them.
  wc.once('destroyed', () => closeStreams(wc));
  win.once('ready-to-show', () => { const ic = windowIcon(); if (ic) win.setIcon(ic); if (DEV_INSTANCE) win.showInactive(); else win.show(); mark('shown'); });
  wc.once('did-finish-load', () => mark('pageLoaded'));
  // The page reports its own marks once it has settled (src/web/app.js: init).
  wc.on('console-message', d => { const m = /^\[startup\] (\{.*\})$/.exec(String(d.message || '')); if (m) { try { startup.page = JSON.parse(m[1]); } catch {} writeStartup(); } });
  // The window (taskbar, dock, alt-tab) is always "Prompter"; the page title is the session's.
  win.on('page-title-updated', e => e.preventDefault());
  win.on('closed', () => { if (pane) pane.destroy(); pane = null; win = null; });

  wc.loadURL(APP_URL);
}

// ---------------------------------------------------------------- API over IPC
// The window's streams (chat runs, terminals, MCP UI events), per web contents: id -> { close, frame }.
// Each page load announces a nonce (preload.js); only streams of the current page are kept. The
// split view's frame is a page of its own: nonces and streams are told apart by frame.
const openStreams = new WeakMap();
const streamPage = new WeakMap(); // web contents -> Map(frame id -> current page nonce)
const MAX_STREAMS = 200;
const BIG_JSON = 64 * 1024;
const STREAM_ID = /^([0-9a-f]{16})-\d{1,12}$/;
const frameId = event => event.senderFrame.frameTreeNodeId;
/** Close the streams of one frame of a web contents, or of all its frames. */
function closeStreams(wc, frame) {
  const m = openStreams.get(wc);
  if (!m) return;
  for (const [id, s] of m) {
    if (frame !== undefined && s.frame !== frame) continue;
    m.delete(id);
    try { s.close(); } catch {}
  }
  if (frame === undefined) { openStreams.delete(wc); streamPage.delete(wc); }
}

/** IPC for the back end's API: one call per request, and the former SSE streams. */
function registerApiIpc() {
  ipcMain.handle('prompter:api', async (event, method, p, body) => {
    if (!fromApp(event)) throw new Error('forbidden');
    const r = await core.request(String(method), String(p), body == null ? undefined : body);
    if (/^application\/json/.test(r.type)) {
      // A large answer goes on as the text it is and the page parses it: parsed here it would be
      // copied to the page value by value, which stops this process and the page for as long.
      if (r.status < 400 && r.body.length > BIG_JSON) return { status: r.status, jsonText: r.body };
      let json; try { json = r.body ? JSON.parse(r.body) : null; } catch { json = null; }
      return { status: r.status, json };
    }
    return { status: r.status, type: r.type, text: r.body };
  });
  ipcMain.on('prompter:stream-page', (event, page) => {
    if (!fromApp(event) || typeof page !== 'string' || !/^[0-9a-f]{16}$/.test(page)) return;
    // A new page: whatever streams the previous one in this frame had are gone with it.
    const wc = event.sender, frame = frameId(event);
    closeStreams(wc, frame);
    let pages = streamPage.get(wc);
    if (!pages) { pages = new Map(); streamPage.set(wc, pages); }
    pages.set(frame, page);
  });
  ipcMain.on('prompter:stream-open', (event, id, p) => {
    const m0 = typeof id === 'string' && STREAM_ID.exec(id);
    if (!fromApp(event)) return;
    const wc = event.sender, target = event.senderFrame, frame = frameId(event);
    let m = openStreams.get(wc);
    // Answers go to the frame that asked. One that is gone (the split view was closed) takes
    // its stream with it.
    const send = msg => {
      try { if (!wc.isDestroyed() && !target.isDestroyed()) { target.send('prompter:stream', msg); return; } } catch {}
      const s = m && m.get(id);
      if (s) { m.delete(id); try { s.close(); } catch {} }
    };
    // Opens from a page that has since been replaced are refused, and told so (the page may
    // still be listening, e.g. while its replacement loads).
    const pages = streamPage.get(wc);
    if (!m0 || !pages || pages.get(frame) !== m0[1]) {
      if (typeof id === 'string' && id.length <= 64) send({ id, end: true, error: { status: 403, error: 'stream refused: not from the current page' } });
      return;
    }
    if (!m) { m = new Map(); openStreams.set(wc, m); }
    if (m.has(id) || m.size >= MAX_STREAMS) { send({ id, end: true, error: { status: 429, error: 'too many streams' } }); return; }
    // Events that come in one go (a running reply's earlier events, thousands of them, when its
    // chat is opened) go to the page as one message, not one each.
    let batch = null;
    const flush = () => { const b = batch; batch = null; if (b) send(b.length === 1 ? { id, data: b[0] } : { id, batch: b }); };
    const push = data => { if (batch) batch.push(data); else { batch = [data]; setImmediate(flush); } };
    const close = core.stream(String(p), push, err => { flush(); m.delete(id); send({ id, end: true, error: err }); });
    m.set(id, { close, frame });
  });
  ipcMain.on('prompter:stream-close', (event, id) => {
    if (!fromApp(event)) return;
    const m = openStreams.get(event.sender);
    const s = m && m.get(id);
    if (s) { m.delete(id); s.close(); }
  });
}

function registerIpc() {
  const guard = fn => async (event, ...args) => {
    if (!fromApp(event)) throw new Error('forbidden');
    return fn(...args);
  };
  ipcMain.handle('prompter:dictation', guard((op, id, pcm) => core.dictation.request(op, id, pcm)));
  ipcMain.handle('prompter:app-info', guard(() => ({
    name: app.getName(), version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome,
    platform: process.platform, arch: process.arch, dataDir: app.getPath('userData'), devTools: devAllowed(),
  })));
  // The window names the open chat's assistant and the documentation links of the providers that
  // are on (provider data from /api/app): the native menus show them, so they name no provider themselves.
  ipcMain.handle('prompter:provider-info', guard(o => {
    const clean = s => String(s || '').replace(/[\0-\x1f\x7f]/g, ' ').trim();
    const docs = (o && Array.isArray(o.docs) ? o.docs : []).slice(0, 20).map(d => ({ label: clean(d && d.label).slice(0, 60), url: String((d && d.url) || '') })).filter(d => d.label && /^https:\/\//.test(d.url) && d.url.length <= 500);
    const changed = JSON.stringify(docs) !== JSON.stringify(providerUi.docs);
    providerUi = { assistant: clean(o && o.assistant).slice(0, 40), docs };
    if (changed) setAppMenu();
  }));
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
      case 'writeText': return clipboard.writeText(str(a));
      case 'write': return clipboard.write([new ClipboardItem({ 'text/plain': str(a && a.text), 'text/html': str(a && a.html) })]);
      case 'writeImage': {
        const u = str(a);
        if (!/^data:image\/(png|jpeg|gif|webp);base64,/.test(u)) throw new Error('not an image');
        const img = nativeImage.createFromDataURL(u);
        if (img.isEmpty()) throw new Error('not an image');
        return clipboard.write([new ClipboardItem({ 'image/png': new Blob([img.toPNG()], { type: 'image/png' }) })]);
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
  // Composer attachments (src/server/attachments.js): save pasted/dropped files, image previews.
  ipcMain.handle('prompter:attach', guard(async (op, a) => {
    if (!core) throw new Error('not ready');
    a = a && typeof a === 'object' ? a : {};
    if (op === 'save') return attachments.save(core.dataDir, { name: a.name ? String(a.name).slice(0, 255) : '', type: a.type ? String(a.type).slice(0, 100) : '', bytes: a.bytes instanceof Uint8Array || a.bytes instanceof ArrayBuffer ? a.bytes : null, fromPath: typeof a.fromPath === 'string' && a.fromPath.length < 4096 ? a.fromPath : null });
    if (op === 'preview') return attachments.preview(core.dataDir, a.path);
    if (op === 'media') return attachments.mediaPreview(a.path, typeof a.cwd === 'string' ? a.cwd : null);
    throw new Error('unknown attach op');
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
    return updater.handle(String(op), op === 'setToken' ? String(arg || '') : arg && typeof arg === 'object' ? { channel: arg.channel == null ? undefined : String(arg.channel), autoCheck: arg.autoCheck == null ? undefined : !!arg.autoCheck, autoInstall: arg.autoInstall == null ? undefined : !!arg.autoInstall } : undefined);
  }));
}

function registerShutdown() {
  // Stop chat runs and kill every terminal before exiting, so no CLI or shell outlives the app.
  app.on('before-quit', e => {
    if (quitting) return;
    quitting = true;
    if (!core) return;
    e.preventDefault();
    if (pane) pane.destroy();
    const done = () => app.quit();
    Promise.race([core.close(), new Promise(r => setTimeout(r, 3000))]).then(done, done);
  });
  app.on('window-all-closed', () => { if (!migrating && process.platform !== 'darwin') app.quit(); });
}

function main() {
  app.setAppUserModelId(APP_ID);
  app.setAboutPanelOptions({
    applicationName: 'Prompter',
    applicationVersion: app.getVersion(),
    copyright: 'Not affiliated with any AI provider. Runs your own agent CLI.',
    website: 'https://github.com/roe69/prompter',
  });
  registerShutdown();

  app.whenReady().then(async () => {
    mark('ready');
    crashLog = createCrashLog({ dataDir: app.getPath('userData'), version: app.getVersion(), metrics: () => app.getAppMetrics() });
    crashLog.start(); crashLog.watchApp(app);
    app.on('will-quit', () => crashLog.stop());
    if (!SMOKE) registerLinuxDesktopEntry();
    await importLoginPath().catch(() => false);
    mark('loginPath');
    const state = desktopState = createDesktopState(app.getPath('userData'));
    registerAppProtocol();
    try { core = await startCore(); mark('core'); }
    catch (e) {
      dialog.showErrorBox('Prompter could not start', String((e && e.stack) || e));
      app.exit(1);
      return;
    }
    const mcpSt = core.mcpStatus();
    console.log(`[prompter] ${app.getVersion()} started; data in ${app.getPath('userData')}; MCP ${mcpSt.state === 'listening' ? 'socket ' + core.mcpSocket : mcpSt.state + (mcpSt.error ? ': ' + mcpSt.error : '')}`);
    lockDownSession();
    await migrateLegacyStorage(state);
    updater = createUpdater({ app, dialog, shell, safeStorage, dataDir: app.getPath('userData'), send, getWindow: () => win, smoke: SMOKE });
    keepAwake();
    registerIpc();
    registerApiIpc();
    setAppMenu();
    mark('beforeWindow');
    createWindow(state);
    // A click on the Dock icon: also bring back a window the tray icon hid (it used to do nothing then).
    app.on('activate', () => showWindow());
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

// --smoke (or PROMPTER_SMOKE=1): load the UI, check the IPC API, open a terminal tab and a
// browser tab, drive the built-in MCP server over its socket and through the `--mcp` stdio
// bridge, print a JSON report on stdout and quit. Used by `npm run smoke` and CI to prove the
// app starts. Nothing listens on TCP, not even here: the browser pane's test page is answered
// in-process for the made-up host smoke.test.
function runSmoke() {
  const wc = win.webContents;
  const errors = [];
  // The CSP probes below are refused on purpose; those console errors are expected.
  const probe = /(inline script|example\.com).*Content Security Policy/i;
  // Each step is named on stderr as it starts, so a run that hangs shows where (a timeout prints no report).
  const step = s => console.error('[smoke] step: ' + s);
  wc.on('console-message', details => {
    if (/^SMOKE: /.test(details.message)) { step(details.message.slice(7)); return; }
    if (details.level === 'error' && !probe.test(details.message)) errors.push(details.message);
  });
  wc.on('did-fail-load', (_e, code, desc, url) => errors.push(`load failed ${code} ${desc} ${url}`));
  const { PARTITION } = require('./browserPane');
  const { net } = require('electron');
  const paneSes = session.fromPartition(PARTITION);
  const pageUrl = 'http://smoke.test/';
  paneSes.protocol.handle('http', req => (new URL(req.url).host === 'smoke.test'
    ? new Response('<title>smoke page</title>ok', { headers: { 'Content-Type': 'text/html' } })
    : net.fetch(req, { bypassCustomProtocolHandlers: true })));
  step('waiting for the page to load');
  wc.once('did-finish-load', () => setTimeout(async () => {
    let ui = null;
    step('page script');
    try {
      ui = await wc.executeJavaScript(`(async () => {
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        console.log('SMOKE: page: api, csp, fetch');
        const out = {
          title: document.title, url: location.href, bridge: !!window.prompter, desktop: document.body.classList.contains('desktop'),
          libs: { marked: typeof marked, DOMPurify: typeof DOMPurify, hljs: typeof hljs, Terminal: typeof Terminal, FitAddon: typeof FitAddon },
          app: (await window.prompter.api('GET', '/api/app')).json.terminal,
          ipc: (await window.prompter.api('GET', '/api/prefs')).status === 200 && (await window.prompter.api('GET', '/api/nope')).status === 404,
          // The page's CSP must refuse an inline script.
          csp: await new Promise(r => { document.addEventListener('securitypolicyviolation', () => r(true), { once: true }); const s = document.createElement('script'); s.textContent = 'window.__inline = 1'; document.head.appendChild(s); setTimeout(() => r(!window.__inline), 500); }),
          fetch: typeof fetch === 'function' ? await fetch('https://example.com/').then(() => 'allowed', () => 'blocked') : 'none',
        };
        console.log('SMOKE: page: terminal tab');
        window.prompter.terminal.newTab();
        // Hosted CI runners can take several seconds to print the first prompt: poll, do not guess.
        const termText = () => [...document.querySelectorAll('#dockHost .xterm-rows')].map(e => e.textContent).join('').trim().length > 0;
        for (let i = 0; i < 40 && !termText(); i++) await sleep(250);
        out.terminal = { open: document.body.classList.contains('dockopen'), tabs: document.querySelectorAll('#dockTabs .ptab').length, text: termText() };
        console.log('SMOKE: page: browser pane');
        await window.prompter.browser.open(${JSON.stringify(pageUrl)});
        await sleep(1500);
        console.log('SMOKE: page: browser list');
        const st = await window.prompter.browser.list();
        out.browser = { open: document.body.classList.contains('browseropen'), tabs: st.tabs.map(t => t.title) };
        return out;
      })()`);
    } catch (e) { errors.push(String(e)); }
    step('mcp over the socket');
    try { ui && (ui.mcp = await smokeMcp({ socket: core.mcpSocket, token: core.appToken, pageUrl, cwd: app.getPath('userData'), step })); }
    catch (e) { errors.push('mcp: ' + ((e && e.message) || e)); }
    step('mcp stdio bridge');
    try { ui && (ui.mcpStdio = await smokeStdio()); }
    catch (e) { errors.push('mcp --mcp: ' + ((e && e.message) || e)); }
    if (process.env.PROMPTER_SMOKE_SHOT) {
      try { fs.writeFileSync(process.env.PROMPTER_SMOKE_SHOT, (await wc.capturePage()).toPNG()); } catch (e) { errors.push('screenshot: ' + e.message); }
    }
    step('report');
    console.log('PROMPTER_SMOKE ' + JSON.stringify({ origin: APP_ORIGIN, ui, errors }));
    app.quit();
  }, 1500));
}

/** The built-in MCP server over its socket, exactly as the stdio bridge uses it. */
async function smokeMcp({ socket, token, pageUrl, cwd, step = () => {} }) {
  const { mcpClient } = require('../src/server/mcp/client');
  const c0 = await mcpClient({ socket, token });
  const c = { rpc: (m, p) => { step('mcp ' + m); return c0.rpc(m, p); }, call: (n, a) => { step('mcp tool ' + n); return c0.call(n, a); }, close: () => c0.close() };
  try {
    const init = await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
    const tools = (await c.rpc('tools/list')).result.tools.length;
    const opened = JSON.parse((await c.call('browser_open', { url: pageUrl }))[0].text);
    const read = (await c.call('browser_read', { tabId: opened.tabId }))[0].text;
    // A screenshot needs a display. On a headless runner it fails with a clear error: record it
    // and carry on, so the checks after it still run (smoke-packaged.js decides if that is ok).
    const shotOf = (name, args) => c.call(name, args).then(r => r[0], e => ({ type: 'error', error: (e && e.message) || String(e) }));
    const shot = await shotOf('browser_screenshot', { tabId: opened.tabId });
    const term = JSON.parse((await c.call('terminal_open', { cwd }))[0].text);
    await new Promise(r => setTimeout(r, 1000)); // let the shell print its prompt
    // The shell works the number out, so the output proves it ran the command (cmd.exe, which CI's
    // Windows smoke test uses through PROMPTER_SHELL, needs its own spelling of that).
    const cmdShell = /(^|[\\/])cmd(\.exe)?$/i.test(process.env.PROMPTER_SHELL || '');
    const ran = (await c.call('terminal_run', { id: term.id, command: cmdShell ? 'set /a N=40+2 >nul & call echo prompter-mcp-%N%' : 'echo prompter-mcp-$((40+2))', waitMs: 3000 }))[0].text;
    const tail = (await c.call('terminal_read', { id: term.id, lines: 20 }))[0].text;
    // Without an id the command gets a tab of its own, which ends with it: its exit code comes back.
    const once = (await c.call('terminal_run', { command: cmdShell ? 'echo prompter-once' : 'echo prompter-once; exit 7', waitMs: 15000 }))[0].text;
    const notified = (await c.call('notify', { title: 'Smoke test', body: 'MCP notify works' }))[0].text;
    const state = JSON.parse((await c.call('app_state'))[0].text);
    const dom = (await c.call('app_dom', { selector: '#side', maxChars: 4000 }))[0].text;
    const appShot = await shotOf('app_screenshot', { maxWidth: 800 });
    return {
      protocolVersion: init.result.protocolVersion, tools,
      browser: { tabId: opened.tabId, title: opened.title, readOk: /\n\nok\s*$/.test(read), screenshot: shot.type === 'image' && shot.data.length > 100, screenshotError: shot.error },
      terminal: { ranOk: /prompter-mcp-42/.test(ran), readOk: /prompter-mcp-42/.test(tail), onceOk: /prompter-once/.test(once) && /ended with exit code (7|0)\b/.test(once) },
      notify: notified,
      app: { title: state.ui && state.ui.title, view: state.ui && state.ui.view, dom: /#newBtn/.test(dom), screenshot: appShot.type === 'image' && appShot.data.length > 100, screenshotError: appShot.error },
    };
  } finally { c.close(); }
}

/** `prompter --mcp` as an MCP client outside the app starts it: a second process, stdio only. */
function smokeStdio() {
  const { spawn } = require('child_process');
  const b = mcpBridgeCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(b.command, b.args, { env: { ...process.env, PROMPTER_DATA_DIR: app.getPath('userData'), PROMPTER_SMOKE: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('timed out')); }, 30000);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.stdout.on('data', d => {
      out += d;
      const lines = out.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } });
      const init = lines.find(m => m && m.id === 1), list = lines.find(m => m && m.id === 2);
      if (init && list) {
        clearTimeout(timer);
        child.stdin.end();
        resolve({ protocolVersion: init.result && init.result.protocolVersion, tools: list.result ? list.result.tools.length : 0, error: (init.error || list.error || {}).message });
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke-stdio', version: '1' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  });
}
