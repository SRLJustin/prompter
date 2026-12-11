'use strict';
// Prompter's self-updater (main process). See docs/UPDATES.md.
//
// Checks GitHub Releases of the update repository (config.js) on launch and every hour
// while "Check automatically" is on, and when the user asks (Settings, app menu). Finding an
// update only shows a banner; nothing is downloaded or installed until the user clicks Update.
// Every download is checked against the release's sha256sums.txt (and on Windows against our
// Authenticode signature) before it is run; anything missing or different fails closed.

const fs = require('fs');
const path = require('path');
const { resolveRepo, offReason } = require('./config');
const { createTokenStore, ghToken, ghInstalled } = require('./auth');
const github = require('./github');
const http = require('./http');
const { pickRelease, CHANNELS, DEFAULT_CHANNEL, normalizeChannel } = require('./releases');
const assets = require('./assets');
const { expectedSha256, sameDigest } = require('./checksums');
const verify = require('./verify');
const install = require('./install');

const FIRST_CHECK_MS = 3 * 1000;   // on launch, once the window is up
const EVERY_MS = 3600 * 1000;
const DEFAULTS = { channel: DEFAULT_CHANNEL, autoCheck: true, autoInstall: true, lastCheck: null };
// Install kinds that update in the background with no prompt: the new version is downloaded,
// verified and put in place while the app runs, and starts on the next launch (or Restart now).
// Packages (pkexec) and macOS (replacing the bundle needs the app to quit) still ask.
// macOS too: the new bundle is staged next to the old one and swapped in when Prompter quits.
const AUTO_KINDS = ['squirrel', 'appimage', 'linux-dir', 'mac'];

