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
// The user can pick a larger model of the same family instead (MODELS below).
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

// The models the user can choose from, smallest first; the first is the one used until another
// is chosen (Settings, or the offer on first start). The Qwen2.5-Coder ones are Apache 2.0;
// the general ones after them are other makers'. All are 4-bit, at a fixed revision of the repository, so the file behind an address cannot change.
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
  // General models of other makers. `terms`: the maker's own terms, where the model is not under
  // an open-source licence: the user has to agree to them before it is downloaded.
  {
    id: 'gemma-3-1b-it-q4_k_m',
    name: 'Gemma 3 1B',
    note: 'General, small',
    license: 'Gemma Terms of Use',
    terms: { name: 'Gemma Terms of Use', url: 'https://ai.google.dev/gemma/terms' },
    source: 'https://huggingface.co/google/gemma-3-1b-it',
    url: 'https://huggingface.co/bartowski/google_gemma-3-1b-it-GGUF/resolve/116f76234503685a98f572982177b11d44ec8ff1/google_gemma-3-1b-it-Q4_K_M.gguf',
    file: 'google_gemma-3-1b-it-q4_k_m.gguf',
    size: 806058496,
    sha256: '12bf0fff8815d5f73a3c9b586bd8fee8e7b248c935de70dec367679873d0f29d',
    memory: 1.1e9,
    context: 2048,
  },
  {
    id: 'llama-3.2-3b-instruct-q4_k_m',
    name: 'Llama 3.2 3B',
    note: 'General',
    license: 'Llama 3.2 Community License',
    terms: { name: 'Llama 3.2 Community License', url: 'https://www.llama.com/llama3_2/license/' },
    source: 'https://huggingface.co/meta-llama/Llama-3.2-3B-Instruct',
    url: 'https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/5ab33fa94d1d04e903623ae72c95d1696f09f9e8/Llama-3.2-3B-Instruct-Q4_K_M.gguf',
    file: 'llama-3.2-3b-instruct-q4_k_m.gguf',
    size: 2019377696,
    sha256: '6c1a2b41161032677be168d354123594c0e6e67d2b9227c84f296ad037c728ff',
    memory: 2.6e9,
    context: 2048,
    gpuOnly: true,
  },
  {
    id: 'gemma-3-4b-it-q4_k_m',
    name: 'Gemma 3 4B',
    note: 'General, better answers',
    license: 'Gemma Terms of Use',
    terms: { name: 'Gemma Terms of Use', url: 'https://ai.google.dev/gemma/terms' },
    source: 'https://huggingface.co/google/gemma-3-4b-it',
    url: 'https://huggingface.co/bartowski/google_gemma-3-4b-it-GGUF/resolve/71506238f970075ca85125cd749c28b1b0eee84e/google_gemma-3-4b-it-Q4_K_M.gguf',
    file: 'google_gemma-3-4b-it-q4_k_m.gguf',
    size: 2489758112,
    sha256: '4996030242583a40aa151ff93f49ed787ac8c25e4120c3ae4588b2e2a7d1ae94',
    memory: 3.2e9,
    context: 2048,
    gpuOnly: true,
  },
  {
    id: 'phi-4-mini-instruct-q4_k_m',
    name: 'Phi-4 mini',
    note: 'General, better answers',
    license: 'MIT',
    source: 'https://huggingface.co/microsoft/Phi-4-mini-instruct',
    url: 'https://huggingface.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF/resolve/7ff82c2aaa4dde30121698a973765f39be5288c0/microsoft_Phi-4-mini-instruct-Q4_K_M.gguf',
    file: 'microsoft_phi-4-mini-instruct-q4_k_m.gguf',
    size: 2491874688,
    sha256: '01999f17c39cc3074afae5e9c539bc82d45f2dd7faa3917c66cbef76fce8c0c2',
    memory: 3.2e9,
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
