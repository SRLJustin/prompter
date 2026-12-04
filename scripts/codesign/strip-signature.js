'use strict';
// Removes an Authenticode signature from a PE file in place (a no-op on an unsigned file).
// rcedit rewrites the resources of a signed file without touching its certificate table entry,
// and jsign then refuses the file ("Invalid data directory (index=4 ...)"), so the vendor
// Squirrel.exe is brought back to unsigned before its icon is set.
const fs = require('fs');

module.exports = function stripSignature(file) {
  const buf = fs.readFileSync(file);
  const pe = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(pe) !== 0x4550) throw new Error(`${file} is not a PE file`);
  const opt = pe + 24;
  const magic = buf.readUInt16LE(opt);
  if (magic !== 0x10b && magic !== 0x20b) throw new Error(`${file}: unknown PE optional header`);
  // Data directory 4 is the certificate table: a FILE offset and a size.
  const entry = opt + (magic === 0x20b ? 112 : 96) + 4 * 8;
  const address = buf.readUInt32LE(entry);
  const size = buf.readUInt32LE(entry + 4);
  if (size === 0) return false;
  // The table is the last thing in the file (padded to 8 bytes); anything else is not a file
  // this function understands.
  if (address === 0 || address + size > buf.length || buf.length - (address + size) >= 8) {
    throw new Error(`${file}: certificate table is not at the end of the file`);
  }
  buf.writeUInt32LE(0, entry);
  buf.writeUInt32LE(0, entry + 4);
  fs.writeFileSync(file, buf.subarray(0, address));
  return true;
};
