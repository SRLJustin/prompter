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
//   mac        an .app bundle: a detached helper mounts the DMG, copies the app over this one
//              with ditto once Prompter has quit, and opens it again. Falls back to opening
//              the DMG for the user (drag to Applications) if it can't.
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

// Run detached as: /bin/sh <script> <pid> <dmg> <bundle> <log>. All values are positional
// arguments, never interpolated into the script.
const MAC_HELPER = `#!/bin/sh
# Prompter updater helper (written by electron/updater/install.js).
PID="$1"; DMG="$2"; APP="$3"; LOG="$4"
exec >>"$LOG" 2>&1
echo "update helper: waiting for pid $PID"
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i+1)); if [ "$i" -gt 600 ]; then echo "Prompter did not quit"; open "$DMG"; exit 1; fi
  sleep 0.2
done
MNT=$(mktemp -d "\${TMPDIR:-/tmp}/prompter-update.XXXXXX") || { open "$DMG"; exit 1; }
if ! hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$MNT" "$DMG"; then
  echo "could not mount $DMG"; rmdir "$MNT"; open "$DMG"; exit 1
fi
NEW="$APP.update.$$"; OLD="$APP.old.$$"; ok=0
rm -rf "$NEW"
if [ -d "$MNT/Prompter.app" ] && ditto "$MNT/Prompter.app" "$NEW"; then
  if mv "$APP" "$OLD"; then
    if mv "$NEW" "$APP"; then ok=1; rm -rf "$OLD"; else mv "$OLD" "$APP"; fi
  fi
fi
rm -rf "$NEW"
hdiutil detach "$MNT" -quiet || hdiutil detach "$MNT" -force -quiet
rmdir "$MNT" 2>/dev/null
if [ "$ok" = 1 ]; then
  xattr -dr com.apple.quarantine "$APP" 2>/dev/null
  echo "replaced $APP"; open "$APP"
else
  echo "could not replace $APP; opening the disk image instead"; open "$DMG"; exit 1
fi
`;

/** Start the helper detached; the caller quits the app right after. */
function startMacHelper({ dir, dmg, bundle }) {
  const script = path.join(dir, 'install-update.sh');
  fs.writeFileSync(script, MAC_HELPER, { mode: 0o700 });
  const child = spawn('/bin/sh', [script, String(process.pid), dmg, bundle, path.join(dir, 'install-update.log')], { detached: true, stdio: 'ignore' });
  child.unref();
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
  stageLinuxDir, swapLinuxDirSync, removeLater, which, whichSystem, macBundle, squirrelUpdateExe, detectInstall, linuxDirInstall, linuxDirPaths, replaceLinuxDir, assetKind, canSelfInstall, packageInstallArgv, pkexec, appImageStagingPath, replaceAppImage, MAC_HELPER, startMacHelper, squirrelApply };
