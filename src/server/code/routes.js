'use strict';
// /api/code/* for the Code view. Reads are GET, everything that changes a file is POST; three
// paths are event streams (watch, search, lsp/open). Calls come from Prompter's own window over
// IPC (../dispatch.js); the main process has already checked the sender.

/**
 * @param {Object} o
 * @param {ReturnType<import('./service').createCodeService>} o.code
 * @param {ReturnType<import('./lsp').createLsp>} o.lsp
 * @param {(res, code, obj) => void} o.json
 * @param {(req) => Promise<object>} o.readBody
 */
function createCodeRoutes({ code, lsp, json, readBody }) {
  const q = (url, k) => url.searchParams.get(k);
  const GET = {
    list: url => code.list(q(url, 'dir')),
    read: url => code.read(q(url, 'path')),
    git: url => code.gitInfo(q(url, 'root')),
    head: url => code.head(q(url, 'path')),
    blame: url => code.blame(q(url, 'path')),
    'lsp/servers': async url => ({ servers: lsp.servers(q(url, 'root') || null) }),
  };
  const POST = {
    write: b => code.write(b),
    stat: async b => ({ files: await code.stat(b.paths) }),
    create: b => code.create(b),
    rename: b => code.rename(b),
    copy: b => code.copy(b),
    remove: b => code.remove(b.paths),
    'lsp/send': async b => lsp.send(b.sid, b.msgs),
    'lsp/install': b => lsp.install(b.id),
  };

  // An event stream that lives until the window closes it: `start(send, end)` returns close().
  async function streamRoute(req, res, start) {
    let gone = false, stop = null;
    const send = ev => { if (!gone && !res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`); };
    const end = () => { if (!gone && !res.writableEnded) res.end(); };
    req.on('close', () => { gone = true; if (stop) stop(); });
    // The stream opens before the first event, so the events queue until the headers are out.
    const early = [];
    let live = false;
    const emit = ev => { if (live) send(ev); else early.push(ev); };
    try { stop = await start(emit, () => { if (live) end(); else early.push(null); }); }
    catch (e) { json(res, e.status || 400, { error: (e && e.message) || String(e) }); return; }
    if (gone) { stop(); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(': open\n\n');
    live = true;
    for (const ev of early) { if (ev === null) end(); else send(ev); }
  }
  const STREAMS = {
    watch: (url, send) => code.subscribe(q(url, 'root'), send).then(sub => () => sub.close()),
    search: async (url, send, end) => code.search(q(url, 'root'), {
      query: q(url, 'q'), regex: q(url, 'regex') === '1', matchCase: q(url, 'case') === '1', wholeWord: q(url, 'word') === '1',
      include: q(url, 'include') || '', exclude: q(url, 'exclude') || '', max: q(url, 'max'), engine: q(url, 'engine') || null,
    }, ev => { send(ev); if (ev.done) end(); }),
    'lsp/open': async (url, send, end) => { const s = lsp.open(q(url, 'root'), q(url, 'id'), ev => { send(ev); if (ev.exit) end(); }); return () => s.close(); },
  };

  /** Returns true when the request was handled. */
  return async function codeRoute(req, res, url) {
    const name = url.pathname.slice('/api/code/'.length);
    if (req.method === 'GET' && Object.hasOwn(STREAMS, name)) { await streamRoute(req, res, (send, end) => STREAMS[name](url, send, end)); return true; }
    const table = req.method === 'GET' ? GET : req.method === 'POST' ? POST : null;
    if (!table || !Object.hasOwn(table, name)) {
      const other = req.method === 'GET' ? POST : GET;
      if (Object.hasOwn(other, name)) { json(res, 405, { error: `use ${req.method === 'GET' ? 'POST' : 'GET'}` }); return true; }
      return false;
    }
    try {
      const b = req.method === 'POST' ? await readBody(req) : null;
      json(res, 200, await table[name](req.method === 'POST' ? (b && typeof b === 'object' ? b : {}) : url));
    } catch (e) {
      const extra = {}; for (const k of ['conflict', 'mtime']) if (e && e[k] != null) extra[k] = e[k];
      json(res, e.status || 400, { error: (e && e.message) || String(e), ...extra });
    }
    return true;
  };
}

module.exports = { createCodeRoutes };
