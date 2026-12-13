'use strict';
// Electron Forge config: packages and makes the Windows (Squirrel) and macOS (DMG)
// installers. Linux packages are made by electron-builder instead (see "build" in
// package.json), the same split RoeLite's installer uses.
//
// Signing (docs/SIGNING.md), ported from RoeLite's installer-src:
//   Windows: EV Authenticode (Cloud KMS HSM key via jsign + kmsp11) - only the CI Windows job
//            sets PROMPTER_CODESIGN=1; local builds stay unsigned. See scripts/codesign/sign-windows.js.
//   macOS:   Developer ID + hardened runtime + notarization when the CI macOS job provides the
//            identity (PROMPTER_MAC_IDENTITY, its keychain, and an App Store Connect API key for
//            notarytool); otherwise (local builds, forks) an ad-hoc signature, which Apple silicon
//            needs to launch the app at all. See docs/SIGNING.md.

const path = require('path');
const { version } = require('./package.json');
const { patchSquirrelSetupLog } = require('./scripts/patch-squirrel-setup-log');
const { pruneNativeModules, removeEmptyDirs } = require('./scripts/packaging/prune');
const { flipForgeFuses } = require('./scripts/packaging/fuses');

const NAME = 'Prompter';
const SETUP_ICON = './build/icons/icon.ico';
const APP_ID = 'com.roe69.prompter';
const COPYRIGHT = `Copyright (c) ${new Date().getFullYear()} roe69. Not affiliated with any AI provider.`;

// EV Authenticode signing (Cloud KMS HSM key) - only the CI Windows job sets PROMPTER_CODESIGN=1;
// local builds stay unsigned. See scripts/codesign/sign-windows.js.
const SIGN_HOOK = path.join(__dirname, 'scripts', 'codesign', 'sign-windows.js');

// macOS Developer ID signing, only when the CI job imported the certificate (docs/SIGNING.md).
// A stable Developer ID is what lets the keychain and the privacy settings (screen recording...)
// keep trusting Prompter across updates; an ad-hoc signature is a new identity with every build.
const MAC_IDENTITY = process.env.PROMPTER_MAC_IDENTITY || '';
const MAC_ENTITLEMENTS = path.join(__dirname, 'build', 'entitlements.mac.plist');
const osxSign = MAC_IDENTITY
  ? {
    identity: MAC_IDENTITY,
    ...(process.env.PROMPTER_MAC_KEYCHAIN ? { keychain: process.env.PROMPTER_MAC_KEYCHAIN } : {}),
    optionsForFile: () => ({ hardenedRuntime: true, entitlements: MAC_ENTITLEMENTS }),
  }
  // Ad-hoc ("-"): an explicit '-' also stops osx-sign from picking up any real identity that
  // happens to be in the build machine's keychain.
  : { identity: '-', identityValidation: false, optionsForFile: () => ({ hardenedRuntime: false, timestamp: 'none' }) };
// notarytool with an App Store Connect API key (Developer role); the ticket is stapled to the app.
const osxNotarize = MAC_IDENTITY && process.env.APPLE_API_KEY_PATH
  ? { appleApiKey: process.env.APPLE_API_KEY_PATH, appleApiKeyId: process.env.APPLE_API_KEY_ID, appleApiIssuer: process.env.APPLE_API_ISSUER }
  : undefined;
