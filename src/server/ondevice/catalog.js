'use strict';
// What the on-device model is made of: one small language model and the program that runs it.
// Both are downloaded when the user turns the feature on (never shipped in the installer), from
// the addresses below and nowhere else, and are used only when their size and SHA-256 match.
//
//  - The runtime is llama.cpp's own release build of `llama-server` (MIT), one archive per
//    platform. The CPU builds are used on Windows and Linux: a model this small answers fast
//    enough without a graphics card, and they need no driver. The macOS build uses Metal.
//  - The model is Qwen2.5-Coder 0.5B Instruct (Apache 2.0), 4-bit. Picked by measurement among
//    the models under 400 MB: it names chats and guesses a next message best. About 115 MB of memory while loaded on
//    Metal; on a CPU build the weights are in memory instead (about 350 MB).
//
// The user can pick another model instead (MODELS below).
//
// To move to a newer build or model: change the entries, with the new sizes and sums, and bump
// `id` so the old files are replaced.

const RUNTIME = {
  id: 'b12977',
  license: 'MIT',
  source: 'https://github.com/ggml-org/llama.cpp',
  base: 'https://github.com/ggml-org/llama.cpp/releases/download/b12977/',
  // <platform>-<arch> of this process -> the archive. `unpacked`: what is kept of it on disk (the
  // server and its libraries), measured; where it was not, twice the archive is a fair guess.
  assets: {
    'darwin-arm64': { file: 'llama-b12977-bin-macos-arm64.tar.gz', size: 17066377, sha256: '3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9', gpu: true, unpacked: 34e6 },
    'darwin-x64': { file: 'llama-b12977-bin-macos-x64.tar.gz', size: 12780508, sha256: '3c8fd1a9910907f13bb47481499222bad2ad47d23772347cb1c16663ace83a0f' },
    'linux-x64': { file: 'llama-b12977-bin-ubuntu-x64.tar.gz', size: 23770604, sha256: '59087e9af2e630a53bc41949c297b69a34d8c2b5aa6b60e1aa1fe11804d0a76b' },
    'linux-arm64': { file: 'llama-b12977-bin-ubuntu-arm64.tar.gz', size: 19314037, sha256: '529eec8ca95e3efda5bfe0adc5d9b14ea034dfeb43d6916028f75e74aa071b8d' },
    'win32-x64': { file: 'llama-b12977-bin-win-cpu-x64.zip', size: 25598865, sha256: '1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8' },
    'win32-arm64': { file: 'llama-b12977-bin-win-cpu-arm64.zip', size: 13533655, sha256: '623c2062368a14660c16d837c6b9c71e36981f21ed0bb80e226ac631552f0782' },
  },
};

