'use strict';
// Ported from RoeLite's installer-src (scripts/codesign/sign-windows.js); keep the two in step.
//
// Authenticode (EV) signing hook for @electron/windows-sign, used by both the packager (every PE
// in the app tree, node-pty's .node files and conpty binaries included) and the Squirrel maker
// (Update.exe, the stub, Setup.exe). forge.config.js only wires it in when PROMPTER_CODESIGN=1,
// and also calls it once more on the finished installer after patching it (postMake).
//
// The private key is Cloud KMS HSM key RoeLite-27 (it never leaves the HSM); Prompter is signed
// with the same certificate as RoeLite. It is RSA_SIGN_RAW_PKCS1_4096, which jsign's own
// GOOGLECLOUD store cannot use (it sends a digest, and KMS refuses a digest for raw keys), so
// signing goes through Google's PKCS#11 library (kmsp11) and SunPKCS11 instead. kmsp11 needs
// `generate_certs: true` in its config or jsign dies with an NPE before signing.
//
// Env (set up by .github/actions/codesign-setup): JSIGN_JAR, PROMPTER_PKCS11_CFG (the SunPKCS11
// config naming kmsp11.dll), KMS_PKCS11_CONFIG (kmsp11's own yaml) and Google credentials. The
// JVM must be x64: kmsp11 ships for amd64 only.

const { execFileSync } = require('child_process');
const path = require('path');

const CHAIN = path.join(__dirname, 'roelite-27-chain.pem');
const TSA = 'http://timestamp.globalsign.com/tsa/r6advanced1';

module.exports = async function signWindows(file) {
  const { JSIGN_JAR, PROMPTER_PKCS11_CFG, JAVA_HOME } = process.env;
  if (!JSIGN_JAR || !PROMPTER_PKCS11_CFG) {
    throw new Error('[codesign] JSIGN_JAR and PROMPTER_PKCS11_CFG must be set to sign ' + file);
  }
  const java = JAVA_HOME ? path.join(JAVA_HOME, 'bin', 'java') : 'java';
  // --replace: without it jsign NESTS a new signature under an existing primary, so a file
  // re-signed after a byte patch (the Squirrel installer) keeps the broken one and fails.
  execFileSync(
    java,
    [
      '-jar', JSIGN_JAR,
      '--replace',
      '--storetype', 'PKCS11',
      '--keystore', PROMPTER_PKCS11_CFG,
      '--storepass', 'none',
      '--alias', 'RoeLite-27',
      '--certfile', CHAIN,
      '--alg', 'SHA-256',
      '--tsaurl', TSA,
      '--tsmode', 'RFC3161',
      '--tsretries', '5',
      '--tsretrywait', '10',
      file,
    ],
    { stdio: 'inherit' },
  );
};
