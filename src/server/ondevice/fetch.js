'use strict';
// Downloads for the on-device model: one file over https to a path, checked against the size and
// SHA-256 the catalog names before it gets its final name. A download that broke off is carried
// on from where it stopped (the `.part` file) when the server allows it.

const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const { execFile } = require('child_process');

const MAX_REDIRECTS = 5;

function get(url, headers, signal, hops = 0) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error('bad download address')); }
    if (u.protocol !== 'https:') return reject(new Error('downloads must use https'));
    const req = https.get(u, { headers, signal }, res => {
      const loc = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
        res.resume();
        if (hops >= MAX_REDIRECTS) return reject(new Error('too many redirects'));
        let next; try { next = new URL(loc, u).toString(); } catch { return reject(new Error('bad redirect')); }
        return resolve(get(next, headers, signal, hops + 1));
      }
      resolve(res);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('the download server did not answer')));
  });
}

function hashFile(file, hash) {
  return new Promise((resolve, reject) => {
    const s = fs.createReadStream(file);
    s.on('data', c => hash.update(c)); s.on('error', reject); s.on('end', resolve);
  });
}

/**
 * Download `url` to `dest`. Rejects, leaving no `dest`, when the size or sum differ.
 * @param {{ url:string, dest:string, size:number, sha256:string, signal?:AbortSignal, onProgress?:(done:number) => void, request?:Function }} o
 */
async function download(o) {
  const part = o.dest + '.part', request = o.request || get;
  let have = 0;
  try { have = fs.statSync(part).size; } catch {}
  if (have >= o.size) { try { fs.unlinkSync(part); } catch {} have = 0; }
  let res = await request(o.url, have ? { Range: `bytes=${have}-` } : {}, o.signal);
  if (have && res.statusCode !== 206) { // no partial answers: from the start
    res.resume(); have = 0;
    res = await request(o.url, {}, o.signal);
  }
  if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); throw new Error(`download failed (HTTP ${res.statusCode})`); }
  const hash = crypto.createHash('sha256');
  if (have) await hashFile(part, hash);
  let done = have;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
    const fail = e => { out.destroy(); res.destroy(); reject(e); };
    // A stalled connection: nothing for a minute is an error, and the next try carries on.
    let idle = setTimeout(() => fail(new Error('the download stalled')), 60000);
    res.on('data', c => {
      hash.update(c); done += c.length;
      clearTimeout(idle); idle = setTimeout(() => fail(new Error('the download stalled')), 60000);
      if (done > o.size) return fail(new Error('the download is larger than expected'));
      if (o.onProgress) o.onProgress(done);
    });
    res.on('error', fail); out.on('error', fail);
    out.on('finish', () => { clearTimeout(idle); resolve(); });
    res.on('end', () => clearTimeout(idle));
    res.pipe(out);
  });
  const sum = hash.digest('hex');
  if (done !== o.size || sum !== o.sha256) {
    try { fs.unlinkSync(part); } catch {}
    throw new Error('the downloaded file does not match its checksum');
  }
  fs.renameSync(part, o.dest);
}

/** Unpack a .tar.gz or .zip into a folder with the system's tar (bsdtar on macOS and Windows reads both). */
function extract(archive, dir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(dir, { recursive: true });
    execFile('tar', ['-xf', archive, '-C', dir], { windowsHide: true, timeout: 120000 }, err => (err ? reject(new Error('could not unpack the download: ' + String(err.message || err).split('\n')[0])) : resolve()));
  });
}

module.exports = { download, extract };
