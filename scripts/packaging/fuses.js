'use strict';
// Electron fuses for packaged builds: compile-time switches baked into the Electron binary.
//
// A signed Prompter binary must not be usable as a general-purpose, signed Node.js runtime by
// other local programs (ELECTRON_RUN_AS_NODE, NODE_OPTIONS, --inspect), and must only ever
// load its own app.asar. Flipped before signing, by both packagers:
//   - Electron Forge (Windows, macOS): flipForgeFuses, a packager afterCopy hook.
//   - electron-builder (Linux): scripts/electron-builder-afterpack.js, before the sandbox
//     wrapper renames the binary (electron-builder's own electronFuses option would flip the
//     wrapper script instead).
// scripts/verify-package.js reads them back.

const fs = require('fs');
const path = require('path');

/** Desired fuse state, by @electron/fuses FuseV1Options name. */
const FUSES = {
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  OnlyLoadAppFromAsar: true,
  GrantFileProtocolExtraPrivileges: false,
};

function fuseConfig({ FuseVersion, FuseV1Options }, platform, arch) {
  const config = { version: FuseVersion.V1 };
  for (const [name, on] of Object.entries(FUSES)) config[FuseV1Options[name]] = on;
  // Flipping a fuse edits the binary, which breaks an ad-hoc signature; arm64 macOS won't run
  // an unsigned binary, so re-sign ad hoc (the real signature is applied after this anyway).
  if (platform === 'darwin' && arch === 'arm64') config.resetAdHocDarwinSignature = true;
  return config;
}

async function flip(binary, platform, arch) {
  if (!fs.existsSync(binary)) throw new Error(`[fuses] Electron binary not found at ${binary}`);
  const fuses = require('@electron/fuses');
  await fuses.flipFuses(binary, fuseConfig(fuses, platform, arch));
  console.log(`[fuses] flipped ${Object.keys(FUSES).join(', ')} in ${binary}`);
}

/**
 * @electron/packager afterCopy hook. It runs before the binary is renamed, so the Electron
 * binary still has its stock name; buildPath is <resources>/app.
 */
function flipForgeFuses(buildPath, _electronVersion, platform, arch, callback) {
  const resources = path.resolve(buildPath, '..');
  const binary = platform === 'darwin' ? path.resolve(resources, '..', 'MacOS', 'Electron')
    : platform === 'win32' ? path.resolve(resources, '..', 'electron.exe')
      : path.resolve(resources, '..', 'electron');
  flip(binary, platform, arch).then(() => callback(), callback);
}

/** Reads a binary's fuses back: { name: true|false } for every fuse in FUSES. */
async function readFuses(binary) {
  const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses');
  const wire = await getCurrentFuseWire(binary);
  const out = {};
  // FuseState isn't exported by @electron/fuses: ENABLE is ASCII '1' (49), DISABLE '0' (48).
  for (const name of Object.keys(FUSES)) {
    const s = wire[FuseV1Options[name]];
    out[name] = s === 49 ? true : s === 48 ? false : null;
  }
  return out;
}

module.exports = { FUSES, flip, flipForgeFuses, readFuses };
