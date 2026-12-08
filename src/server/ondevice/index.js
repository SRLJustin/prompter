'use strict';
// The on-device model: a small language model that runs on this computer for the small jobs
// around a chat, the same for every provider and without a request to anyone:
//   names    a short name for a new session (runs.js hands it to each provider's autoTitle);
//   replies  the suggested next message, where the provider's own model gave none;
//   code     completion at the caret in Code view.
// It is off until the user turns it on (the offer on first start, or Settings). Turning it on
// downloads the runtime and the model (./catalog.js) into <dataDir>/ondevice; turning it off
// stops it (and drops a download that had not finished), and Remove deletes the files. Nothing of a chat leaves the computer through it.
//
// prefs.onDevice = { enabled, names, replies, code, asked, model }   (model: an id of the catalog; none: its first)

const fs = require('fs');
const path = require('path');
const { RUNTIME, MODELS, runtimeFor } = require('./catalog');
const { download, extract } = require('./fetch');
const { createServer } = require('./server');
const tasks = require('./tasks');

const USES = ['names', 'replies', 'code'];

// The archive holds llama.cpp's whole toolbox. Only the server and the libraries are kept: about
// a quarter of the runtime's size is tools Prompter never starts.
function prune(dir, depth = 2) {
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0) prune(f, depth - 1); continue; }
    if (/^llama-server(\.exe)?$/i.test(e.name) || /\.(dylib|dll)$|\.so(\.\d+)*$/i.test(e.name) || /^licen[sc]e/i.test(e.name)) continue;
    try { fs.unlinkSync(f); } catch {}
  }
}

function findBin(dir, depth = 2) {
  const name = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  if (entries.some(e => e.isFile() && e.name === name)) return path.join(dir, name);
  if (depth > 0) for (const e of entries) if (e.isDirectory()) { const f = findBin(path.join(dir, e.name), depth - 1); if (f) return f; }
  return null;
}

/**
 * @param {{ dataDir:string, prefs:() => Object, save:() => void, platform?:string, arch?:string, catalog?:{runtime:Object|null, model?:Object, models?:Object[]}, fetch?:{download:Function, extract:Function}, server?:Object }} o
 */
