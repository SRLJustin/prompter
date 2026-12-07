'use strict';
// How this copy of Prompter was installed, and how each kind replaces itself.
//
//   squirrel   Windows, installed by Setup (Update.exe next to app-<version>\): Update.exe
//              --update=<local folder holding RELEASES + the full .nupkg>, then
//              Update.exe --processStart Prompter.exe once this process has exited.
//   win-other  Windows without Update.exe (an unpacked build): run the downloaded Setup.
//   appimage   $APPIMAGE: write the new AppImage next to the old one, rename over it, relaunch.
//   deb / rpm  the package manager owns the executable: pkexec apt-get/dpkg or dnf/rpm.
//   linux-dir  an unpacked tree the user owns and can write, e.g. the per-user install in
//              ~/.local/opt/Prompter (no root): unpack the release tarball next to it, swap the
//              two folders with rename(), relaunch.
//   linux      anything else on Linux (an unpacked tree Prompter can't write): download link only.
//   mac        an .app bundle: copy the app out of the DMG next to this one while Prompter runs,
//              swap the two bundles with rename() as it quits, relaunch. The old bundle is kept
//              for a day (chat turns and their bridges carry on running from it).
//   mac-dmg    the bundle can't be replaced in place (read-only, translocated): open the DMG.

// Inside Electron, 'fs' treats *.asar files as folders, so a check for resources/app.asar being
// a file (and the folder swap that moves app.asar) needs the unpatched module.
const fs = (() => { try { return process.versions.electron ? require('original-fs') : require('fs'); } catch { return require('fs'); } })();
const path = require('path');
const { execFile, spawn } = require('child_process');

function run(cmd, args, opts = {}) {
  return new Promise(resolve => {
    try {
      execFile(cmd, args, { timeout: opts.timeout || 10000, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err }));
    } catch (error) { resolve({ code: -1, stdout: '', stderr: '', error }); }
  });
}

