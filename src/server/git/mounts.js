'use strict';
// Which filesystem a path is on (Linux: /proc/mounts), for the git settings that depend on it.
// On a FUSE block mount (ntfs-3g, exfat-fuse) one daemon answers every lstat, so git's parallel
// index preload is slower than a single thread: 4.0 s against 3.4 s for 14k files.

const fs = require('fs');

let mounts = null, readAt = 0;
function table() {
  if (mounts && Date.now() - readAt < 60000) return mounts;
  readAt = Date.now();
  try {
    // "device mountpoint fstype ..." with spaces in the mount point escaped as \040.
    mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n').map(l => l.split(' ')).filter(f => f.length > 2)
      .map(f => ({ dir: f[1].replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))), type: f[2] }))
      .sort((a, b) => b.dir.length - a.dir.length);
  } catch { mounts = []; }
  return mounts;
}

/** The filesystem type of the mount holding `p` (an absolute path), or null when unknown. */
function fsTypeOf(p) {
  if (process.platform !== 'linux' || typeof p !== 'string') return null;
  const m = table().find(x => p === x.dir || p.startsWith(x.dir === '/' ? '/' : x.dir + '/'));
  return m ? m.type : null;
}

/** Extra `-c` settings for git in a repository on `p`'s filesystem. */
function gitConfigFor(p) {
  return fsTypeOf(p) === 'fuseblk' ? ['-c', 'core.preloadIndex=false'] : [];
}

module.exports = { fsTypeOf, gitConfigFor };