function createOnDevice(o) {
  const dir = path.join(o.dataDir, 'ondevice');
  const runtime = o.catalog ? o.catalog.runtime : runtimeFor(o.platform, o.arch);
  // The models offered here, and the one in use: the user's choice, else the first (the smallest).
  const models = (o.catalog ? o.catalog.models || [o.catalog.model] : MODELS).filter(m => !m.gpuOnly || (runtime && runtime.gpu));
  let model, modelFile;
  function choose() { model = models.find(m => m.id === conf().model) || models[0]; modelFile = path.join(dir, model.file); }
  choose();
  const net = o.fetch || { download, extract };
  const runtimeDir = runtime ? path.join(dir, `runtime-${runtime.id}`) : null;
  // Where the server program is, looked up once (the folder is searched) and again after an install or a removal.
  let binAt;
  const bin = () => { if (binAt === undefined || (binAt && !fs.existsSync(binAt))) binAt = runtimeDir ? findBin(runtimeDir) : null; return binAt; };
  const server = o.server || createServer({ dir, bin, model: () => (modelReady() ? modelFile : null), context: model.context, gpu: !!(runtime && runtime.gpu) });

  let job = null;   // { promise, abort, step, done, total }
  let error = null;

  function conf() {
    const p = o.prefs();
    if (!p.onDevice || typeof p.onDevice !== 'object' || Array.isArray(p.onDevice)) p.onDevice = {};
    return p.onDevice;
  }
  function modelReady() { try { return fs.statSync(modelFile).size === model.size; } catch { return false; } }
  const installed = () => !!(bin() && modelReady());
  const uses = () => { const c = conf(); return Object.fromEntries(USES.map(k => [k, c[k] !== false])); };
  /** Whether a job can be given to the model right now. */
  const ready = use => !!(conf().enabled && !job && installed() && (!use || uses()[use]) && !(use === 'code' && model.code === false));

  async function install(signal) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const total = (bin() ? 0 : runtime.size) + (modelReady() ? 0 : model.size);
    let before = 0;
    Object.assign(job, { total, done: 0 });
    if (!bin()) {
      job.step = 'runtime';
      const archive = path.join(dir, runtime.file), tmp = runtimeDir + '.tmp';
      await net.download({ url: runtime.url, dest: archive, size: runtime.size, sha256: runtime.sha256, signal, onProgress: n => { job.done = n; } });
      fs.rmSync(tmp, { recursive: true, force: true });
      await net.extract(archive, tmp);
      if (!findBin(tmp)) throw new Error('the runtime download has no llama-server in it');
      prune(tmp);
      fs.rmSync(runtimeDir, { recursive: true, force: true });
      fs.renameSync(tmp, runtimeDir); binAt = undefined;
      try { fs.unlinkSync(archive); } catch {}
      before = runtime.size;
    }
    if (!modelReady()) {
      job.step = 'model';
      try { fs.unlinkSync(modelFile); } catch {}
      await net.download({ url: model.url, dest: modelFile, size: model.size, sha256: model.sha256, signal, onProgress: n => { job.done = before + n; } });
    }
    // The first start of a new runtime is slow (the system checks the new program, the graphics
    // code is built once): done here, while the user is told it is being set up, so the first
    // real request is as quick as every later one.
    job.step = 'start';
    try { await server.request('/v1/chat/completions', tasks.titleRequest('hello'), { timeoutMs: 60000 }); } catch (e) { throw new Error('the model could not be started on this computer: ' + String((e && e.message) || e)); }
    // Files of an older runtime or model.
    for (const f of fs.readdirSync(dir)) {
      if (f === path.basename(runtimeDir) || f === model.file || f === 'server.pid' || f === 'llm.sock') continue;
      if (f.startsWith('runtime-') || f.endsWith('.gguf') || f.endsWith('.part') || f.endsWith('.tmp')) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    }
  }
  function clearPartial() {
    let names; try { names = fs.readdirSync(dir); } catch { return; }
    for (const f of names) if (f.endsWith('.part') || f.endsWith('.tmp') || (runtime && f === runtime.file)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch {}
  }
  function startInstall() {
    if (job || !runtime || installed()) return;
    const ctl = new AbortController();
    error = null;
    const j = job = { abort: () => ctl.abort(), step: 'runtime', done: 0, total: 0, promise: null };
    j.promise = install(ctl.signal).then(() => {}, e => { if (!ctl.signal.aborted) error = String((e && e.message) || e); }).then(() => { if (job === j) job = null; });
  }

  /** What Settings and the first-start offer show. */
  function status() {
    const c = conf(), inst = installed();
    return {
      supported: !!runtime, enabled: !!c.enabled, asked: !!c.asked, uses: uses(),
      state: !runtime ? 'unsupported' : job ? 'installing' : c.enabled && inst ? 'ready' : c.enabled && error ? 'error' : 'off',
      installed: inst, step: job ? job.step : null, done: job ? job.done : 0, total: job ? job.total : 0, error: c.enabled ? error : null,
      loaded: server.loaded(),
      downloadBytes: runtime ? runtime.size + model.size : 0,
      model: { id: model.id, name: model.name, license: model.license, source: model.source, code: model.code !== false },
      // What can be chosen, with what each one takes: the download and, roughly, the memory while loaded.
      // (Download: with the runtime, while that is not here yet. Unpacked: what stays on disk.)
      gpu: !!(runtime && runtime.gpu),
      models: models.map(m => ({ id: m.id, name: m.name, note: m.note || '', downloadBytes: m.size + (runtime && !bin() ? runtime.size : 0), unpackedBytes: m.size + (runtime ? runtime.unpacked || runtime.size * 2 : 0), memoryBytes: m.memory || m.size, code: m.code !== false, selected: m === model })),
 runtime: { name: 'llama.cpp', license: RUNTIME.license, source: RUNTIME.source },
    };
  }
  /** Turn it on or off, choose what it is used for, or note that the offer was answered. */
  function set(b = {}) {
    const c = conf();
    if (b.asked != null) c.asked = !!b.asked;
    for (const k of USES) if (b[k] != null) c[k] = !!b[k];
    // Another model: the one in use is stopped; when the feature is on, the new one is downloaded
    // (the old file goes once that worked: see install()).
    if (b.model != null && b.model !== model.id) {
      if (!models.some(m => m.id === b.model)) throw new Error('That model is not one of the choices.');
      const j = job; if (j) j.abort();
      server.stop(); error = null;
      c.model = b.model; choose();
      if (c.enabled && b.enabled == null) { if (j) j.promise.then(() => { if (conf().enabled) startInstall(); }); else startInstall(); }
    }
    if (b.enabled != null) {
      if (b.enabled && !runtime) throw new Error('There is no on-device model for this kind of computer.');
      c.enabled = !!b.enabled; c.asked = true;
      if (c.enabled) startInstall();
      else {
        const j = job; if (j) j.abort();
        server.stop(); error = null;
        // Turned off before it was installed: the half-finished download is not kept around.
        if (!installed()) Promise.resolve(j && j.promise).then(() => { if (!conf().enabled && !job) clearPartial(); });
      }
    }
    o.save();
    return status();
  }
  /** Turn it off and delete what was downloaded. */
  async function remove() {
    const c = conf(); c.enabled = false; o.save();
    const j = job; if (j) { j.abort(); await j.promise; }
    server.stop(); error = null;
    fs.rmSync(dir, { recursive: true, force: true }); binAt = undefined;
    return status();
  }

  // ---- the jobs. Each resolves with null when the model is off, busy installing, fails or
  // gives nothing usable: the caller carries on without it.
  async function ask(use, urlPath, body, timeoutMs, signal) {
    if (!ready(use)) return null;
    try { return await server.request(urlPath, body, { timeoutMs, signal }); } catch { return null; }
  }
  const chatText = r => (r && r.choices && r.choices[0] && r.choices[0].message && typeof r.choices[0].message.content === 'string' ? r.choices[0].message.content : null);

  /** A short name for a session from its first message. */
  async function title(prompt) {
    if (!prompt || !tasks.nameable(prompt)) return null;
    // The model's first choice, and when that is not a usable name, others (a few hundredths of a second each).
    const names = [];
    for (let i = 0; i < tasks.TITLE_ATTEMPTS; i++) {
      const r = await ask('names', '/v1/chat/completions', tasks.titleRequest(prompt, i), 8000);
      if (!r) break; // off, or the model failed: asking again will not help
      const t = tasks.titleFrom(chatText(r), prompt);
      if (t && !names.includes(t)) names.push(t);
      if (names.length) break; // its first usable answer is nearly always its best
    }
    return tasks.bestTitle(names, prompt);
  }
  /** The next message the user is likely to send, from the last exchange. */
  async function suggest(last) {
    if (!last || !String(last.assistant || '').trim()) return null;
    for (let i = 0; i < tasks.ATTEMPTS; i++) {
      const r = await ask('replies', '/v1/chat/completions', tasks.suggestRequest(last, i), 6000);
      if (!r) return null;
      const t = tasks.suggestionFrom(chatText(r), last);
      if (t) return t;
    }
    return null;
  }
  // Code completion: only the newest request matters. A new one cancels the one before it,
  // whether that still waits its turn or is being generated, so the model never works on text
  // the user has already typed past.
  let coding = null;
  async function complete(q) {
    if (!q || !ready('code')) return null;
    if (coding) coding.abort();
    const ctl = coding = new AbortController();
    const r = await ask('code', '/infill', tasks.infillRequest(q), 4000, ctl.signal);
    if (coding === ctl) coding = null;
    return ctl.signal.aborted ? null : tasks.completionFrom(r && r.content, q);
  }

  // Turned on before, but the download never finished (Prompter was closed): carry on.
  if (conf().enabled && runtime && !installed()) startInstall();

  /** Load the model ahead of a job that is coming (a turn has started): the job then finds it loaded. */
  function warm() { if (ready() && !server.loaded()) server.request('/health', null, { timeoutMs: 20000, method: 'GET' }).catch(() => {}); }

  return { status, set, remove, ready, title, suggest, complete, warm, close() { if (job) job.abort(); server.close(); }, _job: () => job };
}

module.exports = { createOnDevice, USES };
