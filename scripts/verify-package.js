#!/usr/bin/env node
'use strict';
// Checks a packaged Prompter app before it is shipped:
//   - app.asar holds the back end, the web UI and the runtime UI libraries,
//   - node-pty's native binaries are unpacked next to it and built for the target platform/arch,
//   - no credentials or signing material slipped into the package,
//   - the Electron binary's fuses are flipped (scripts/packaging/fuses.js).
//
// Usage: node scripts/verify-package.js <dir> [--platform linux|darwin|win32] [--arch x64|arm64]
// <dir> is searched for app.asar (e.g. out/ from forge or dist/linux-unpacked from
// electron-builder). Platform/arch default to the host. Exits non-zero on any problem.

const fs = require('fs');
const path = require('path');
const { FUSES, readFuses } = require('./packaging/fuses');

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; };
const root = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const platform = opt('platform') || process.platform;
const arch = opt('arch') || process.arch;

const REQUIRED = [
  'package.json',
  'electron/main.js',
  'electron/preload.js',
  'electron/updater/index.js',
  'src/server/index.js',
  'src/server/routes.js',
  'src/server/pty.js',
  'src/server/dispatch.js',
  'src/server/assets.js',
  'src/server/mcp/socket.js',
  'electron/mcp-stdio.js',
  'electron/agent-turn.js',
  'src/server/agent/turn.js',
  'src/server/providers/compat/index.js',
  'src/web/providers.js',
  'src/web/transport.js',
  'src/web/index.html',
  'src/web/app.js',
  'src/web/updates.js',
  'src/web/app.css',
  'src/web/themes.css',
  'src/web/theme.js',
  'src/web/icon.svg',
  'node_modules/node-pty/package.json',
  'node_modules/node-pty/lib/index.js',
  'node_modules/@xterm/xterm/package.json',
  'node_modules/marked/package.json',
  'node_modules/dompurify/package.json',
  'src/web/code/view.js',
  'node_modules/monaco-editor/min/vs/loader.js',
  'node_modules/monaco-editor/min/vs/editor/editor.main.js',
];
if (platform === 'linux') REQUIRED.push('build/icon.png');

// Anything that looks like a credential or signing material must never be packaged.
const FORBIDDEN = [/(^|\/)gha-creds-[^/]*\.json$/, /(^|\/)\.credentials\.json$/, /(^|\/)\.env(\.|$)/, /\.(p12|pfx|p8|pem|key|mobileprovision)$/i];

const NATIVE_NEEDED = { linux: ['pty.node'], darwin: ['pty.node', 'spawn-helper'], win32: ['pty.node', 'conpty.node'] };

function findAll(dir, name, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.name === name) out.push(p);
    else if (e.isDirectory() && !e.name.endsWith('.asar.unpacked') && !e.isSymbolicLink()) findAll(p, name, out);
  }
  return out;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && !e.isSymbolicLink()) walk(p, out); else out.push(p);
  }
  return out;
}

/** CPU architecture of an ELF / PE / Mach-O file, or null when it is none of those. */
function binaryArch(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(4096);
    fs.readSync(fd, b, 0, b.length, 0);
    if (b.readUInt32BE(0) === 0x7f454c46) return { 0x3e: 'x64', 0xb7: 'arm64' }[b.readUInt16LE(18)] || 'elf-other';
    if (b.readUInt16LE(0) === 0x5a4d) {
      const pe = b.readUInt32LE(0x3c);
      if (pe + 6 <= b.length && b.readUInt32BE(pe) === 0x50450000) return { 0x8664: 'x64', 0xaa64: 'arm64' }[b.readUInt16LE(pe + 4)] || 'pe-other';
    }
    if (b.readUInt32LE(0) === 0xfeedfacf) return { 0x01000007: 'x64', 0x0100000c: 'arm64' }[b.readUInt32LE(4)] || 'macho-other';
    if (b.readUInt32BE(0) === 0xcafebabe) return 'universal';
    return null;
  } finally { fs.closeSync(fd); }
}

