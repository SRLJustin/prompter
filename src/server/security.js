'use strict';
// Request gatekeeping for the local server.
//
// The server only listens on 127.0.0.1, but any local process or any web page open in a
// browser could still try to reach it. Every request therefore has to pass:
//  1. Host check: the Host header must name this server (blocks DNS-rebinding attacks).
//  2. Origin / Sec-Fetch-Site check: browsers may only call it from its own origin. Other
//     localhost ports count as "same-site" for cookies, so SameSite alone isn't enough.
//  3. Launch token: a random per-launch secret, sent as an HttpOnly cookie (set once from
//     /?token=...) or an X-Prompter-Token header. Unknown local processes don't have it.

const crypto = require('crypto');

function createGate({ token, port }) {
  const cookieName = `prompter_token_${port}`; // cookies ignore ports; keep instances apart
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const tokenBuf = Buffer.from(token);

  function matches(candidate) {
    if (!candidate) return false;
    const b = Buffer.from(String(candidate));
    return b.length === tokenBuf.length && crypto.timingSafeEqual(b, tokenBuf);
  }

  function cookieToken(req) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === cookieName) {
        try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; } // malformed: treat as missing
      }
    }
    return null;
  }

  /** Returns null when the request may proceed, else [status, message]. */
  function check(req) {
    if (!hosts.has(String(req.headers.host || '').toLowerCase())) return [403, 'forbidden host'];
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return [403, 'forbidden origin'];
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return [403, 'cross-site request blocked'];
    return null;
  }

  function authorized(req) {
    return matches(req.headers['x-prompter-token']) || matches(cookieToken(req));
  }

  function setCookieHeader() {
    return `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`;
  }

  return { check, authorized, matches, setCookieHeader };
}

function newToken() { return crypto.randomBytes(32).toString('base64url'); }

module.exports = { createGate, newToken };
