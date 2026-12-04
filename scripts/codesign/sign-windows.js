'use strict';
// Ported from RoeLite's installer-src (scripts/codesign/sign-windows.js); keep the two in step.
//
// Authenticode (EV) signing. forge.config.js only wires it in when PROMPTER_CODESIGN=1: its
// postPackage hook signs the whole packaged app in one call (every PE in the app tree, node-pty's
// .node files and conpty binaries included), the Squirrel maker uses it as its
// @electron/windows-sign hook (Update.exe, the stub, Setup.exe), and postMake calls it once more
// on the finished installer after patching it.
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

// One jsign process signs every file it is given. That matters: each start loads kmsp11, which
// lists the key ring and builds certificates before it can sign (about 5 s on the x64 runner and
// 18 s under x64 emulation on the arm64 one), so a process per file made signing most of the
// Windows build. signWindows() therefore takes one path or an array of paths.
module.exports = async function signWindows(files) {
  const list = Array.isArray(files) ? files : [files];
  if (!list.length) return;
  // Squirrel asks for its Setup.exe to be signed, then forge's postMake hook patches that file and
  // signs the result. The first signature is thrown away, so it is not made.
  if (list.length === 1 && path.basename(list[0]).toLowerCase() === 'setup.exe') return;
  const file = list.join(', ');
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
      ...list,
    ],
    { stdio: 'inherit' },
  );
};

// Everything @electron/windows-sign would sign in an app directory (same extensions as its
// getFilesToSign), as one list for a single signWindows() call.
const SIGNABLE = /\.(exe|dll|sys|efi|scr|node|msi|appx|appxbundle|msix|msixbundle|cat|cab|xap|vbs|wsf|ps1)$/i;
module.exports.filesToSign = function filesToSign(dir) {
  const fs = require('fs');
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesToSign(full));
    else if (SIGNABLE.test(entry.name)) out.push(full);
  }
  return out;
};
