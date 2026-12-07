#!/usr/bin/env node
'use strict';
// Checks the Authenticode signatures of a Windows build: the installer and every .exe, .dll and
// .node in the packaged app must be validly signed and timestamped, by us (Roelof Solutions Pty
// Ltd) or, for the few DLLs Electron ships already signed, by Microsoft. We never re-sign
// third-party binaries.
//
//   node scripts/codesign/verify-windows.js <arch> <installer file name>
//
// Uses the Windows SDK's signtool (`verify /pa /v`), not PowerShell's Get-AuthenticodeSignature:
// a wedged Defender in the arm64 build VM blocks every PowerShell start (AMSI) and stalled builds.
// A runner without the SDK falls back to PowerShell, bounded by a timeout.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const OURS = /Roelof Solutions Pty Ltd/;
const MICROSOFT = /Microsoft Corporation/;

function findSigntool() {
  const root = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
  let versions = [];
  try { versions = fs.readdirSync(root).filter(v => /^10\./.test(v)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })); } catch { return null; }
  // signtool of the host's architecture; x64 runs under emulation on arm64 too.
  const archs = process.arch === 'arm64' ? ['arm64', 'x64'] : ['x64', 'x86'];
  for (const v of versions) for (const a of archs) { const f = path.join(root, v, a, 'signtool.exe'); if (fs.existsSync(f)) return f; }
  return null;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(exe|dll|node)$/i.test(e.name)) out.push(p);
  }
  return out;
}

/** One file through signtool: { ok, signer, stamped, text }. The signer is the chain's last "Issued to". */
function checkSigntool(signtool, file) {
  const r = spawnSync(signtool, ['verify', '/pa', '/v', file], { encoding: 'utf8', timeout: 120000 });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  const chain = text.split(/The signature is timestamped|Timestamp Verified by/)[0];
  const issued = [...chain.matchAll(/Issued to:\s*(.+)/g)].map(m => m[1].trim());
  return { ok: r.status === 0, signer: issued[issued.length - 1] || '', stamped: /The signature is timestamped/.test(text), text };
}

function checkPowerShell(files) {
  const list = files.map(f => `'${f.replace(/'/g, "''")}'`).join(',');
  const script = `$bad = 0; foreach ($f in @(${list})) { $s = Get-AuthenticodeSignature $f; "{0,-10} {1} | {2}" -f $s.Status, (Split-Path $f -Leaf), $s.SignerCertificate.Subject; if ($s.Status -ne 'Valid' -or -not ($s.SignerCertificate.Subject -match 'Roelof Solutions Pty Ltd' -or $s.SignerCertificate.Subject -match 'O=Microsoft Corporation') -or -not $s.TimeStamperCertificate) { $bad++ } }; exit $bad`;
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'inherit', timeout: 180000 });
  if (r.error) throw new Error(`PowerShell did not run: ${r.error.message}`);
  return r.status || 0;
}

function main() {
  const [arch, installer] = process.argv.slice(2);
  if (!arch || !installer) throw new Error('usage: verify-windows.js <arch> <installer file name>');
  const files = [path.join('out', 'make', 'squirrel.windows', arch, installer), ...walk(path.join('out', `Prompter-win32-${arch}`))];
  for (const f of files) if (!fs.existsSync(f)) throw new Error(`missing: ${f}`);
  const signtool = findSigntool();
  if (!signtool) {
    console.log('No Windows SDK signtool here: checking with PowerShell.');
    const bad = checkPowerShell(files);
    if (bad) throw new Error(`${bad} file(s) not validly signed and timestamped`);
    return;
  }
  console.log(`signtool: ${signtool}`);
  let bad = 0;
  for (const f of files) {
    const c = checkSigntool(signtool, f);
    const good = c.ok && c.stamped && (OURS.test(c.signer) || MICROSOFT.test(c.signer));
    console.log(`${good ? 'Valid     ' : 'NOT VALID '} ${path.basename(f)} | ${c.signer || '(no signer)'}${c.stamped ? '' : ' | not timestamped'}`);
    if (!good) { bad++; if (!c.ok) console.log(c.text.trim().split('\n').slice(-4).join('\n')); }
  }
  if (bad) throw new Error(`${bad} file(s) not validly signed and timestamped`);
}

try { main(); } catch (e) { console.error(`::error::${e.message}`); process.exit(1); }
