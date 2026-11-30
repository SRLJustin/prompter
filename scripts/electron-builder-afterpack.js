'use strict';
// electron-builder afterPack hook (Linux packages: AppImage, deb, rpm).
//
// Chromium's sandbox needs either a setuid-root chrome-sandbox helper or unprivileged user
// namespaces. AppImages can never carry a setuid helper (they run from a nosuid FUSE mount), and
// Ubuntu 23.10+ restricts unprivileged user namespaces through AppArmor, so there Electron aborts
// in C++ before any of our JavaScript runs ("The SUID sandbox helper binary was found, but is not
// configured correctly"). app.commandLine.appendSwitch() is too late and executableArgs only reach
// the .desktop entry, so - like RoeLite's installer - the real binary is renamed to <name>.bin and
// a wrapper takes its place.
//
// Unlike a blanket --no-sandbox, the wrapper keeps the sandbox whenever it can work: Prompter's
// browser pane loads arbitrary web pages, so the sandbox is only dropped when a quick namespace
// probe (or, without unshare(1), the kernel's userns sysctls) shows Chromium could not start it.
// PROMPTER_NO_SANDBOX=1 forces it off, =0 forces it on.

const fs = require('fs');
const path = require('path');
const { flip } = require('./packaging/fuses');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'linux') return;
  const exe = context.packager.executableName;
  // Fuses first, on the real Electron binary (see scripts/packaging/fuses.js).
  const real = path.join(context.appOutDir, `${exe}.bin`);
  await flip(fs.existsSync(real) ? real : path.join(context.appOutDir, exe), 'linux', null);
  installSandboxWrapper(context.appOutDir, exe);
};

function wrapperScript(exeName) {
  return [
    '#!/bin/sh',
    '# Prompter launcher: starts Electron with its sandbox unless this system cannot provide one.',
    'HERE="$(dirname "$(readlink -f "$0")")"',
    'want_flag() {',
    '  case "${PROMPTER_NO_SANDBOX:-}" in 1) return 0 ;; 0) return 1 ;; esac',
    '  # A setuid-root helper (deb/rpm installs) works everywhere.',
    '  if [ -u "$HERE/chrome-sandbox" ] && [ "$(stat -c %u "$HERE/chrome-sandbox" 2>/dev/null)" = 0 ]; then return 1; fi',
    '  # Otherwise Chromium needs user + pid + net namespaces with capabilities inside them. Probe',
    '  # exactly that (AppArmor can allow the user namespace yet deny the capabilities).',
    '  if command -v unshare >/dev/null 2>&1; then unshare -Urnpf true >/dev/null 2>&1 && return 1; return 0; fi',
    '  [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] && return 0',
    '  [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = 0 ] && return 0',
    '  [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null)" = 0 ] && return 0',
    '  return 1',
    '}',
    `if want_flag; then exec "$HERE/${exeName}.bin" --no-sandbox "$@"; fi`,
    `exec "$HERE/${exeName}.bin" "$@"`,
    '',
  ].join('\n');
}

function installSandboxWrapper(appOutDir, exeName) {
  if (!exeName) throw new Error('[afterPack] executable name is empty; cannot install the sandbox wrapper');
  const exePath = path.join(appOutDir, exeName);
  const realPath = path.join(appOutDir, `${exeName}.bin`);
  if (fs.existsSync(realPath)) { console.log('[afterPack] sandbox wrapper already present'); return; }
  // Fail the build rather than ship a package that crashes on launch on half the distros.
  if (!fs.existsSync(exePath)) throw new Error(`[afterPack] executable not found at ${exePath}`);
  fs.renameSync(exePath, realPath);
  fs.writeFileSync(exePath, wrapperScript(exeName), { mode: 0o755 });
  fs.chmodSync(exePath, 0o755);
  console.log(`[afterPack] installed sandbox wrapper (${exeName} -> ${exeName}.bin)`);
}

exports.installSandboxWrapper = installSandboxWrapper;
exports.wrapperScript = wrapperScript;