if (MAC_IDENTITY && !osxNotarize && process.env.CI) throw new Error('PROMPTER_MAC_IDENTITY is set but the notarization key (APPLE_API_KEY_PATH, APPLE_API_KEY_ID, APPLE_API_ISSUER) is not');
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
    asar: { unpack: '**/node_modules/{node-pty,@fugood/node-whisper-*}/**' },
    win32metadata: {
      CompanyName: 'roe69',
      FileDescription: NAME,
      OriginalFilename: `${NAME}.exe`,
      ProductName: NAME,
      InternalName: NAME,
      // Numeric only: a version with a pre-release part (0.1.1-pre000123) keeps its full version in
      // ProductVersion (appVersion) and the Squirrel package.
      FileVersion: version.split(/[-+]/)[0],
      LegalCopyright: COPYRIGHT,
    },
    extendInfo: {
      LSMinimumSystemVersion: '12.0',
      NSMicrophoneUsageDescription: 'Prompter uses the microphone to dictate messages on this computer.',
      // Not LSUIElement: 0.1.12 tried that (so the `--mcp` bridges could never show in the Dock)
      // with the window's process turning itself into a regular app, but the Dock then did not
      // match that process to a pinned Prompter: a second Prompter icon appeared, and clicking the
      // pinned one did not reach the running app. The bridges hide themselves instead
      // (electron/mcp-stdio.js, electron/agent-turn.js).
      NSHumanReadableCopyright: COPYRIGHT,
    },
    osxSign,
    ...(osxNotarize ? { osxNotarize } : {}),
    // Windows signing is NOT done by the packager (its hook starts one signer per file): the
    // postPackage hook below signs the finished app directory in a single call.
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
      // The Code view's editor is served from monaco-editor/min alone (src/server/vendor.js): its
      // sources, development build, typings and own dependencies (bundled into min) stay out.
      /^\/node_modules\/monaco-editor\/(dev|esm|node_modules|monaco\.d\.ts)(\/|$)/,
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
        setupExe: arch === 'arm64' ? `${NAME}Installer-arm64.exe` : `${NAME}Installer.exe`,
        setupIcon: SETUP_ICON,
        // Signed builds set the Update.exe icon in postPackage, before signing.
        skipUpdateIcon: !!windowsSign,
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
        name: arch === 'arm64' ? `${NAME}Installer-arm64` : `${NAME}Installer`,
        icon: './build/icons/icon.icns',
        format: 'ULFO',
        overwrite: true,
      }),
    },
  ],
  hooks: {
    // macOS: the stdio bridge chat turns start for Prompter's MCP server is a plain command-line
    // program (native/mcp-relay.c -> Contents/Resources/prompter-mcp), not the Electron app: every
    // process started from Prompter.app is born a regular app and showed in the Dock until it hid
    // itself, once per chat turn. Built for the package's arch and signed with the app.
    prePackage: async (forgeConfig, platform, arch) => {
      if (platform !== 'darwin') return;
      const fs = require('fs');
      const { execFileSync } = require('child_process');
      const outDir = path.join(__dirname, 'build', 'native', `darwin-${arch}`);
      fs.mkdirSync(outDir, { recursive: true });
      const out = path.join(outDir, 'prompter-mcp');
      execFileSync('cc', ['-O2', '-Wall', '-arch', arch === 'x64' ? 'x86_64' : 'arm64', '-mmacosx-version-min=12.0', '-o', out, path.join(__dirname, 'native', 'mcp-relay.c')], { stdio: 'inherit' });
      forgeConfig.packagerConfig.extraResource = [...(forgeConfig.packagerConfig.extraResource || []).filter(f => !/prompter-mcp$/.test(f)), out];
    },
    // node-pty's npm tarball ships prebuilds/darwin-*/spawn-helper as 0644, so every macOS
    // terminal failed with "posix_spawnp failed". Make the helper executable in the copied app
    // before asar packing (the unpacked copy keeps the mode).
    packageAfterCopy: async (_forgeConfig, buildPath) => {
      const fs = require('fs');
      const pre = path.join(buildPath, 'node_modules', 'node-pty', 'prebuilds');
      const dirs = fs.existsSync(pre) ? fs.readdirSync(pre).map(d => path.join(pre, d)) : [];
      dirs.push(path.join(buildPath, 'node_modules', 'node-pty', 'build', 'Release'));
      for (const d of dirs) {
        const helper = path.join(d, 'spawn-helper');
        if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
      }
    },
    // Sign every signable file of the packaged app with one signer process (see sign-windows.js).
    postPackage: async (_forgeConfig, { platform, outputPaths }) => {
      if (platform !== 'win32' || !windowsSign) return;
      const sign = require(SIGN_HOOK);
      // The Squirrel maker ships this file as Update.exe and signs it in a signer start of its
      // own unless it is signed already, so it joins this batch. The maker would set the icon
      // on its copy after this hook, which drops the signature again: the icon is set here
      // instead (skipUpdateIcon in the maker config), on a fresh copy of the untouched file.
      const fs = require('fs');
      const vendor = path.join(path.dirname(require.resolve('electron-winstaller/package.json')), 'vendor');
      const squirrel = path.join(vendor, 'Squirrel.exe');
      const pristine = path.join(vendor, 'Squirrel.pristine.exe');
      if (!fs.existsSync(pristine)) fs.copyFileSync(squirrel, pristine);
      fs.copyFileSync(pristine, squirrel);
      // A workspace from before this hook holds a signed "pristine" copy.
      require('./scripts/codesign/strip-signature')(squirrel);
      require('child_process').execFileSync(path.join(vendor, 'rcedit.exe'), [squirrel, '--set-icon', SETUP_ICON]);
      for (const dir of outputPaths) {
        const files = [...sign.filesToSign(dir), squirrel];
        console.log(`[codesign] signing ${files.length} file(s) in ${dir}`);
        await sign(files);
      }
    },
    postMake: async (forgeConfig, makeResults) => {
      for (const result of makeResults) {
        if (result.platform !== 'win32') continue;
        for (const artifact of result.artifacts) {
          if (!/^PrompterInstaller.*\.exe$/i.test(path.basename(artifact))) continue;
          patchSquirrelSetupLog(artifact);
          // The patch rewrites bytes Squirrel already signed: sign the final file again.
          if (windowsSign) await require(SIGN_HOOK)(artifact);
        }
      }
      return makeResults;
    },
  },
};
