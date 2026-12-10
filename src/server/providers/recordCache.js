'use strict';
// Parsed JSONL session files, kept between reads.
//
// Opening a chat reads its whole record: for a long one, tens of megabytes of JSON lines for the
// chat and as much again for its subagents, parsed anew on every switch into it. A session file
// only grows at its end, so the parsed lines are kept and a later read parses what was added:
//
//   cachedRecords(file, keep?) -> object[]   the records of every complete line (`keep` filters them)
//
// A file that did not grow where it ended (rewritten, cut, replaced) is read whole again: the
// bytes before the place the last read stopped at are compared. The arrays are shared between
// reads: a caller must not change them or the records in them.
//
// For the thread that reads whole sessions (../offload.js); the least recently read files go when
// the files kept hold more than MAX_BYTES together.

const fs = require('fs');

const MAX_BYTES = 192 << 20;
const GUARD = 64;
const kept = new Map(); // file -> { size, mtimeMs, off, guard, recs }, least recently read first
let total = 0;

function readPart(fd, from, to) {
  const buf = Buffer.allocUnsafe(Math.max(0, to - from));
  let n = 0;
  while (n < buf.length) { const r = fs.readSync(fd, buf, n, buf.length - n, from + n); if (!r) break; n += r; }
  return n < buf.length ? buf.subarray(0, n) : buf;
}
function parseInto(out, text, keep) {
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { const r = JSON.parse(l); if (!keep || keep(r)) out.push(r); } catch {}
  }
}

function cachedRecords(file, keep = null) {
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd), c = kept.get(file);
    if (c) { kept.delete(file); total -= c.size; }
    let e = c;
    if (!c || c.size !== st.size || c.mtimeMs !== st.mtimeMs) {
      // Grown at its end: only what follows the last complete line read before.
      const grown = c && st.size > c.off && c.off >= GUARD && readPart(fd, c.off - GUARD, c.off).equals(c.guard);
      const from = grown ? c.off : 0, recs = grown ? c.recs.slice() : [];
      const buf = readPart(fd, from, st.size);
      // Complete lines; a last one without its line end counts when it is whole (else it is still being written).
      let end = buf.lastIndexOf(10) + 1;
      parseInto(recs, buf.toString('utf8', 0, end), keep);
      if (end < buf.length) { try { const r = JSON.parse(buf.toString('utf8', end)); if (!keep || keep(r)) recs.push(r); end = buf.length; } catch {} }
      const off = from + end;
      e = { size: st.size, mtimeMs: st.mtimeMs, off, guard: off >= GUARD ? readPart(fd, off - GUARD, off) : null, recs };
    }
    kept.set(file, e); total += e.size;
    for (const [f, x] of kept) { if (total <= MAX_BYTES || f === file) break; kept.delete(f); total -= x.size; }
    return e.recs;
  } finally { fs.closeSync(fd); }
}
function forgetRecords(file) { const c = kept.get(file); if (c) { kept.delete(file); total -= c.size; } }

module.exports = { cachedRecords, forgetRecords };