// Where programs that run as root (pkexec and the package managers it runs) are looked up. Not
// $PATH: a user-writable folder on it (~/.local/bin) could otherwise put its own "apt-get"
// behind the administrator prompt.
const SYSTEM_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/** Find an executable on PATH (or the usual system dirs). Linux/macOS only. */
function which(name, env = process.env) {
  const dirs = [...String(env.PATH || '').split(path.delimiter), ...SYSTEM_DIRS];
  for (const d of dirs) {
    if (!d || !path.isAbsolute(d)) continue;
    const p = path.join(d, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

/** The .app bundle that contains execPath, or null. */
function macBundle(execPath) {
  const m = /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath);
  return m ? m[1] : null;
}

/** Squirrel's Update.exe for this install, if there is one. */
function squirrelUpdateExe(execPath) {
  return path.resolve(path.dirname(execPath), '..', 'Update.exe');
}

/**
 * @returns {Promise<{ kind: string, detail?: object }>}
 */
async function detectInstall({ platform = process.platform, execPath = process.execPath, env = process.env, packaged = true } = {}) {
  if (!packaged) return { kind: 'source' };
  if (platform === 'win32') {
    const updateExe = squirrelUpdateExe(execPath);
    return fs.existsSync(updateExe) ? { kind: 'squirrel', detail: { updateExe } } : { kind: 'win-other' };
  }
  if (platform === 'darwin') {
    const bundle = macBundle(execPath);
    if (!bundle) return { kind: 'mac-dmg' };
    if (bundle.includes('/AppTranslocation/')) return { kind: 'mac-dmg', detail: { bundle, why: 'translocated' } };
    try { fs.accessSync(path.dirname(bundle), fs.constants.W_OK); fs.accessSync(bundle, fs.constants.W_OK); }
    catch { return { kind: 'mac-dmg', detail: { bundle, why: 'read-only' } }; }
    return { kind: 'mac', detail: { bundle } };
  }
  if (platform === 'linux') {
    // $APPIMAGE is set by the AppImage runtime, which also mounts the image at $APPDIR and runs
    // us from inside it. Both must agree before the file it names is overwritten.
    if (env.APPIMAGE && path.isAbsolute(env.APPIMAGE) && env.APPDIR && path.isAbsolute(env.APPDIR)
      && execPath.startsWith(env.APPDIR.replace(/\/+$/, '') + '/')) {
      try { if (fs.statSync(env.APPIMAGE).isFile()) return { kind: 'appimage', detail: { file: env.APPIMAGE } }; } catch {}
    }
    let real = execPath;
    try { real = fs.realpathSync(execPath); } catch {}
    const dpkg = which('dpkg-query', env);
    if (dpkg && (await run(dpkg, ['-S', real])).code === 0) return { kind: 'deb' };
    const rpm = which('rpm', env);
    if (rpm && (await run(rpm, ['-qf', real])).code === 0) return { kind: 'rpm' };
    const dir = linuxDirInstall(real);
    if (dir) return { kind: 'linux-dir', detail: { dir } };
    return { kind: 'linux' };
  }
  return { kind: 'unsupported' };
}

/**
 * The folder of an unpacked Linux build this user may replace, or null: the executable's own
 * folder holds resources/app.asar, and the user owns and can write both it and its parent (the
 * swap renames the folder). Root-owned trees (/opt from a tarball unpacked with sudo) are left
 * to the download link.
 */
function linuxDirInstall(realExec, { uid = typeof process.getuid === 'function' ? process.getuid() : -1 } = {}) {
  if (!path.isAbsolute(realExec)) return null;
  const dir = path.dirname(realExec);
  const parent = path.dirname(dir);
  if (dir === parent) return null;
  try {
    if (!fs.statSync(path.join(dir, 'resources', 'app.asar')).isFile()) return null;
    const st = fs.statSync(dir);
    if (!st.isDirectory() || st.uid !== uid) return null;
    fs.accessSync(dir, fs.constants.W_OK);
    fs.accessSync(parent, fs.constants.W_OK);
    return dir;
  } catch { return null; }
}

/** The installer asset kind (assets.installerAssetName's `kind`) for an install kind. */
function assetKind(kind) {
  return { appimage: 'appimage', deb: 'deb', rpm: 'rpm', 'linux-dir': 'tarball' }[kind] || undefined;
}

/** Whether the app can install this kind itself (else it offers a download link). */
function canSelfInstall(kind) {
  return ['squirrel', 'win-other', 'appimage', 'linux-dir', 'deb', 'rpm', 'mac', 'mac-dmg'].includes(kind);
}

// ---------- Linux packages ----------

/** An executable in the system folders only (for anything run as root). */
function whichSystem(name) {
  return which(name, { PATH: SYSTEM_DIRS.join(path.delimiter) });
}

/**
 * The argv (without pkexec) that installs a downloaded package, or null if no tool is found.
 * @param {'deb'|'rpm'} kind
 * @param {(name: string) => string|null} find - whichSystem()
 */
function packageInstallArgv(kind, file, find = whichSystem) {
  if (!path.isAbsolute(file)) throw new Error('package path must be absolute');
  if (kind === 'deb') {
    const apt = find('apt-get');
    if (apt) return [apt, 'install', '-y', '--no-install-recommends', file];
    const dpkg = find('dpkg');
    return dpkg ? [dpkg, '-i', file] : null;
  }
  if (kind === 'rpm') {
    const dnf = find('dnf');
    if (dnf) return [dnf, 'install', '-y', file];
    const zypper = find('zypper');
    if (zypper) return [zypper, '--non-interactive', 'install', '--allow-unsigned-rpm', file];
    const rpm = find('rpm');
    return rpm ? [rpm, '-U', '--replacepkgs', file] : null;
  }
  return null;
}

/** Run argv as root through pkexec (one graphical PolicyKit prompt). */
function pkexec(argv) {
  const pk = whichSystem('pkexec');
  if (!pk) return Promise.reject(new Error('pkexec is not installed, so Prompter cannot ask for administrator rights. Install the downloaded package yourself.'));
  return new Promise((resolve, reject) => {
    const child = spawn(pk, argv, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { if (err.length < 4000) err += d; });
    child.on('error', e => reject(new Error(`pkexec could not start: ${e.message}`)));
    child.on('close', code => {
      if (code === 0) return resolve();
      // 126: the user dismissed the dialog (or no polkit agent); 127: not authorized.
      if (code === 126 || code === 127) return reject(new Error('Administrator rights were not granted, so the package was not installed.'));
      reject(new Error(`The package manager failed (exit ${code}): ${err.trim().split('\n').slice(-2).join(' ')}`));
    });
  });
}

// ---------- AppImage ----------

/** The temp file the new AppImage is written to: same directory, so rename() is atomic. */
function appImageStagingPath(target, pid = process.pid) {
  return path.join(path.dirname(target), `.${path.basename(target)}.update-${pid}`);
}

/** Copy src next to target and rename it over target. Throws a readable error if the folder is read-only. */
async function replaceAppImage(src, target) {
  const tmp = appImageStagingPath(target);
  try {
    // EXCL: never write through a file or link already at the staging name.
    await fs.promises.rm(tmp, { force: true });
    await fs.promises.copyFile(src, tmp, fs.constants.COPYFILE_EXCL);
    await fs.promises.chmod(tmp, 0o755);
    const fh = await fs.promises.open(tmp, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    await fs.promises.rename(tmp, target);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    if (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS') throw new Error(`Prompter can't write to ${path.dirname(target)}. Download the new AppImage and replace it yourself.`);
    throw e;
  }
}

// ---------- unpacked Linux folder ----------

/** The sibling folders the swap uses: same parent, so rename() is atomic. */
function linuxDirPaths(dir, pid = process.pid) {
  const parent = path.dirname(dir), base = path.basename(dir);
  return { staging: path.join(parent, `.${base}.update-${pid}`), old: path.join(parent, `.${base}.old-${pid}`) };
}

/**
 * Unpack a verified release tarball (the unpacked tree at its root, or under one top folder) next
 * to dir, check it holds exeName and resources/app.asar, and swap it in: dir -> old, new -> dir,
 * old deleted. If the second rename fails the old folder is put back. The running process keeps
 * its open files from the old tree until it quits.
 */
async function replaceLinuxDir(tarball, dir, { exeName, pid = process.pid, tar = whichSystem('tar') } = {}) {
  const staged = await stageLinuxDir(tarball, dir, { exeName, pid, tar });
  swapLinuxDirSync(dir, staged);
  await fs.promises.rm(staged.staging, { recursive: true, force: true }).catch(() => {});
  await fs.promises.rm(staged.old, { recursive: true, force: true }).catch(() => {});
}

const writeError = (e, dir) => (e && (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS'))
  ? new Error(`Prompter can't write to ${path.dirname(dir)}. Download the new version and unpack it yourself.`) : e;

/**
 * Unpack and check a verified release tarball next to dir, without touching dir. Returns
 * { root, staging, old } for swapLinuxDirSync. The running app keeps working from dir meanwhile.
 */
async function stageLinuxDir(tarball, dir, { exeName, pid = process.pid, tar = whichSystem('tar') } = {}) {
  if (!path.isAbsolute(dir) || !path.isAbsolute(tarball)) throw new Error('paths must be absolute');
  if (!exeName || exeName.includes('/')) throw new Error('invalid executable name');
  if (!tar) throw new Error('tar is not installed, so Prompter cannot unpack the update. Download it from the release page.');
  const { staging, old } = linuxDirPaths(dir, pid);
  try {
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.mkdir(staging, { mode: 0o755 });
    const r = await run(tar, ['-xzf', tarball, '-C', staging, '--no-same-owner'], { timeout: 180000 });
    if (r.code !== 0) throw new Error(`Unpacking the update failed: ${(r.stderr || (r.error && r.error.message) || '').trim().split('\n').slice(-1)[0]}`);
    let root = staging;
    const top = await fs.promises.readdir(staging);
    if (top.length === 1 && (await fs.promises.lstat(path.join(staging, top[0]))).isDirectory()) root = path.join(staging, top[0]);
    for (const need of [exeName, path.join('resources', 'app.asar')]) {
      const st = await fs.promises.lstat(path.join(root, need)).catch(() => null);
      if (!st || !st.isFile()) throw new Error(`The update has no ${need}. It was not installed.`);
    }
    return { root, staging, old };
  } catch (e) {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw writeError(e, dir);
  }
}

/**
 * Swap a staged tree in: dir -> old, root -> dir (put back if the second rename fails).
 * Synchronous so it can run while the app quits. The caller removes staging and old.
 */
function swapLinuxDirSync(dir, { root, old }) {
  try {
    fs.rmSync(old, { recursive: true, force: true });
    fs.renameSync(dir, old);
    try { fs.renameSync(root, dir); }
    catch (e) { try { fs.renameSync(old, dir); } catch {} throw e; }
  } catch (e) { throw writeError(e, dir); }
}

/** Remove folders after this process exits (a detached rm), for cleanup during quit. */
function removeLater(paths) {
  const list = paths.filter(p => typeof p === 'string' && path.isAbsolute(p));
  if (!list.length) return;
  try { spawn('/bin/rm', ['-rf', '--', ...list], { detached: true, stdio: 'ignore' }).unref(); } catch {}
}

// ---------- macOS ----------
// The new bundle is copied out of the verified DMG next to the installed one while Prompter still
// runs (stageMacBundle); quitting swaps the two with rename() (swapMacBundleSync), which takes
// milliseconds, so there is never a moment without a Prompter.app to open. (A helper used to mount
// the DMG, verify and copy it only after Prompter had quit: for tens of seconds there was no app,
// or a half-replaced one, and opening Prompter then did nothing.) The old bundle is moved into the
// updater folder instead of being deleted: chat turns keep running across the restart, and their
// `Prompter --mcp` bridges run from it. removeOldMacBundles() deletes it a day later.

const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const lastLine = r => (r.stderr || (r.error && r.error.message) || '').trim().split('\n').slice(-1)[0];
// Staged and kept-aside copies get names macOS does not take for apps (hidden, no .app): it
// registers every *.app it finds in /Applications, so `Prompter.app.update-<pid>` used to show up
// as another Prompter in System Settings (Screen Recording and the like), where a permission given
// to it never reached the real app. The staged copy only becomes an app when renamed into place.
const macStagingPath = (bundle, pid = process.pid) => path.join(path.dirname(bundle), `.${path.basename(bundle, '.app')}.update-${pid}`);

/**
 * Copy Prompter.app out of a verified DMG for the swap. Resolves with { staged }. Into `stagingDir`
 * (the updater's folder) when that is on the same volume as the bundle, so the swap stays a rename:
 * macOS scans Applications folders and registered even a hidden copy's helper apps there. Else
 * beside the bundle as .<name>.update-<pid>.
 */
/** The Apple team id in codesign -dv output, or null (ad-hoc or unsigned: "TeamIdentifier=not set"). */
function parseTeamId(text) {
  const m = /^TeamIdentifier=(.+)$/m.exec(String(text || ''));
  return m && /^[A-Z0-9]{10}$/.test(m[1].trim()) ? m[1].trim() : null;
}
async function macTeamId(bundle) {
  const r = await run('/usr/bin/codesign', ['-dv', '--verbose=2', bundle], { timeout: 60000 });
  return parseTeamId(r.stderr + '\n' + r.stdout);
}
/**
 * Once this copy of Prompter is signed with a Developer ID, an update must be too, by the same
 * team, with a signature that verifies over the whole bundle. (An ad-hoc copy has no team to
 * compare with; its updates are still checked against the release's sha256 sums.)
 */
async function checkMacSignature(staged, current, { teamOf = macTeamId, verifyRun = run } = {}) {
  const want = await teamOf(current);
  if (!want) return { checked: false };
  const v = await verifyRun('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged], { timeout: 300000 });
  if (v.code !== 0) throw new Error(`The update's signature does not verify (${lastLine(v)}). It was not installed.`);
  const got = await teamOf(staged);
  if (got !== want) throw new Error(`The update is signed by ${got ? 'team ' + got : 'no Developer ID'}, not ${want}. It was not installed.`);
  return { checked: true, team: got };
}

async function stageMacBundle(dmg, bundle, { pid = process.pid, stagingDir = null } = {}) {
  if (!path.isAbsolute(dmg) || !path.isAbsolute(bundle)) throw new Error('paths must be absolute');
  let staged = macStagingPath(bundle, pid);
  if (stagingDir && path.isAbsolute(stagingDir)) {
    try {
      await fs.promises.mkdir(stagingDir, { recursive: true });
      if ((await fs.promises.stat(stagingDir)).dev === (await fs.promises.stat(path.dirname(bundle))).dev) staged = path.join(stagingDir, `Prompter-${pid}.staged`);
    } catch {}
  }
  const mnt = await fs.promises.mkdtemp(path.join(require('os').tmpdir(), 'prompter-update-'));
  let attached = false;
  try {
    await fs.promises.rm(staged, { recursive: true, force: true });
    // The DMG's sha256 was checked against the release's checksums: no second check by hdiutil.
    const a = await run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-noverify', '-mountpoint', mnt, dmg], { timeout: 120000 });
    if (a.code !== 0) throw new Error(`Could not open the update's disk image: ${lastLine(a)}`);
    attached = true;
    const src = path.join(mnt, 'Prompter.app');
    if (!fs.existsSync(path.join(src, 'Contents', 'MacOS', 'Prompter'))) throw new Error('The update disk image has no Prompter.app. It was not installed.');
    const c = await run('/usr/bin/ditto', [src, staged], { timeout: 300000 });
    if (c.code !== 0) throw new Error(`Copying the update failed: ${lastLine(c)}`);
    await checkMacSignature(staged, bundle);
    await run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', staged], { timeout: 60000 });
    return { staged };
  } catch (e) {
    await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => {});
    throw writeError(e, path.dirname(bundle));
  } finally {
    if (attached) {
      const d = await run('/usr/bin/hdiutil', ['detach', mnt, '-quiet'], { timeout: 60000 });
      if (d.code !== 0) await run('/usr/bin/hdiutil', ['detach', mnt, '-force', '-quiet'], { timeout: 60000 });
    }
    await fs.promises.rmdir(mnt).catch(() => {});
  }
}

/**
 * Swap a staged bundle in while the app quits: bundle -> oldDir/Prompter-<time>.old, staged ->
 * bundle (the old one is put back if that fails). The running process keeps its files. Returns
 * where the old bundle went.
 */
function swapMacBundleSync(bundle, staged, oldDir) {
  let old = path.join(oldDir, `Prompter-${Date.now()}.old`);
  try {
    fs.mkdirSync(oldDir, { recursive: true });
    try { fs.renameSync(bundle, old); }
    catch (e) {
      if (e.code !== 'EXDEV') throw e;
      old = path.join(path.dirname(bundle), `.${path.basename(bundle, '.app')}.old-${process.pid}`); // the updater folder is on another volume: keep it beside
      fs.renameSync(bundle, old);
    }
    try { fs.renameSync(staged, bundle); }
    catch (e) { try { fs.renameSync(old, bundle); } catch {} throw e; }
  } catch (e) { throw writeError(e, path.dirname(bundle)); }
  // LaunchServices keeps what it read from the old Info.plist until it looks at the bundle again.
  // It also follows the old bundle to where it was moved and keeps it (and its helper apps)
  // registered there, a second "Prompter" for the Dock and Open With: unregister it, with its
  // helpers (-R; it prints a harmless scan error), then collect what is gone.
  try { const r = spawn('/bin/sh', ['-c', '"$0" -u "$2"; "$0" -R -u "$2"; "$0" -f "$1"; "$0" -gc', LSREGISTER, bundle, old], { detached: true, stdio: 'ignore' }); r.on('error', () => {}); r.unref(); } catch {}
  return old;
}

/**
 * Delete old bundles (oldDir/Prompter-<time>.old, .<name>.old-* beside the app) moved aside over a
 * day ago, and staged copies (.<name>.update-<pid>) whose Prompter is gone; also those named the
 * way 0.1.13-0.1.16 named them (Prompter-<time>.app, <bundle>.old-*, <bundle>.update-*). Not "nothing runs from it": a
 * process keeps the path it was started with (ps shows /Applications/Prompter.app for a bridge
 * that runs from the moved bundle), so that cannot be told; a chat turn lasts far less than a day.
 */
async function removeOldMacBundles(oldDir, bundle, { maxAgeMs = 24 * 3600 * 1000, now = Date.now(), stagingDir = null } = {}) {
  const parent = path.dirname(bundle), base = path.basename(bundle);
  const list = [];
  const old = async p => { const st = await fs.promises.lstat(p).catch(() => null); return !!st && now - st.mtimeMs > maxAgeMs; };
  for (const n of await fs.promises.readdir(oldDir).catch(() => [])) {
    const t = /^Prompter-(\d+)\.(?:app|old)$/.exec(n);
    if (t ? now - Number(t[1]) > maxAgeMs : n.endsWith('.app') && await old(path.join(oldDir, n))) list.push(path.join(oldDir, n));
  }
  const name = path.basename(bundle, '.app');
  const isOld = n => n.startsWith(base + '.old-') || n.startsWith(`.${name}.old-`);
  const stagedPid = n => { const m = /^(?:.+\.app|\..+)\.update-(\d+)$/.exec(n); return m && (n.startsWith(base + '.update-') || n.startsWith(`.${name}.update-`)) ? Number(m[1]) : null; };
  for (const n of await fs.promises.readdir(parent).catch(() => [])) {
    if (isOld(n) && await old(path.join(parent, n))) list.push(path.join(parent, n));
    const pid = stagedPid(n);
    if (pid && pid !== process.pid) { let alive = false; try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } if (!alive) list.push(path.join(parent, n)); }
  }
  // Copies staged in the updater's folder (Prompter-<pid>.staged) whose Prompter is gone.
  for (const n of stagingDir ? await fs.promises.readdir(stagingDir).catch(() => []) : []) {
    const m = /^Prompter-(\d+)\.staged$/.exec(n);
    if (m && Number(m[1]) !== process.pid) { let alive = false; try { process.kill(Number(m[1]), 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } if (!alive) list.push(path.join(stagingDir, n)); }
  }
  for (const p of list) await fs.promises.rm(p, { recursive: true, force: true }).catch(() => {});
  return list;
}

// ---------- Windows ----------

/** Apply a local Squirrel feed folder (RELEASES + .nupkg). Resolves when Update.exe finishes. */
function squirrelApply(updateExe, feedDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(updateExe, [`--update=${feedDir}`], { windowsHide: true, stdio: 'ignore' });
    child.on('error', e => reject(new Error(`Update.exe could not start: ${e.message}`)));
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`Squirrel's Update.exe failed (exit ${code}). See SquirrelSetup.log in Prompter's install folder (%LOCALAPPDATA%\\Prompter).`)));
  });
}

module.exports = {
  stageLinuxDir, swapLinuxDirSync, removeLater, which, whichSystem, macBundle, squirrelUpdateExe, detectInstall, linuxDirInstall, linuxDirPaths, replaceLinuxDir, assetKind, canSelfInstall, packageInstallArgv, pkexec, appImageStagingPath, replaceAppImage, stageMacBundle, checkMacSignature, parseTeamId, swapMacBundleSync, removeOldMacBundles, macStagingPath, squirrelApply };
