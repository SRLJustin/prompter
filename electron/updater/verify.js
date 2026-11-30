'use strict';
// Integrity checks before anything downloaded is run: SHA-256 against the release's checksum
// file (all platforms), and on Windows an Authenticode check of the signer.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const SIGNER = 'Roelof Solutions Pty Ltd';

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', c => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}

function sha1File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file).on('error', reject).on('data', c => h.update(c)).on('end', () => resolve(h.digest('hex').toUpperCase()));
  });
}

/**
 * Whether a Get-AuthenticodeSignature result is ours: Status Valid, signer subject naming
 * Roelof Solutions Pty Ltd as the organisation or common name.
 * @param {{ status: string, subject: string }} sig
 */
function signatureAcceptable(sig, signer = SIGNER) {
  if (!sig || sig.status !== 'Valid') return { ok: false, reason: `signature status is ${sig && sig.status ? sig.status : 'unknown'}` };
  const subject = String(sig.subject || '');
  // Split on the commas that start a new RDN ("CN=", "O=", "OID.2.5.4.15=", ...); quoted values
  // may contain commas of their own.
  const fields = subject.split(/,(?=\s*(?:OID\.[\d.]+|[A-Za-z]+)=)/).map(f => f.trim().replace(/^([A-Za-z]+)="(.*)"$/, '$1=$2'));
  const named = fields.some(f => f === `O=${signer}` || f === `CN=${signer}`);
  if (!named) return { ok: false, reason: `signed by someone else (${subject || 'no subject'})` };
  return { ok: true };
}

// The path (and an optional entry inside a zip, for Squirrel's .nupkg) come in through the
// environment, never through the command line, so nothing needs quoting.
const PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$p = $env:PROMPTER_VERIFY_PATH',
  'if ($env:PROMPTER_VERIFY_ENTRY) {',
  '  Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '  $z = [System.IO.Compression.ZipFile]::OpenRead($p)',
  '  try {',
  '    $e = $z.Entries | Where-Object { $_.FullName -ieq $env:PROMPTER_VERIFY_ENTRY } | Select-Object -First 1',
  "    if (-not $e) { throw 'entry not found in package' }",
  '    $t = Join-Path $env:PROMPTER_VERIFY_TMP ([System.IO.Path]::GetFileName($e.FullName))',
  '    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, $t, $true)',
  '    $p = $t',
  '  } finally { $z.Dispose() }',
  '}',
  '$s = Get-AuthenticodeSignature -LiteralPath $p',
  '@{ status = [string]$s.Status; subject = [string]$s.SignerCertificate.Subject; timestamped = [bool]$s.TimeStamperCertificate } | ConvertTo-Json -Compress',
].join('\n');

/**
 * Get-AuthenticodeSignature on file (or on zipEntry inside it). Windows only.
 * @returns {Promise<{ status: string, subject: string, timestamped: boolean }>}
 */
function authenticode(file, { zipEntry, tmpDir, run = execFile } = {}) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = { ...process.env, PROMPTER_VERIFY_PATH: file, PROMPTER_VERIFY_ENTRY: zipEntry || '', PROMPTER_VERIFY_TMP: tmpDir || path.dirname(file) };
  return new Promise((resolve, reject) => {
    run(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT], { env, timeout: 60000, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`Could not check the signature: ${String(stderr || err.message).trim().split('\n')[0]}`));
      try {
        const j = JSON.parse(String(stdout).trim().split(/\r?\n/).pop());
        resolve({ status: String(j.status || ''), subject: String(j.subject || ''), timestamped: !!j.timestamped });
      } catch { reject(new Error('Could not read the signature check result')); }
    });
  });
}

module.exports = { SIGNER, sha256File, sha1File, signatureAcceptable, authenticode, PS_SCRIPT };
