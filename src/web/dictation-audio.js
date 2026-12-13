'use strict';
// The context resamples the microphone to 16 kHz. Send 100 ms at a time and flush
// the last few samples on Done, in order with the earlier blocks.
class DictationAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Int16Array(1600);
    this.at = 0;
    this.port.onmessage = () => {
      if (this.at) this.port.postMessage(this.block.slice(0, this.at));
      this.port.postMessage(null);
      this.stopped = true;
    };
  }
  process(inputs) {
    if (this.stopped) return false;
    const samples = inputs[0][0];
    if (samples) for (let i = 0; i < samples.length; i++) {
      this.block[this.at++] = Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767);
      if (this.at === this.block.length) {
        this.port.postMessage(this.block);
        this.at = 0;
      }
    }
    return true;
  }
}
registerProcessor('dictation-audio', DictationAudio);
