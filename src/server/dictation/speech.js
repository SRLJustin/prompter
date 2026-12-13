'use strict';
// Keep the model loaded while the user speaks. Each message replaces the current
// phrase, from its start to the newest audio (16 kHz mono signed PCM).
const maxThreads = Math.min(6, require('os').availableParallelism());
let context, language = 'auto';
process.parentPort.on('message', async ({ data: { binding, filePath, pcm } }) => {
  try {
    if (!context) {
      const { WhisperContext } = require(binding);
      context = await new WhisperContext({ filePath, useGpu: false });
    }
    const answer = await context.transcribeData(pcm, {
      language, audioCtx: 'auto', maxThreads, bestOf: 1, temperatureInc: 0, suppressNst: true,
    }).promise;
    // Auto detection runs the encoder twice. Wait for a confident result before
    // using the detected language for the rest of this recording.
    if (answer.language && answer.languageProb >= 0.9 && pcm.byteLength >= 80000) language = answer.language;
    process.parentPort.postMessage({ text: answer.result.trim() });
  } catch (e) {
    process.parentPort.postMessage({ error: e.message || 'Whisper could not transcribe the recording.' });
  }
});