function createUpdater({ app, dialog, shell, safeStorage, dataDir, send, getWindow, smoke = false }) {
  const dir = path.join(dataDir, 'updater');
  const settingsFile = path.join(dir, 'settings.json');
  const tokens = createTokenStore(dir, safeStorage);
  const { repo, from: repoFrom } = resolveRepo();
  const offWhy = smoke ? 'smoke' : offReason();
  const off = !!offWhy;
  const userAgent = `Prompter-Updater/${app.getVersion()} (${process.platform}; ${process.arch})`;

  let settings = { ...DEFAULTS };
  try { settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')) }; } catch {}
  settings.channel = normalizeChannel(settings.channel);

  let installInfo = null;   // { kind, detail }
  let gh = { installed: null, signedIn: null, at: 0 };
  // needsAuth: why an anonymous request was not enough on the last check - 'private' (GitHub
  // answered 404/401, so the repository is private or gone) or 'rate-limited' - else null. The
  // Settings page shows the token field only then.
  const state = { phase: 'idle', available: null, release: null, effectiveChannel: null, progress: null, error: null, dismissedVersion: null, authSource: null, needsAuth: null, auto: false, installed: null };
  // A verified update staged next to a Linux folder install or a macOS bundle, swapped in when
  // the app quits (a rename: the app is never missing or half-replaced).
  let pending = null;
  // Which folder the update was staged for: when something else replaced the install meanwhile
  // (another updater, `npm run use:live`, a reinstall), swapping the staged copy in would put an
  // older version back over the newer one, so it is dropped instead.
  const folderId = target => { try { const st = fs.statSync(target); return `${st.dev}:${st.ino}`; } catch { return null; } };
  function applyPendingSync() {
    if (!pending) return;
    const p = pending; pending = null;
    if (folderId(p.mac ? p.bundle : p.dir) !== p.folder) {
      console.warn('[updater] the install was replaced since the update was staged; not applying it.');
      install.removeLater(p.mac ? [p.staged] : [p.staged.staging]);
      return;
    }
    if (p.mac) { install.swapMacBundleSync(p.bundle, p.staged, path.join(dir, 'old')); return; }
    install.swapLinuxDirSync(p.dir, p.staged);
    install.removeLater([p.staged.staging, p.staged.old]);
  }
  if (!off) app.on('will-quit', () => { try { applyPendingSync(); } catch (e) { console.warn('[updater] could not apply the update:', e.message); } });
  // Old bundles from earlier macOS updates, a day after the update (chat turns that carried on
  // through the restart run their bridges from them).
  if (!off && process.platform === 'darwin') {
    const bundle = install.macBundle(process.execPath);
    if (bundle) setTimeout(() => { install.removeOldMacBundles(path.join(dir, 'old'), bundle, { stagingDir: path.join(dir, 'staging') }).catch(() => {}); }, 60000).unref();
  }
  function readyToRestart(version) {
    state.phase = 'restart'; state.installed = version; state.progress = null; state.error = null; emit();
  }
  let timers = [];
  let checking = null;

  function saveSettings() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(settingsFile + '.tmp', JSON.stringify(settings, null, 2));
      fs.renameSync(settingsFile + '.tmp', settingsFile);
    } catch {}
  }

  function publicState() {
    return {
      enabled: !off,
      offReason: offWhy,
      current: app.getVersion(),
      repo, repoFrom,
      channel: settings.channel,
      effectiveChannel: state.effectiveChannel,
      autoCheck: settings.autoCheck,
      autoInstall: settings.autoInstall,
      installed: state.installed,
      auto: state.auto,
      lastCheck: settings.lastCheck,
      auth: { token: tokens.has(), tokenStorage: tokens.storageAvailable(), ghInstalled: gh.installed, ghSignedIn: gh.signedIn, lastSource: state.authSource, needed: state.needsAuth },
      install: installInfo ? { kind: installInfo.kind, selfInstall: install.canSelfInstall(installInfo.kind) } : null,
      phase: state.phase,
      available: state.available,
      dismissed: !!(state.available && state.dismissedVersion === state.available.version),
      progress: state.progress,
      error: state.error,
    };
  }
  let lastEmit = 0;
  function emit(throttle) {
    const now = Date.now();
    if (throttle && now - lastEmit < 200) return;
    lastEmit = now;
    send('prompter:update-state', publicState());
  }

  async function detect() {
    if (!installInfo) installInfo = await install.detectInstall({ packaged: app.isPackaged });
    return installInfo;
  }

  async function refreshGh(force) {
    if (!force && Date.now() - gh.at < 60000) return;
    const [installed, token] = await Promise.all([ghInstalled(), ghToken()]);
    gh = { installed, signedIn: !!token, at: Date.now() };
  }

  /**
   * One credential source, read when it is needed; tokens stay in memory only for the call.
   * Anonymous comes first: a public repository needs nothing, and a token is only a fallback for
   * a private repository or GitHub's anonymous rate limit.
   */
  const SOURCES = ['anonymous', 'token', 'gh'];
  async function credential(source) {
    if (source === 'anonymous') return { source, token: null };
    if (source === 'token') { const t = tokens.load(); return t ? { source, token: t } : null; }
    const g = await ghToken();
    gh = { installed: g ? true : gh.installed, signedIn: !!g, at: Date.now() };
    return g ? { source, token: g } : null;
  }

  async function fetchReleases() {
    const errors = [];
    for (const source of SOURCES) {
      const cred = await credential(source);
      if (!cred) continue;
      try {
        const releases = await github.listReleases(repo, { token: cred.token, userAgent });
        if (source === 'anonymous') state.needsAuth = null;
        return { releases, cred };
      } catch (e) {
        const c = github.classifyError(e, cred.source, repo);
        errors.push({ ...c, source: cred.source });
        if (source === 'anonymous') state.needsAuth = c.code === 'auth-required' || e.status === 401 ? 'private' : c.code === 'rate-limited' ? 'rate-limited' : null;
        if (!c.tryNext) break;
      }
    }
    // The most useful explanation: what a signed-in source said, else the anonymous one.
    const best = errors.find(e => e.source !== 'anonymous') || errors[0];
    throw Object.assign(new Error(best ? best.message : 'Update check failed'), { code: best && best.code });
  }

  function check({ manual = false } = {}) {
    if (off) return Promise.resolve(publicState());
    if (['downloading', 'verifying', 'installing', 'restart'].includes(state.phase)) return Promise.resolve(publicState());
    if (checking) return checking;
    checking = (async () => {
      state.phase = 'checking'; emit();
      try {
        await detect();
        const { releases, cred } = await fetchReleases();
        state.authSource = cred.source;
        const pick = pickRelease(releases, { channel: settings.channel, current: app.getVersion() });
        state.effectiveChannel = pick.channel;
        if (pick.newer) {
          const r = pick.latest.release;
          state.release = r;
          state.available = { version: pick.latest.version, name: r.name || pick.latest.version, prerelease: !!r.prerelease, notesUrl: r.html_url, publishedAt: r.published_at, body: String(r.body || '').slice(0, 4000) };
          state.phase = 'available';
          if (manual) state.dismissedVersion = null;
          settings.lastCheck = { at: Date.now(), ok: true, message: `Prompter ${pick.latest.version} is available`, latest: pick.latest.version };
        } else {
          state.available = null; state.release = null;
          state.phase = 'none';
          settings.lastCheck = { at: Date.now(), ok: true, message: `Up to date (${app.getVersion()})`, latest: pick.latest ? pick.latest.version : null };
        }
        state.error = null;
      } catch (e) {
        state.phase = state.available ? 'available' : 'idle';
        settings.lastCheck = { at: Date.now(), ok: false, message: e.message, code: e.code || 'error' };
        console.warn('[updater] check failed:', e.message);
      }
      saveSettings();
      emit();
      return publicState();
    })().finally(() => {
      checking = null;
      if (settings.autoInstall && state.phase === 'available' && installInfo && AUTO_KINDS.includes(installInfo.kind)) {
        installUpdate({ auto: true }).catch(() => {});
      }
    });
    return checking;
  }

  function schedule() {
    for (const t of timers) clearTimeout(t), clearInterval(t);
    timers = [];
    if (off || !settings.autoCheck) return;
    const a = setTimeout(() => check().catch(() => {}), FIRST_CHECK_MS);
    const b = setInterval(() => check().catch(() => {}), EVERY_MS);
    a.unref && a.unref(); b.unref && b.unref();
    timers = [a, b];
  }

  // ---------- download + verify ----------

  const assetSrc = (cred, asset) => github.assetDownloadUrl(repo, asset, { anonymous: !cred.token });

  // A dropped or stalled download is tried again (3 tries in all) before it becomes an error; an
  // HTTP error answer (403, 404...) is not retried.
  async function fetchAsset(cred, asset, dest, onProgress, { tries = 3, stallMs } = {}) {
    for (let i = 1; ; i++) {
      try {
        await http.download(assetSrc(cred, asset), dest, {
          token: cred.token, headers: github.assetHeaders(userAgent), maxBytes: (asset.size || 0) + 1024 * 1024,
          onProgress, stallMs,
        });
        break;
      } catch (e) {
        if (i >= tries || e instanceof http.HttpError || !/^(ESTALLED|ECONNRESET|ETIMEDOUT|ESHORT|EPIPE|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH)$/.test(e.code || '')) throw e;
      }
    }
    const size = fs.statSync(dest).size;
    if (asset.size && size !== asset.size) throw new Error(`${asset.name} downloaded with the wrong size`);
  }

  async function fetchText(cred, asset) {
    if (asset.size > 1024 * 1024) throw new Error(`${asset.name} is unexpectedly large`);
    return http.getText(assetSrc(cred, asset), { token: cred.token, headers: github.assetHeaders(userAgent), limit: 1024 * 1024 });
  }

  async function checkSha256(file, sums, name) {
    const want = expectedSha256(sums, name);
    const got = await verify.sha256File(file);
    if (!sameDigest(got, want)) throw new Error(`${name} does not match the release's checksum. It was not installed.`);
  }

  async function checkSignature(file, opts) {
    const sig = await verify.authenticode(file, opts);
    const ok = verify.signatureAcceptable(sig);
    if (!ok.ok) throw new Error(`The downloaded update is not signed by ${verify.SIGNER} (${ok.reason}). It was not installed.`);
  }

  /** The credential source that worked for the last check (tokens re-read, never cached). */
  async function credentialFor(source) {
    return (SOURCES.includes(source) && await credential(source)) || credential('anonymous');
  }

  async function confirm(message, detail, ok) {
    const w = getWindow();
    const r = await dialog.showMessageBox(w || undefined, { type: 'question', buttons: [ok, 'Cancel'], defaultId: 0, cancelId: 1, message, detail, noLink: true });
    return r.response === 0;
  }

  async function installUpdate({ auto = false } = {}) {
    if (off || !state.release || !state.available) throw new Error('No update to install');
    if (['downloading', 'verifying', 'installing'].includes(state.phase)) return publicState();
    if (state.phase === 'restart') { restartNow(); return publicState(); }
    const info = await detect();
    if (auto && !AUTO_KINDS.includes(info.kind)) return publicState();
    state.auto = auto;
    const release = state.release;
    const version = state.available.version;
    if (!install.canSelfInstall(info.kind)) {
      // A tarball, an unpacked tree, running from source: the release page is the way.
      openNotes();
      return publicState();
    }
    const work = path.join(dir, 'download');
    try {
      fs.rmSync(work, { recursive: true, force: true });
      fs.mkdirSync(work, { recursive: true });
      state.phase = 'downloading'; state.error = null; state.progress = { received: 0, total: 0 }; emit();
      const cred = await credentialFor(state.authSource || 'anonymous');
      const sel = assets.selectAssets(release, { platform: process.platform, arch: process.arch, kind: install.assetKind(info.kind) });
      if (!sel.checksum) throw new Error(`Release ${version} has no ${assets.CHECKSUM_ASSET}, so its downloads can't be verified. Not installing.`);
      const sums = await fetchText(cred, sel.checksum);
      const progress = total => (received) => { state.progress = { received, total }; emit(true); };

      // Windows + Squirrel feed in the release: let Update.exe apply the full package.
      if (info.kind === 'squirrel' && sel.squirrelReleases) {
        const relText = await fetchText(cred, sel.squirrelReleases);
        const relFile = path.join(work, 'RELEASES.download');
        fs.writeFileSync(relFile, relText);
        await checkSha256(relFile, sums, sel.squirrelReleases.name);
        const full = assets.pickSquirrelFull(assets.parseSquirrelReleases(relText));
        const pkgAsset = full && assets.assetByName(release, assets.squirrelAssetName(process.arch, full.file));
        if (pkgAsset) {
          const feed = path.join(work, 'feed');
          fs.mkdirSync(feed);
          const pkg = path.join(feed, full.file);
          await fetchAsset(cred, pkgAsset, pkg, progress(pkgAsset.size));
          state.phase = 'verifying'; emit();
          await checkSha256(pkg, sums, pkgAsset.name);
          if ((await verify.sha1File(pkg)) !== full.sha1 || fs.statSync(pkg).size !== full.size) throw new Error('The update package does not match its RELEASES entry. It was not installed.');
          await checkSignature(pkg, { zipEntry: `lib/net45/${path.basename(process.execPath)}`, tmpDir: work });
          fs.writeFileSync(path.join(feed, 'RELEASES'), `${full.sha1} ${full.file} ${full.size}`);
          state.phase = 'installing'; emit();
          await install.squirrelApply(info.detail.updateExe, feed);
          // Squirrel installs side by side; the stub starts the new version from the next launch.
          if (auto) { readyToRestart(version); return publicState(); }
          app.relaunch({ execPath: info.detail.updateExe, args: ['--processStart', path.basename(process.execPath)] });
          app.quit();
          return publicState();
        }
        // No package for this arch: fall through to the Setup exe.
      }

      if (!sel.installer) throw new Error(`Release ${version} has no ${sel.wanted || 'installer for this platform'}.`);
      // The Windows Setup exe (no Squirrel package for this arch) needs the app to quit: ask.
      if (auto && info.kind === 'squirrel') { state.phase = 'available'; state.auto = false; state.progress = null; emit(); return publicState(); }
      const file = path.join(work, sel.installer.name);
      await fetchAsset(cred, sel.installer, file, progress(sel.installer.size));
      state.phase = 'verifying'; emit();
      await checkSha256(file, sums, sel.installer.name);

      if (process.platform === 'win32') {
        await checkSignature(file, {});
        state.phase = 'installing'; emit();
        // Setup runs once this process has exited (Electron's relauncher waits for it), installs
        // next to the current version and starts the new one.
        app.relaunch({ execPath: file, args: [] });
        app.quit();
      } else if (info.kind === 'appimage') {
        state.phase = 'installing'; emit();
        await install.replaceAppImage(file, info.detail.file);
        fs.rmSync(file, { force: true });
        if (auto) { readyToRestart(version); return publicState(); }
        app.relaunch({ execPath: info.detail.file, args: [] });
        app.quit();
      } else if (info.kind === 'linux-dir') {
        // A per-user unpacked install (~/.local/opt/Prompter): unpack the verified tarball next
        // to it and swap the folders, then start the same path again.
        state.phase = 'installing'; emit();
        // Unpack now; the folder is swapped when the app quits, so the running copy keeps every
        // file it may still load.
        const staged = await install.stageLinuxDir(file, info.detail.dir, { exeName: path.basename(process.execPath) });
        fs.rmSync(file, { force: true });
        pending = { dir: info.detail.dir, staged, folder: folderId(info.detail.dir) };
        if (auto) { readyToRestart(version); return publicState(); }
        restartNow();
      } else if (info.kind === 'deb' || info.kind === 'rpm') {
        const argv = install.packageInstallArgv(info.kind, file);
        if (!argv) throw new Error(`No package manager found to install ${sel.installer.name}.`);
        const ok = await confirm(`Install Prompter ${version}?`, `Prompter will ask for administrator rights to run:\n\npkexec ${argv.join(' ')}\n\nand then restart.`, 'Install');
        if (!ok) { state.phase = 'available'; state.progress = null; emit(); return publicState(); }
        state.phase = 'installing'; emit();
        await install.pkexec(argv);
        app.relaunch();
        app.quit();
      } else if (info.kind === 'mac') {
        // Copy the new app next to this one now; quitting swaps them (applyPendingSync) and the
        // restart opens the new one. Chat turns that are running carry on through the restart.
        state.phase = 'installing'; emit();
        const { staged } = await install.stageMacBundle(file, info.detail.bundle, { stagingDir: path.join(dir, 'staging') });
        fs.rmSync(file, { force: true });
        pending = { mac: true, bundle: info.detail.bundle, staged, folder: folderId(info.detail.bundle) };
        if (auto) { readyToRestart(version); return publicState(); }
        const ok = await confirm(`Restart Prompter ${version} now?`, 'The new version is ready. Prompter restarts in a moment; chats that are running carry on. If you restart later, it is installed when Prompter quits.', 'Restart Now');
        if (!ok) { readyToRestart(version); return publicState(); }
        restartNow();
      } else if (info.kind === 'mac-dmg') {
        const err = await shell.openPath(file);
        if (err) throw new Error(err);
        state.phase = 'ready'; state.progress = null; emit();
        await dialog.showMessageBox(getWindow() || undefined, { type: 'info', message: 'Drag Prompter to Applications', detail: `The verified Prompter ${version} disk image is open. Quit Prompter, then drag Prompter into Applications and replace the old copy.` });
      }
      return publicState();
    } catch (e) {
      // A background attempt that fails goes back to the ordinary offer, with the reason.
      state.phase = 'error'; state.error = e.message; state.progress = null; state.auto = false;
      console.warn('[updater] install failed:', e.message);
      emit();
      return publicState();
    }
  }

  function restartNow() {
    try { applyPendingSync(); } catch (e) { state.phase = 'error'; state.error = e.message; emit(); return; }
    app.relaunch();
    app.quit();
  }

  // What changed between the version running and the one on offer: the site's changelog page shows
  // every release in that range (a release's own notes only cover that one release).
  const CHANGELOG_PAGE = 'https://roe69.github.io/prompter/changelog/';
  function openNotes() {
    const to = (state.available && state.available.version) || state.installed;
    const from = app.getVersion();
    const ok = v => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v);
    if (ok(to) && ok(from)) { shell.openExternal(`${CHANGELOG_PAGE}?from=${from}&to=${to}`); return; }
    const url = state.available && state.available.notesUrl;
    if (typeof url === 'string' && /^https:\/\/github\.com\//.test(url)) shell.openExternal(url);
  }

  async function handle(op, arg) {
    switch (op) {
      case 'state': await Promise.all([detect(), refreshGh(false)]); return publicState();
      case 'check': return check({ manual: true });
      case 'install': return installUpdate();
      case 'restart': if (state.phase === 'restart') restartNow(); return publicState();
      case 'notes': openNotes(); return publicState();
      case 'dismiss':
        if (state.available) state.dismissedVersion = state.available.version;
        if (state.phase === 'error') state.phase = state.available ? 'available' : 'idle';
        emit(); return publicState();
      case 'prefs': {
        const p = arg && typeof arg === 'object' ? arg : {};
        let recheck = false;
        if (p.channel != null) {
          if (!CHANNELS.includes(p.channel)) throw new Error('Unknown channel');
          recheck = p.channel !== settings.channel;
          settings.channel = p.channel;
          // The offer from the other channel no longer applies.
          if (recheck && !['downloading', 'verifying', 'installing'].includes(state.phase)) { state.available = null; state.release = null; if (state.phase === 'available') state.phase = 'idle'; }
        }
        if (p.autoCheck != null) settings.autoCheck = !!p.autoCheck;
        if (p.autoInstall != null) settings.autoInstall = !!p.autoInstall;
        saveSettings(); schedule();
        if (recheck) check().catch(() => {});
        emit(); return publicState();
      }
      case 'setToken': tokens.save(arg); emit(); return check({ manual: true });
      case 'clearToken': tokens.clear(); emit(); return publicState();
      default: throw new Error('unknown updates op');
    }
  }

  // PROMPTER_UPDATE_DEMO=1, unpackaged runs only: walk the window through an update's states
  // (available, background download with progress, verifying, preparing, restart) every 25 s, to
  // look at the update UI without a release. Clicks do nothing.
  if (!app.isPackaged && process.env.PROMPTER_UPDATE_DEMO) {
    let t0 = Date.now();
    const demo = () => {
      const s = (Date.now() - t0) / 1000 % 25, base = { ...publicState(), enabled: true, offReason: null, available: { version: '9.9.9', prerelease: false }, error: null, dismissed: false };
      if (s < 4) return { ...base, phase: 'available', auto: false, progress: null };
      if (s < 14) return { ...base, phase: 'downloading', auto: true, progress: { received: Math.round((s - 4) / 10 * 136e6), total: 136e6 } };
      if (s < 16) return { ...base, phase: 'verifying', auto: true, progress: null };
      if (s < 18) return { ...base, phase: 'installing', auto: true, progress: null };
      return { ...base, phase: 'restart', auto: true, installed: '9.9.9', progress: null };
    };
    return {
      start() { const t = setInterval(() => send('prompter:update-state', demo()), 500); t.unref && t.unref(); },
      check: async () => { t0 = Date.now(); return demo(); },
      handle: async () => demo(),
      state: demo,
    };
  }

  return {
    start() { schedule(); },
    check: () => check({ manual: true }),
    handle,
    state: publicState,
  };
}

module.exports = { createUpdater };