// The models the user can choose from; the first is the one used until another is chosen
// (Settings, or the offer on first start). A model taken off this list falls back to the first,
// whose install deletes the old file. All are Apache 2.0 and 4-bit, at a fixed revision of the repository, so the file behind an address cannot change.
// `memory` is roughly what the model takes while it is loaded (weights and a 2048-token
// context): what the window tells the user before they choose. `gpuOnly`: offered only where
// the runtime uses the graphics processor; on a CPU it answers too slowly for these jobs.
const MODELS = [
  {
    id: 'qwen2.5-coder-0.5b-instruct-q4_k_m',
    name: 'Qwen2.5-Coder 0.5B',
    note: 'Fastest',
    license: 'Apache 2.0',
    source: 'https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct',
    url: 'https://huggingface.co/bartowski/Qwen2.5-Coder-0.5B-Instruct-GGUF/resolve/69a2c192eed24297fb09a34d8ba948b8624cc3e2/Qwen2.5-Coder-0.5B-Instruct-Q4_K_M.gguf',
    file: 'qwen2.5-coder-0.5b-instruct-q4_k_m.gguf',
    size: 397808288,
    sha256: '0128e77564e43d40682f82d7ebe8a9abdf0c24c8f55fa85629f8cc156b1b6560',
    memory: 0.5e9,
    context: 2048,
  },
  // Newer models (Qwen3.5, Gemma 4), Apache 2.0 too. They think before they answer unless told
  // not to: the server is started with no thinking budget and each request turns it off
  // (server.js, tasks.js), or the few tokens a name gets go to the thinking. `memory` measured on
  // the CPU build (2026-12-09); the GPU-only ones are estimated from the file size.
  {
    id: 'qwen3.5-0.8b-q4_0',
    name: 'Qwen3.5 0.8B',
    note: 'Newer, small',
    license: 'Apache 2.0',
    source: 'https://huggingface.co/Qwen/Qwen3.5-0.8B',
    url: 'https://huggingface.co/ggml-org/Qwen3.5-0.8B-GGUF/resolve/1c0b5292de5ccd62235595d1557c0d70d46c3d9d/Qwen3.5-0.8B-Q4_0.gguf',
    file: 'qwen3.5-0.8b-q4_0.gguf',
    size: 563036064,
    sha256: '57d1997790d1744fba5b40a7317df71ea5e2acee28c47e78f0cce39c0703f8cf',
    memory: 1.0e9,
    context: 2048,
  },
  {
    id: 'qwen2.5-coder-1.5b-instruct-q4_k_m',
    name: 'Qwen2.5-Coder 1.5B',
    note: 'Better answers',
    license: 'Apache 2.0',
    source: 'https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct',
    url: 'https://huggingface.co/bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/1af47f78b1f9b0c242fabe43f7a365d5a67f3207/Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf',
    file: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf',
    size: 986048800,
    sha256: 'f530705d447660a4336c329981af164b471b60b974b1d808d57e8ec9fe23b239',
    memory: 1.3e9,
    context: 2048,
  },
  {
    id: 'qwen3.5-2b-q4_k_m',
    name: 'Qwen3.5 2B',
    note: 'Newer, better answers',
    license: 'Apache 2.0',
    source: 'https://huggingface.co/Qwen/Qwen3.5-2B',
    url: 'https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf',
    file: 'qwen3.5-2b-q4_k_m.gguf',
    size: 1280835840,
    sha256: 'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223',
    memory: 1.9e9,
    context: 2048,
  },
  {
    id: 'gemma-4-e2b-it-q4_0',
    name: 'Gemma 4 E2B',
    note: 'General, quick, more memory',
    license: 'Apache 2.0',
    source: 'https://huggingface.co/google/gemma-4-E2B-it',
    url: 'https://huggingface.co/ggml-org/gemma-4-E2B-it-GGUF/resolve/2a8538c2e2d4687953a86c422c7c623cfd022880/gemma-4-E2B-it-Q4_0.gguf',
    file: 'gemma-4-e2b-it-q4_0.gguf',
    size: 2841481184,
    sha256: '8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52',
    memory: 4.0e9,
    context: 2048,
  },
  {
    id: 'qwen3.5-4b-q4_k_m',
    name: 'Qwen3.5 4B',
    note: 'Newer, best answers',
    license: 'Apache 2.0',
    source: 'https://huggingface.co/Qwen/Qwen3.5-4B',
    url: 'https://huggingface.co/ggml-org/Qwen3.5-4B-GGUF/resolve/8d43d974efc48399cb58957ad49c8b26bf5a109c/Qwen3.5-4B-Q4_K_M.gguf',
    file: 'qwen3.5-4b-q4_k_m.gguf',
    size: 3032091584,
    sha256: '217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14',
    memory: 3.6e9,
    context: 2048,
    gpuOnly: true,
  },
  {
    id: 'gemma-4-e4b-it-q4_0',
    name: 'Gemma 4 E4B',
    note: 'General, better answers',
    license: 'Apache 2.0',
    source: 'https://huggingface.co/google/gemma-4-E4B-it',
    url: 'https://huggingface.co/ggml-org/gemma-4-E4B-it-GGUF/resolve/8903cb408c7df39cde2ed15fac397e6d7be92951/gemma-4-E4B-it-Q4_0.gguf',
    file: 'gemma-4-e4b-it-q4_0.gguf',
    size: 4590807392,
    sha256: 'a555b900214b477d8880e7832e0b8925e139b0159640036b09fe472b6f2097f2',
    memory: 5.5e9,
    context: 2048,
    gpuOnly: true,
  },
  {
    id: 'qwen2.5-coder-7b-instruct-q4_k_m',
    name: 'Qwen2.5-Coder 7B',
    note: 'Best answers, slower',
    license: 'Apache 2.0',
    source: 'https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct',
    url: 'https://huggingface.co/bartowski/Qwen2.5-Coder-7B-Instruct-GGUF/resolve/1f629da0c8bed16b9e50cee91c70693650e66c35/Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf',
    file: 'qwen2.5-coder-7b-instruct-q4_k_m.gguf',
    size: 4683074336,
    sha256: '1664fccab734674a50763490a8c6931b70e3f2f8ec10031b54806d30e5f956b6',
    memory: 5.5e9,
    context: 2048,
    gpuOnly: true,
  },
];
const MODEL = MODELS[0];

/** The runtime archive for a platform, or null where there is none. */
function runtimeFor(platform = process.platform, arch = process.arch) {
  const a = RUNTIME.assets[`${platform}-${arch}`];
  return a ? { unpacked: a.size * 2, ...a, url: RUNTIME.base + a.file, id: RUNTIME.id } : null;
}

module.exports = { RUNTIME, MODEL, MODELS, runtimeFor };
