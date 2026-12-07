'use strict';
// What the on-device model is made of: one small language model and the program that runs it.
// Both are downloaded when the user turns the feature on (never shipped in the installer), from
// the addresses below and nowhere else, and are used only when their size and SHA-256 match.
//
//  - The runtime is llama.cpp's own release build of `llama-server` (MIT), one archive per
//    platform. The CPU builds are used on Windows and Linux: a model this small answers fast
//    enough without a graphics card, and they need no driver. The macOS build uses Metal.
//  - The model is Qwen2.5-Coder 0.5B Instruct (Apache 2.0), 4-bit. Picked by measurement among
//    the models under 400 MB: it names chats and guesses a next message best, and it is trained
//    to fill in code between a prefix and a suffix. About 115 MB of memory while loaded on
//    Metal; on a CPU build the weights are in memory instead (about 350 MB).
//
// To move to a newer build or model: change the entries, with the new sizes and sums, and bump
// `id` so the old files are replaced.

const RUNTIME = {
  id: 'b12977',
  license: 'MIT',
  source: 'https://github.com/ggml-org/llama.cpp',
  base: 'https://github.com/ggml-org/llama.cpp/releases/download/b12977/',
  // <platform>-<arch> of this process -> the archive.
  assets: {
    'darwin-arm64': { file: 'llama-b12977-bin-macos-arm64.tar.gz', size: 17066377, sha256: '3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9', gpu: true },
    'darwin-x64': { file: 'llama-b12977-bin-macos-x64.tar.gz', size: 12780508, sha256: '3c8fd1a9910907f13bb47481499222bad2ad47d23772347cb1c16663ace83a0f' },
    'linux-x64': { file: 'llama-b12977-bin-ubuntu-x64.tar.gz', size: 23770604, sha256: '59087e9af2e630a53bc41949c297b69a34d8c2b5aa6b60e1aa1fe11804d0a76b' },
    'linux-arm64': { file: 'llama-b12977-bin-ubuntu-arm64.tar.gz', size: 19314037, sha256: '529eec8ca95e3efda5bfe0adc5d9b14ea034dfeb43d6916028f75e74aa071b8d' },
    'win32-x64': { file: 'llama-b12977-bin-win-cpu-x64.zip', size: 25598865, sha256: '1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8' },
    'win32-arm64': { file: 'llama-b12977-bin-win-cpu-arm64.zip', size: 13533655, sha256: '623c2062368a14660c16d837c6b9c71e36981f21ed0bb80e226ac631552f0782' },
  },
};

const MODEL = {
  id: 'qwen2.5-coder-0.5b-instruct-q4_k_m',
  name: 'Qwen2.5-Coder 0.5B',
  license: 'Apache 2.0',
  source: 'https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct',
  // A fixed revision of the repository, so the file behind the address cannot change.
  url: 'https://huggingface.co/bartowski/Qwen2.5-Coder-0.5B-Instruct-GGUF/resolve/69a2c192eed24297fb09a34d8ba948b8624cc3e2/Qwen2.5-Coder-0.5B-Instruct-Q4_K_M.gguf',
  file: 'qwen2.5-coder-0.5b-instruct-q4_k_m.gguf',
  size: 397808288,
  sha256: '0128e77564e43d40682f82d7ebe8a9abdf0c24c8f55fa85629f8cc156b1b6560',
  context: 2048,
};

/** The runtime archive for a platform, or null where there is none. */
function runtimeFor(platform = process.platform, arch = process.arch) {
  const a = RUNTIME.assets[`${platform}-${arch}`];
  return a ? { ...a, url: RUNTIME.base + a.file, id: RUNTIME.id } : null;
}

module.exports = { RUNTIME, MODEL, runtimeFor };
