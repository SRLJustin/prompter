'use strict';
// HTTPS for the updater: GitHub's REST API and its asset downloads.
//
// The token rule: an Authorization header is attached per request, and ONLY when that request
// goes to https://api.github.com. Asset downloads answer with a redirect to a pre-signed URL on
// another host (objects.githubusercontent.com / release-assets.githubusercontent.com); that hop,
// and any other, is made without it. The header is never copied from one hop to the next, so a
// redirect cannot carry the token anywhere.

const fs = require('fs');
const https = require('https');

const API_ORIGIN = 'https://api.github.com';
const MAX_REDIRECTS = 5;

/** True only for https://api.github.com/... on the default port. */
function mayCarryAuth(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.protocol === 'https:' && u.hostname === 'api.github.com' && (u.port === '' || u.port === '443') && !u.username && !u.password;
}

/** Headers for one request: the base headers, plus the token only where mayCarryAuth allows. */
function headersFor(url, base, token) {
  const h = {};
  for (const [k, v] of Object.entries(base || {})) if (k.toLowerCase() !== 'authorization') h[k] = v;
  if (token && mayCarryAuth(url)) h.Authorization = `Bearer ${token}`;
  return h;
}

/** Where a redirect goes. Only https targets are followed. */
function resolveRedirect(fromUrl, location) {
  if (!location) throw new Error('Redirect without a Location header');
  const next = new URL(location, fromUrl);
  if (next.protocol !== 'https:') throw new Error(`Refusing to follow a redirect to ${next.protocol}//${next.host}`);
  return next.toString();
}

/** A short, token-free description of a URL for error messages. */
function describeUrl(url) {
  try { const u = new URL(url); return `${u.host}${u.pathname}`; } catch { return 'URL'; }
}

/**
 * GET with redirects followed under the token rule. Resolves with the final response (body not
 * consumed). opts: { headers, token, timeoutMs, transport }.
 */
function get(url, opts = {}) {
  const transport = opts.transport || https;
  const timeoutMs = opts.timeoutMs || 30000;
  return new Promise((resolve, reject) => {
    let hops = 0;
    const go = current => {
      if (!/^https:/i.test(current) && !opts.allowHttp) return reject(new Error(`Refusing non-HTTPS URL ${describeUrl(current)}`));
      const req = transport.get(current, { headers: headersFor(current, opts.headers, opts.token) }, res => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          res.resume();
          if (++hops > MAX_REDIRECTS) return reject(new Error('Too many redirects'));
          let next;
          try { next = resolveRedirect(current, res.headers.location); } catch (e) { return reject(e); }
          return go(next);
        }
        res.finalUrl = current;
        resolve(res);
      });
      req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error(`Timed out talking to ${describeUrl(current)}`), { code: 'ETIMEDOUT' })));
      req.on('error', reject);
    };
    go(url);
  });
}

/** Read a response body into a string, at most limit bytes. */
function readBody(res, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    res.on('data', c => {
      n += c.length;
      if (n > limit) { res.destroy(); reject(new Error('Response too large')); return; }
      chunks.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

class HttpError extends Error {
  constructor(status, message, headers) { super(message); this.status = status; this.headers = headers || {}; }
}

/** GET and parse JSON; non-2xx becomes an HttpError carrying the status and headers. */
async function getJson(url, opts = {}) {
  const res = await get(url, opts);
  const body = await readBody(res, opts.limit);
  if (res.statusCode < 200 || res.statusCode >= 300) {
    let msg = '';
    try { msg = JSON.parse(body).message || ''; } catch {}
    throw new HttpError(res.statusCode, `${res.statusCode} ${msg || 'error'} (${describeUrl(url)})`, res.headers);
  }
  return JSON.parse(body);
}

/** GET text (2xx only). */
async function getText(url, opts = {}) {
  const res = await get(url, opts);
  const body = await readBody(res, opts.limit);
  if (res.statusCode < 200 || res.statusCode >= 300) throw new HttpError(res.statusCode, `${res.statusCode} downloading ${describeUrl(url)}`, res.headers);
  return body;
}

/**
 * Stream a download to dest. opts.maxBytes caps it; opts.onProgress(received, total) reports;
 * opts.stallMs (30 s) fails it when no data arrives for that long. The partial file is removed on
 * any failure.
 */
async function download(url, dest, opts = {}) {
  const res = await get(url, { ...opts, timeoutMs: opts.timeoutMs || 60000 });
  if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); throw new HttpError(res.statusCode, `${res.statusCode} downloading ${describeUrl(url)}`, res.headers); }
  const total = Number(res.headers['content-length']) || 0;
  const max = opts.maxBytes || 1024 * 1024 * 1024;
  if (total > max) { res.resume(); throw new Error('Download is larger than expected'); }
  const stallMs = opts.stallMs || 30000;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest, { mode: 0o600 });
    let received = 0, done = false, stall = null;
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => fail(Object.assign(new Error(`The download stalled (no data for ${Math.round(stallMs / 1000)} s)`), { code: 'ESTALLED' })), stallMs); };
    // Fail once, with the first reason: unpipe before destroying so a late chunk can't turn it into
    // "write after a stream was destroyed".
    const fail = e => {
      if (done) return;
      done = true; clearTimeout(stall);
      res.unpipe(out); res.destroy(); out.destroy();
      fs.rm(dest, { force: true }, () => reject(e));
    };
    res.on('data', c => {
      arm();
      received += c.length;
      if (received > max) return fail(new Error('Download is larger than expected'));
      if (opts.onProgress) opts.onProgress(received, total);
    });
    res.on('error', e => fail(e && e.message === 'aborted' ? Object.assign(new Error('The connection dropped during the download'), { code: 'ECONNRESET' }) : e));
    res.on('aborted', () => fail(Object.assign(new Error('The connection dropped during the download'), { code: 'ECONNRESET' })));
    out.on('error', fail);
    out.on('finish', () => {
      if (done) return;
      if (total && received !== total) return fail(Object.assign(new Error('Download ended early'), { code: 'ESHORT' }));
      done = true; clearTimeout(stall);
      resolve();
    });
    arm();
    res.pipe(out);
  });
  return dest;
}

module.exports = { API_ORIGIN, mayCarryAuth, headersFor, resolveRedirect, describeUrl, get, getJson, getText, download, HttpError };
