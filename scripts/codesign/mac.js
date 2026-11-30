'use strict';
// macOS signing and notarization options for Electron Forge, driven only by the environment.
//
//   APPLE_SIGNING_IDENTITY   "Developer ID Application: Name (TEAMID)", already in a keychain
//                            (CI imports it from secrets; see .github/workflows/build.yml).
//   Notarization, either an App Store Connect API key (preferred in CI):
//     APPLE_API_KEY (path to the .p8 file), APPLE_API_KEY_ID, APPLE_API_ISSUER
//   or an Apple ID:
//     APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID
//
// Without an identity the app is ad-hoc signed ("-"): Apple silicon refuses to run unsigned
// code, and ad-hoc keeps local and fork builds runnable (Gatekeeper will still ask the user).
// @electron/osx-sign walks the whole bundle, so node-pty's pty.node and spawn-helper in
// app.asar.unpacked are signed with the same identity and hardened runtime as the app.

const path = require('path');

const ENTITLEMENTS = path.join(__dirname, '..', '..', 'build', 'entitlements.mac.plist');

function osxSign(env = process.env) {
  const identity = env.APPLE_SIGNING_IDENTITY;
  if (!identity) {
    // Ad-hoc signatures cannot carry a secure timestamp.
    return { identity: '-', identityValidation: false, optionsForFile: () => ({ hardenedRuntime: false, timestamp: 'none' }) };
  }
  return {
    identity,
    // The packager defaults to warning and carrying on when signing fails; a release must not.
    continueOnError: false,
    optionsForFile: () => ({ hardenedRuntime: true, entitlements: ENTITLEMENTS }),
  };
}

function osxNotarize(env = process.env) {
  if (!env.APPLE_SIGNING_IDENTITY) return undefined; // notarizing an ad-hoc signature always fails
  if (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER) {
    return { appleApiKey: env.APPLE_API_KEY, appleApiKeyId: env.APPLE_API_KEY_ID, appleApiIssuer: env.APPLE_API_ISSUER };
  }
  if (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID) {
    return { appleId: env.APPLE_ID, appleIdPassword: env.APPLE_APP_SPECIFIC_PASSWORD, teamId: env.APPLE_TEAM_ID };
  }
  return undefined;
}

module.exports = { osxSign, osxNotarize, ENTITLEMENTS };
