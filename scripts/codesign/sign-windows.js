'use strict';
// Authenticode (EV) signing hook for @electron/windows-sign. forge.config.js wires it into the
// packager (every PE in the app tree, node-pty's .node files and conpty binaries included) and
// the Squirrel maker (Update.exe, the stub, Setup.exe) only when PROMPTER_CODESIGN=1, so local
// builds stay unsigned.
//
// The private key is a Cloud KMS HSM key and never leaves the HSM. jsign's own GOOGLECLOUD store
// sends a digest, which KMS refuses for RSA_SIGN_RAW_PKCS1 keys, so signing goes through Google's
// PKCS#11 library (kmsp11) and Java's SunPKCS11 instead. .github/actions/codesign-setup installs
// both and exports the environment below.
//
// Env: JSIGN_JAR, PROMPTER_PKCS11_CFG (SunPKCS11 config naming kmsp11), KMS_PKCS11_CONFIG
// (kmsp11's yaml), PROMPTER_CODESIGN_KEY_ALIAS (the KMS key name), PROMPTER_CODESIGN_CHAIN
// (PEM file with the certificate chain), optional PROMPTER_CODESIGN_TSA, JAVA_HOME, plus Google
// credentials from google-github-actions/auth.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_TSA = 'http://timestamp.globalsign.com/tsa/r6advanced1';

module.exports = async function signWindows(file) {
  const { JSIGN_JAR, PROMPTER_PKCS11_CFG, PROMPTER_CODESIGN_KEY_ALIAS, PROMPTER_CODESIGN_CHAIN, JAVA_HOME } = process.env;
  const missing = Object.entries({ JSIGN_JAR, PROMPTER_PKCS11_CFG, PROMPTER_CODESIGN_KEY_ALIAS, PROMPTER_CODESIGN_CHAIN })
    .filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`[codesign] ${missing.join(', ')} must be set to sign ${file}`);
  if (!fs.existsSync(PROMPTER_CODESIGN_CHAIN)) throw new Error(`[codesign] certificate chain not found: ${PROMPTER_CODESIGN_CHAIN}`);
  const java = JAVA_HOME ? path.join(JAVA_HOME, 'bin', 'java') : 'java';
  // --replace: without it jsign nests a new signature under an existing one, so a file signed
  // twice (or a vendor-signed DLL) would keep the old primary signature.
  execFileSync(java, [
    '-jar', JSIGN_JAR,
    '--replace',
    '--storetype', 'PKCS11',
    '--keystore', PROMPTER_PKCS11_CFG,
    '--storepass', 'none',
    '--alias', PROMPTER_CODESIGN_KEY_ALIAS,
    '--certfile', PROMPTER_CODESIGN_CHAIN,
    '--alg', 'SHA-256',
    '--tsaurl', process.env.PROMPTER_CODESIGN_TSA || DEFAULT_TSA,
    '--tsmode', 'RFC3161',
    '--tsretries', '5',
    '--tsretrywait', '10',
    file,
  ], { stdio: 'inherit' });
};
