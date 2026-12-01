'use strict';
// In-process dispatcher for Prompter's API. The UI's calls arrive over Electron IPC (see
// electron/preload.js: window.prompter.api / window.prompter.stream) and are handed to the same
// route handlers (./routes.js) that used to sit behind an HTTP server, through small request
// and response objects that look like Node's. Nothing listens on a port.
//
//   request(method, path, body) -> Promise<{ status, type, body }>   (body: the raw response text)
//   stream(path, onData, onEnd) -> close()                            (the former SSE streams)
//
// Validation here is about the transport; the routes still validate every field themselves.

const { Readable } = require('stream');
const { EventEmitter } = require('events');

const MAX_PATH = 8192;
const MAX_BODY = 5e6; // the same limit readBody() enforces
const METHODS = new Set(['GET', 'POST']);

class DispatchError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Checks the method, path and body a caller sent; returns the parsed URL. Throws DispatchError. */
function validate(method, path, body) {
  if (!METHODS.has(method)) throw new DispatchError(405, 'method must be GET or POST');
  if (typeof path !== 'string' || !path.startsWith('/api/') || path.length > MAX_PATH || /[\0\r\n\\]/.test(path) || path.includes('#')) {
    throw new DispatchError(400, 'path must be an /api/ path');
  }
  let url;
  // Parsed against a fixed base only to split path and query; a path that would name another
  // host (//x) or normalise outside /api/ (/api/../x) is refused rather than followed.
  try { url = new URL(path, 'http://prompter.invalid'); } catch { throw new DispatchError(400, 'bad path'); }
  if (url.host !== 'prompter.invalid' || !url.pathname.startsWith('/api/')) {
    throw new DispatchError(400, 'path must be an /api/ path');
  }
  let text = '';
  if (body != null) {
    if (method !== 'POST') throw new DispatchError(400, 'only POST takes a body');
    if (typeof body !== 'object' || Array.isArray(body)) throw new DispatchError(400, 'body must be a JSON object');
    try { text = JSON.stringify(body); } catch { throw new DispatchError(400, 'body must be plain JSON'); }
    if (text.length > MAX_BODY) throw new DispatchError(413, 'request body too large');
  }
  return { url, text };
}

function fakeRequest(method, url, text) {
  const req = new Readable({ read() {}, autoDestroy: false, emitClose: false });
  if (text) req.push(Buffer.from(text, 'utf8'));
  req.push(null);
  req.method = method;
  req.url = url.pathname + url.search;
  req.headers = text ? { 'content-type': 'application/json' } : {};
  return req;
}

/** A response object with the members the route handlers use (writeHead, write, end). */
function fakeResponse({ onChunk, onEnd }) {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.writeHead = (code, headers) => {
    res.statusCode = code;
    for (const [k, v] of Object.entries(headers || {})) res.setHeader(k, v);
    res.headersSent = true;
    return res;
  };
  res.write = chunk => {
    if (res.writableEnded) return false;
    res.headersSent = true;
    if (chunk != null) onChunk(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    return true;
  };
  res.end = chunk => {
    if (res.writableEnded) return res;
    if (chunk != null) res.write(chunk);
    res.writableEnded = true;
    res.headersSent = true;
    onEnd();
    res.emit('finish');
    return res;
  };
  res.destroy = () => res.end();
  return res;
}

/**
 * @param {(req, res, url: URL) => Promise<void>} route  createRouter() from ./routes.js
 */
function createDispatcher(route) {
  async function request(method, path, body) {
    let v;
    try { v = validate(method, path, body); }
    catch (e) { return { status: e.status || 400, type: 'application/json', body: JSON.stringify({ error: e.message }) }; }
    let out = '';
    let ended;
    const done = new Promise(r => { ended = r; });
    const res = fakeResponse({ onChunk: c => { out += c; }, onEnd: () => ended() });
    const req = fakeRequest(method, v.url, v.text);
    try {
      await route(req, res, v.url);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: String((e && e.message) || e) }));
      else res.end();
    }
    // Every route ends its response; streaming paths belong to stream(), not here.
    const ct = String(res.headers['content-type'] || '');
    if (/^text\/event-stream/.test(ct)) { req.emit('close'); return { status: 400, type: 'application/json', body: JSON.stringify({ error: 'this path is a stream; use stream()' }) }; }
    await done;
    return { status: res.statusCode, type: ct || 'application/json', body: out };
  }

  /**
   * Open one of the former Server-Sent Events streams (/api/run/<id>, /api/term/<id>/stream,
   * /api/mcp/events). onData(text) gets each event's data; onEnd(error|null) runs once when the
   * stream finishes, fails or is closed. Returns close().
   */
  function stream(path, onData, onEnd) {
    let closed = false;
    const finish = err => { if (closed) return; closed = true; try { onEnd(err || null); } catch {} };
    let v;
    try { v = validate('GET', path); }
    catch (e) { setImmediate(() => finish({ status: e.status || 400, error: e.message })); return () => {}; }
    let buf = '';
    let status = 200, sse = null, body = '';
    const res = fakeResponse({
      onChunk(c) {
        if (closed) return;
        if (sse === null) sse = /^text\/event-stream/.test(String(res.headers['content-type'] || ''));
        status = res.statusCode;
        if (!sse) { body += c; return; }
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(l[5] === ' ' ? 6 : 5)).join('\n');
          if (data) { try { onData(data); } catch {} }
        }
      },
      onEnd() {
        if (closed) return;
        if (sse === false || (sse === null && res.statusCode !== 200)) {
          let error = 'stream failed';
          try { error = JSON.parse(body).error || error; } catch {}
          finish({ status: res.statusCode || status, error });
        } else finish(null);
      },
    });
    const req = fakeRequest('GET', v.url, '');
    Promise.resolve().then(() => route(req, res, v.url)).catch(e => { if (!res.writableEnded) finish({ status: 500, error: String((e && e.message) || e) }); });
    return function close() {
      if (closed) return;
      closed = true;
      // The handlers drop their client on 'close', exactly as for a disconnected browser.
      req.emit('close');
      res.writableEnded = true;
    };
  }

  return { request, stream };
}

module.exports = { createDispatcher, validate, DispatchError };
