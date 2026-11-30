'use strict';
// Electron Forge config: packages and makes the Windows (Squirrel) and macOS (DMG + zip)
// installers. Linux packages are made by electron-builder instead (see "build" in
// package.json), the same split RoeLite's installer uses.
//
// Signing is opt-in and driven by the environment, so a plain `npm run make` always works:
//   Windows: PROMPTER_CODESIGN=1 plus the Cloud KMS/jsign env set up by
//            .github/actions/codesign-setup (scripts/codesign/sign-windows.js).
//   macOS:   APPLE_SIGNING_IDENTITY (+ notarization credentials), else ad-hoc
//            (scripts/codesign/mac.js).
// docs/SIGNING.md lists every secret and variable.

const path = require('path');
const { version } = require('./package.json');
const { osxSign, osxNotarize } = require('./scripts/codesign/mac');
const { pruneNativeModules, removeEmptyDirs } = require('./scripts/packaging/prune');
const { flipForgeFuses } = require('./scripts/packaging/fuses');

const NAME = 'Prompter';
const APP_ID = 'com.roe69.prompter';
const COPYRIGHT = `Copyright © ${new Date().getFullYear()} roe69. Not affiliated with Anthropic.`;

const SIGN_HOOK = path.join(__dirname, 'scripts', 'codesign', 'sign-windows.js');
const windowsSign = process.env.PROMPTER_CODESIGN === '1' ? { hookModulePath: SIGN_HOOK } : undefined;

// Squirrel downloads this at install time for the Add/Remove Programs icon and silently skips it
// if the download fails (as it does while the repo is private). Override with PROMPTER_ICON_URL.
const ICON_URL = process.env.PROMPTER_ICON_URL || 'https://raw.githubusercontent.com/roe69/prompter/main/build/icons/icon.ico';

function afterPrune(buildPath, _electronVersion, platform, arch, callback) {
  try {
    const removed = pruneNativeModules(buildPath, platform, arch);
    const empty = removeEmptyDirs(path.join(buildPath, 'node_modules'));
    console.log(`[prune] ${platform}-${arch}: removed ${removed.length} native-module path(s) for other targets, ${empty} empty dir(s)`);
    callback();
  } catch (e) { callback(e); }
}

module.exports = {
  packagerConfig: {
    name: NAME,
    executableName: NAME,
    appBundleId: APP_ID,
    appCategoryType: 'public.app-category.developer-tools',
    icon: './build/icons/icon', // forge picks .ico / .icns per platform
    appVersion: version,
    appCopyright: COPYRIGHT,
    // node-pty is loaded with require() of a .node file and execs spawn-helper (macOS) or
    // conpty binaries (Windows); none of that can run from inside an asar. node-pty itself
    // rewrites app.asar -> app.asar.unpacked for the helper paths.
    asar: { unpack: '**/node_modules/node-pty/**' },
    win32metadata: {
      CompanyName: 'roe69',
      FileDescription: NAME,
      OriginalFilename: `${NAME}.exe`,
      ProductName: NAME,
      InternalName: NAME,
      FileVersion: version,
      LegalCopyright: COPYRIGHT,
    },
    extendInfo: {
      LSMinimumSystemVersion: '12.0',
      NSHumanReadableCopyright: COPYRIGHT,
    },
    osxSign: osxSign(),
    osxNotarize: osxNotarize(),
    windowsSign,
    // Electron fuses (no RunAsNode/NODE_OPTIONS/--inspect, asar only), flipped before signing.
    afterCopy: [flipForgeFuses],
    afterPrune: [afterPrune],
    // electron-packager does not read .gitignore: anything in the working tree ships unless it
    // is excluded here. Only package.json, electron/, src/, build/icon.png and production
    // node_modules belong in the app.
    ignore: [
      /^\/\.(?!$)/,              // dotfiles and dot-dirs at the root (.git, .github, .env, ...)
      /^\/gha-creds-/,           // google-github-actions/auth drops its credentials file in the checkout
      /^\/(out|dist|dist-[^/]+|staging)(\/|$)/,
      /^\/(scripts|docs|test|bin)(\/|$)/,
      /^\/build\/(?!icon\.png$)/, // only the runtime window icon ships from build/
      /^\/forge\.config\.js$/,
      /^\/package-lock\.json$/,
      /^\/node_modules\/\./,     // npm bookkeeping (.bin, .package-lock.json, .electron-* staging dirs)
      /\.(md|map|log)$/i,
    ],
  },
  // node-pty uses N-API prebuilds on Windows and macOS, so nothing needs compiling there (and
  // the arm64 Windows runners have no reliable C++ toolchain). Linux is built by electron-builder.
  rebuildConfig: { onlyModules: [] },
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: arch => ({
        name: NAME,
        title: NAME,
        authors: 'roe69',
        description: 'Desktop front end for coding-agent CLIs',
        copyright: COPYRIGHT,
        exe: `${NAME}.exe`,
        setupExe: arch === 'arm64' ? `${NAME}-Setup-arm64.exe` : `${NAME}-Setup-x64.exe`,
        setupIcon: './build/icons/icon.ico',
        iconUrl: ICON_URL,
        noMsi: true,
        version,
        windowsSign,
      }),
    },
    {
      name: '@electron-forge/maker-dmg',
      platforms: ['darwin'],
      config: arch => ({
        name: `${NAME}-${arch}`,
        icon: './build/icons/icon.icns',
        format: 'ULFO',
        overwrite: true,
      }),
    },
    { name: '@electron-forge/maker-zip', platforms: ['darwin'] },
  ],
};
