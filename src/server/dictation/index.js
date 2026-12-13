'use strict';
// The speech model is independent of the chat provider and the optional chat naming model.
// Only catalog ids can select files. Downloads use the same size and digest checks as on-device chat.
const fs = require('fs');
const path = require('path');
const { download } = require('../ondevice/fetch');

const SOURCE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/';
const MODELS = [
  { id: 'tiny', name: 'Tiny', size: 77691713, sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21' },
  { id: 'base', name: 'Base', size: 147951465, sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe' },
  { id: 'small', name: 'Small', size: 487601967, sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b' },
];
const binding = `@fugood/node-whisper-${process.platform}-${process.arch}`;
function supported() { try { require.resolve(binding); return true; } catch { return false; } }

// A single Whisper context per recording, always outside the main process. The
// renderer sends another window only when the preceding one has an answer.
function createRecognizer(filePath) {
  const child = require('electron').utilityProcess.fork(path.join(__dirname, 'speech.js'), [], { serviceName: 'Prompter dictation', stdio: 'ignore' });
  let pending, closed = false;
  function close(error) {
    if (closed) return;
    closed = true;
    if (child.pid) child.kill();
    if (error) pending?.reject(error); else pending?.resolve('');
    pending = null;
  }
  const exited = () => close(new Error('Whisper stopped unexpectedly. Try a smaller model.'));
  child.once('exit', exited);
  child.once('error', exited);
  child.on('message', m => {
    if (m.error) return close(new Error(m.error));
    pending?.resolve(m.text);
    pending = null;
  });
  function run(pcm) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error('Whisper stopped. Please try again.'));
      pending = { resolve, reject };
      const send = () => {
        if (closed) return child.kill();
        try { child.postMessage({ binding, filePath, pcm }); } catch (e) { close(e); }
      };
      if (child.pid) send(); else child.once('spawn', send);
    });
  }
  return { run, close };
}

function createDictation({ dataDir, store, fetch = download, open = createRecognizer, available = supported() }) {
  const dir = path.join(dataDir, 'dictation');
  const file = m => path.join(dir, `ggml-${m.id}.bin`);
  const installed = m => fs.statSync(file(m), { throwIfNoEntry: false })?.size === m.size;
  const selected = () => MODELS.find(m => m.id === store.state.prefs.dictationModel && installed(m));
  let job, session;
  function stop(error) {
    if (!session) return;
    clearTimeout(session.timer);
    session.recognizer.close(error);
    session = null;
  }
  function status() {
    return {
      available, model: selected()?.id || null,
      models: MODELS.map(m => ({ id: m.id, name: m.name, size: m.size, installed: installed(m) })),
      download: job?.download ? { model: job.download, done: job.done } : null,
    };
  }
  function select(id) {
    store.state.prefs.dictationModel = id;
    store.save();
  }
  async function request(op, id, pcm) {
    if (op === 'status') return status();
    if (op === 'cancel') {
      if (job && job.id === id) job.abort();
      if (session && session.id === id) stop();
      return;
    }
    if (!available) throw new Error('Speech recognition is unavailable in this build.');
    const speech = op === 'preview' || op === 'transcribe';
    if (job || (session && (!speech || session.id !== id || session.busy))) throw new Error('Dictation is busy. Try again in a moment.');
    if (speech) {
      const m = selected();
      if (!m) throw new Error('Choose a dictation model first.');
      if (typeof id !== 'string' || !id || !(pcm instanceof ArrayBuffer) || !pcm.byteLength || pcm.byteLength % 2 || pcm.byteLength > 16000 * 2 * 30) throw new Error('Invalid dictation audio.');
      const current = session ||= { id, recognizer: open(file(m)) };
      clearTimeout(current.timer);
      current.busy = true;
      current.timer = setTimeout(() => stop(new Error('Dictation timed out. Try a smaller model.')), 120000);
      try {
        const text = await current.recognizer.run(pcm);
        if (current !== session) return '';
        clearTimeout(current.timer);
        current.busy = false;
        // Release the model on Done, or after a long pause or a lost window.
        if (op === 'transcribe') stop();
        else current.timer = setTimeout(stop, 30000);
        return text;
      } catch (e) {
        if (current === session) stop();
        throw e;
      }
    }
    const m = MODELS.find(x => x.id === id);
    if (!m) throw new Error('Unknown dictation model.');
    if (op === 'remove') {
      fs.rmSync(file(m), { force: true });
      fs.rmSync(file(m) + '.part', { force: true });
      if (store.state.prefs.dictationModel === id) select(null);
    } else if (op === 'select') {
      if (!installed(m)) {
        const dest = file(m), ctl = new AbortController();
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        job = { id, download: id, done: 0, abort: () => ctl.abort() };
        try {
          await fetch({ url: SOURCE + path.basename(dest), dest, size: m.size, sha256: m.sha256,
            signal: ctl.signal, onProgress: n => { job.done = n; } });
        } catch (e) {
          if (!ctl.signal.aborted) throw e;
        } finally {
          job = null;
        }
        if (ctl.signal.aborted) {
          fs.rmSync(dest + '.part', { force: true });
          return status();
        }
      }
      select(id);
    } else throw new Error('Unknown dictation operation.');
    return status();
  }
  return { request, close() { job?.abort(); stop(); } };
}

module.exports = { createDictation, MODELS };
