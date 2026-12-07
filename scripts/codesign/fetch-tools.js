#!/usr/bin/env node
'use strict';
// Fetches the Windows code-signing tools (jsign and Google's PKCS#11 library for Cloud KMS) for
// scripts/codesign/sign-windows.js, and writes their configuration. Used by
// .github/actions/codesign-setup. It replaces a PowerShell step: a wedged Defender in the arm64
// build VM blocks every PowerShell start (AMSI), and that stalled whole builds; Node and Windows'
// own tar.exe are not affected.
//
// Both downloads are pinned by sha256 and kept in ~/.codesign-tools (persists on self-hosted
// runners, cached by actions/cache on hosted ones); every file is re-hashed before use.
// Sets JSIGN_JAR, PROMPTER_PKCS11_CFG and KMS_PKCS11_CONFIG through $GITHUB_ENV.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const TOOLS = [
  { url: 'https://github.com/ebourg/jsign/releases/download/7.6/jsign-7.6.jar', file: 'jsign.jar', sha: '6CF58AA080E7FF82656F320CFF8D4A3BFF30408DF8766806DCBA3740DD839FA5' },
  { url: 'https://github.com/GoogleCloudPlatform/kms-integrations/releases/download/pkcs11-v1.9/libkmsp11-1.9-windows-amd64.zip', file: 'kmsp11.zip', sha: '2592C65FA78B07F4F112FA137FCCE1F5497BC47907FFCED51AB5AD0F9E3904A0' },
];
const KEY_RING = 'projects/roelite-codesign/locations/australia-southeast2/keyRings/codesign-keyring';

const sha256 = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').toUpperCase();

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url}`);
  const tmp = dest + '.part';
  fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(tmp, dest);
}

async function main() {
  const dir = path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'codesign');
  const cache = path.join(os.homedir(), '.codesign-tools');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  for (const t of TOOLS) {
    const cached = path.join(cache, t.file);
    if (!fs.existsSync(cached) || sha256(cached) !== t.sha) await download(t.url, cached);
    else console.log(`cached: ${t.file}`);
    const out = path.join(dir, t.file);
    fs.copyFileSync(cached, out);
    if (sha256(out) !== t.sha) throw new Error(`checksum mismatch: ${t.url}`);
  }
  // Windows' own bsdtar unpacks zip files.
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', path.join(dir, 'kmsp11.zip'), '-C', dir], { stdio: 'inherit' });
  const dll = path.join(dir, 'libkmsp11-1.9-windows-amd64', 'kmsp11.dll').replace(/\\/g, '/');
  if (!fs.existsSync(dll)) throw new Error(`kmsp11.dll missing after unpacking: ${dll}`);
  fs.writeFileSync(path.join(dir, 'pkcs11.cfg'), `name = kmsp11\nlibrary = ${dll}\nslotListIndex = 0\n`, 'ascii');
  fs.writeFileSync(path.join(dir, 'kms.yaml'), `generate_certs: true\ntokens:\n  - key_ring: "${KEY_RING}"\n`, 'ascii');
  const env = [`JSIGN_JAR=${path.join(dir, 'jsign.jar')}`, `PROMPTER_PKCS11_CFG=${path.join(dir, 'pkcs11.cfg')}`, `KMS_PKCS11_CONFIG=${path.join(dir, 'kms.yaml')}`];
  if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, env.join('\n') + '\n');
  else console.log(env.join('\n'));
}

main().catch(e => { console.error(`::error::${e.message}`); process.exit(1); });
