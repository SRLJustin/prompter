'use strict';
// Audio arrives in 100 ms blocks. Only one request can run at once. If the model
// falls behind, skip obsolete previews but keep every block for the next pass.
function createDictationStream({ recognize, preview, complete, fail }) {
  const queue = [];
  let current, committed = '', busy = false, ended = false, stopped = false;
  const join = (left, right) => [left, right].filter(Boolean).join(' ');

  function push(block) {
    if (ended || stopped) return;
    if (!current) {
      current = { blocks: [], voice: 0, sent: 0, text: '' };
      queue.push(current);
    }
    let power = 0;
    for (const sample of block) power += sample * sample;
    const blocks = current.blocks;
    blocks.push(block);
    // Retain a short lead-in before speech, but don't transcribe silence.
    if (power > block.length * 60 * 60) current.voice = blocks.length;
    if (!current.voice && blocks.length > 3) blocks.shift();
    const quiet = blocks.length - current.voice;
    // Prefer a pause between phrases. Bound the audio window even for someone
    // talking continuously, so latency does not grow with the length of a draft.
    if (current.voice && (quiet >= 12 || (blocks.length >= 60 && quiet >= 5) ||
        (blocks.length >= 120 && quiet >= 1) || blocks.length >= 180)) current = null;
    pump();
  }

  async function pump() {
    if (busy || stopped) return;
    busy = true;
    try {
      while (!stopped && queue.length) {
        const part = queue[0], sealed = part !== current;
        const count = part.blocks.length;
        const fresh = part.voice > part.sent;
        if (!sealed && (!fresh || count < 12 || count - part.sent < 9)) break;
        if (fresh && count >= 3) {
          const pcm = new Int16Array(count * 1600);
          part.blocks.forEach((b, i) => pcm.set(b, i * 1600));
          part.sent = count;
          const text = await recognize(pcm.buffer, ended && queue.length === 1);
          if (stopped) return;
          if (text && text !== part.text) {
            part.text = text;
            preview(join(committed, text));
          }
          // More audio or Done may have arrived during the request.
          continue;
        }
        if (!sealed) break;
        committed = join(committed, part.text);
        queue.shift();
      }
      if (ended && !stopped) { stopped = true; complete(committed); }
    } catch (e) { if (!stopped) fail(e); }
    finally { busy = false; }
  }

  return {
    push,
    finish() { ended = true; current = null; pump(); },
    cancel() { stopped = true; queue.length = 0; },
  };
}

if (typeof module !== 'undefined') module.exports = { createDictationStream };
