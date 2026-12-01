'use strict';
// sha256sums.txt, as the release workflow writes it (`sha256sum *`): "<64 hex>  <name>" per line,
// or "<64 hex> *<name>" in binary mode. Names are matched exactly; a missing name is an error,
// so a release without a checksum for the file being installed fails closed.

const LINE = /^([0-9a-fA-F]{64}) [ *](.+)$/;
const stripBom = s => (s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s);

/** @returns {Map<string, string>} file name -> lowercase hex digest */
function parseSha256Sums(text) {
  const out = new Map();
  for (const raw of stripBom(String(text || '')).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    const m = LINE.exec(line);
    if (!m) continue;
    const name = m[2];
    const hash = m[1].toLowerCase();
    // The same name listed twice with different digests is a broken file, not a choice.
    if (out.has(name) && out.get(name) !== hash) throw new Error(`Checksum file lists ${name} twice with different digests`);
    out.set(name, hash);
  }
  return out;
}

/** The expected digest for name, or throw. */
function expectedSha256(text, name) {
  const h = parseSha256Sums(text).get(name);
  if (!h) throw new Error(`The release's checksum file has no entry for ${name}`);
  return h;
}

/** Constant-shape comparison of two hex digests (case-insensitive). */
function sameDigest(a, b) {
  const x = String(a || '').toLowerCase(), y = String(b || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(x) || x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

module.exports = { parseSha256Sums, expectedSha256, sameDigest };
