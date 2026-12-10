// The UI's only way to reach Prompter's back end: IPC through the preload bridge
// (window.prompter.api / window.prompter.stream, electron/preload.js). There is no server and
// no fetch(); the rest of the UI uses the helpers below.
'use strict';

/** One API call. Resolves with the parsed JSON body; rejects with the API's error message. */
async function apiCall(method, path, body) {
  if (!window.prompter || typeof window.prompter.api !== 'function') throw new Error('Prompter bridge unavailable');
  const r = await window.prompter.api(method, path, body);
  if (r.status >= 400) throw new Error((r.json && r.json.error) || String(r.status));
  if (r.jsonText != null) return JSON.parse(r.jsonText); // a large answer comes as text (electron/main.js)
  return r.json !== undefined ? r.json : r.text;
}
function getJSON(path) { return apiCall('GET', path); }
function postJSON(path, body) { return apiCall('POST', path, body || {}); }
/** A non-JSON answer (e.g. a session export) as text. */
async function getText(path) {
  const r = await window.prompter.api('GET', path);
  if (r.status >= 400) throw new Error((r.json && r.json.error) || String(r.status));
  return r.text != null ? r.text : r.jsonText != null ? r.jsonText : JSON.stringify(r.json);
}

/**
 * The former Server-Sent Events streams, with the part of EventSource's interface the UI uses:
 * onmessage({ data }), onopen(), onerror(), close() and readyState (0 connecting, 1 open,
 * 2 closed).
 *
 * Without o.reconnectMs a stream that ends or fails is CLOSED when onerror runs (chat runs and
 * terminals: they end on purpose, and reopening one would replay it). With o.reconnectMs it
 * behaves like EventSource for long-lived streams (/api/mcp/events): onerror runs with
 * readyState CONNECTING, the stream is opened again after that many milliseconds and onopen runs
 * again; only close() stops it.
 */
function openStream(path, o = {}) {
  const retryMs = Number(o.reconnectMs) > 0 ? Number(o.reconnectMs) : 0;
  let stop = null, timer = null, opened = false;
  const s = {
    readyState: 0, onmessage: null, onopen: null, onerror: null,
    close() { if (s.readyState === 2) return; s.readyState = 2; clearTimeout(timer); if (stop) { const f = stop; stop = null; f(); } },
  };
  function connect() {
    if (s.readyState === 2) return;
    s.readyState = 1;
    const again = opened; opened = true;
    stop = window.prompter.stream(path,
      data => { if (s.readyState !== 2 && s.onmessage) s.onmessage({ data }); },
      () => {
        if (s.readyState === 2) return;
        stop = null;
        s.readyState = retryMs ? 0 : 2;
        if (s.onerror) { try { s.onerror(); } catch {} }
        if (retryMs && s.readyState === 0) timer = setTimeout(connect, retryMs);
      });
    // IPC streams have no handshake: they are open once asked for. A reconnect says so too.
    const mine = stop;
    Promise.resolve().then(() => { if (stop === mine && s.readyState === 1 && s.onopen) s.onopen({ reconnected: again }); });
  }
  connect();
  return s;
}
openStream.CONNECTING = 0;
openStream.OPEN = 1;
openStream.CLOSED = 2;
