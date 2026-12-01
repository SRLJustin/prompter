// The UI's only way to reach Prompter's back end: IPC through the preload bridge
// (window.prompter.api / window.prompter.stream, electron/preload.js). There is no server and
// no fetch(); the rest of the UI uses the helpers below.
'use strict';

/** One API call. Resolves with the parsed JSON body; rejects with the API's error message. */
async function apiCall(method, path, body) {
  if (!window.prompter || typeof window.prompter.api !== 'function') throw new Error('Prompter bridge unavailable');
  const r = await window.prompter.api(method, path, body);
  if (r.status >= 400) throw new Error((r.json && r.json.error) || String(r.status));
  return r.json !== undefined ? r.json : r.text;
}
function getJSON(path) { return apiCall('GET', path); }
function postJSON(path, body) { return apiCall('POST', path, body || {}); }
/** A non-JSON answer (e.g. a session export) as text. */
async function getText(path) {
  const r = await window.prompter.api('GET', path);
  if (r.status >= 400) throw new Error((r.json && r.json.error) || String(r.status));
  return r.text != null ? r.text : JSON.stringify(r.json);
}

/**
 * The former Server-Sent Events streams, with the part of EventSource's interface the UI uses:
 * onmessage({ data }), onerror(), close() and readyState (0 connecting, 1 open, 2 closed). A
 * stream that ends or fails is CLOSED when onerror runs; it does not reconnect by itself.
 */
function openStream(path) {
  const s = { readyState: 1, onmessage: null, onerror: null, close() { if (s.readyState === 2) return; s.readyState = 2; stop(); } };
  const stop = window.prompter.stream(path,
    data => { if (s.readyState !== 2 && s.onmessage) s.onmessage({ data }); },
    () => { if (s.readyState === 2) return; s.readyState = 2; if (s.onerror) s.onerror(); });
  return s;
}
openStream.CLOSED = 2;