async function main() {
  if (!root || !fs.existsSync(root)) { console.error('usage: verify-package.js <dir> [--platform p] [--arch a]'); process.exit(2); }
  const { listPackage } = await import('@electron/asar');
  const asars = findAll(path.resolve(root), 'app.asar');
  if (!asars.length) { console.error(`[verify] no app.asar under ${root}`); process.exit(1); }

  let problems = 0;
  const fail = msg => { problems++; console.error(`[verify] FAIL ${msg}`); };

  for (const asar of asars) {
    console.log(`[verify] ${asar} (${platform}-${arch})`);
    const files = new Set(listPackage(asar).map(f => f.replace(/\\/g, '/').replace(/^\//, '')));
    for (const f of REQUIRED) if (!files.has(f)) fail(`missing from app.asar: ${f}`);
    for (const f of files) if (FORBIDDEN.some(r => r.test(f))) fail(`forbidden file in app.asar: ${f}`);
    for (const f of files) if (/^(scripts|test|docs|out|dist)\//.test(f) || f === 'forge.config.js') fail(`build-only file in app.asar: ${f}`);

    const unpacked = `${asar}.unpacked`;
    const speech = path.join(unpacked, 'node_modules', '@fugood', `node-whisper-${platform}-${arch}`, 'index.node');
    if (!fs.existsSync(speech) || ![arch, 'universal'].includes(binaryArch(speech))) fail(`missing or wrong architecture: ${speech}`);
    const ptyDir = path.join(unpacked, 'node_modules', 'node-pty');
    if (!fs.existsSync(ptyDir)) { fail(`node-pty is not unpacked (${ptyDir})`); continue; }
    const natives = walk(ptyDir).filter(f => binaryArch(f));
    for (const need of NATIVE_NEEDED[platform] || []) {
      if (!natives.some(f => path.basename(f) === need)) fail(`node-pty ${need} not found under ${ptyDir}`);
    }
    for (const f of natives) {
      const a = binaryArch(f);
      const rel = path.relative(path.dirname(asar), f);
      if (a !== arch && a !== 'universal') fail(`${rel} is ${a}, expected ${arch}`);
      else console.log(`[verify] ok ${rel} (${a})`);
    }
    for (const f of walk(path.dirname(asar))) {
      const rel = path.relative(path.dirname(asar), f).replace(/\\/g, '/');
      if (FORBIDDEN.some(r => r.test(rel))) fail(`forbidden file in resources: ${rel}`);
    }
    console.log(`[verify] ${files.size} files in app.asar, ${natives.length} native binaries unpacked`);

    // The app binary sits next to resources/ (Windows, Linux) or in Contents/MacOS (macOS).
    const resources = path.dirname(asar);
    const exeCandidates = platform === 'darwin' ? [path.join(resources, '..', 'MacOS', 'Prompter')]
      : platform === 'win32' ? [path.join(resources, '..', 'Prompter.exe')]
        : [path.join(resources, '..', 'prompter.bin'), path.join(resources, '..', 'prompter')];
    const exe = exeCandidates.find(f => fs.existsSync(f));
    if (!exe) fail(`app binary not found (looked for ${exeCandidates.join(', ')})`);
    else {
      try {
        const got = await readFuses(exe);
        for (const [name, want] of Object.entries(FUSES)) {
          if (got[name] !== want) fail(`fuse ${name} is ${got[name]}, expected ${want} (${exe})`);
        }
        console.log(`[verify] ok fuses in ${path.basename(exe)}`);
      } catch (e) { fail(`could not read fuses from ${exe}: ${e.message}`); }
    }
  }
  if (problems) { console.error(`[verify] ${problems} problem(s)`); process.exit(1); }
  console.log('[verify] package OK');
}

main().catch(e => { console.error(e); process.exit(1); });
