#!/usr/bin/env node
'use strict';
// Render the app icon set from src/web/icon.svg (the one source of truth for the icon).
//
//   build/icon.png            512px, loaded at runtime for the Linux window icon (electron/main.js)
//   build/icons/icon.ico      Windows exe + Squirrel setup icon (PNG-compressed entries)
//   build/icons/icon.icns     macOS bundle + DMG icon (PNG-compressed entries)
//   build/icons/png/NxN.png   Linux icon theme set used by electron-builder (deb/rpm/AppImage)
//
// The outputs are committed, so builds (and CI) never need this script or its rasterizer;
// re-run `npm run icons` after changing the SVG. ICO and ICNS are written by hand because both
// formats can embed plain PNG data, which avoids pulling in a native image toolchain.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SVG = path.join(ROOT, 'src', 'web', 'icon.svg');
const OUT = path.join(ROOT, 'build');

let Resvg;
try { ({ Resvg } = require('@resvg/resvg-js')); } catch {
  console.error('[icons] @resvg/resvg-js is not installed; run `npm install` (it is a devDependency).');
  process.exit(1);
}

const svg = fs.readFileSync(SVG, 'utf8');
const cache = new Map();
function png(size) {
  if (!cache.has(size)) cache.set(size, new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng());
  return cache.get(size);
}

function ico(sizes) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type 1 = icon
  header.writeUInt16LE(sizes.length, 4);
  const dir = Buffer.alloc(16 * sizes.length);
  const images = sizes.map(png);
  let offset = header.length + dir.length;
  sizes.forEach((s, i) => {
    const e = i * 16;
    dir.writeUInt8(s >= 256 ? 0 : s, e);     // 0 means 256
    dir.writeUInt8(s >= 256 ? 0 : s, e + 1);
    dir.writeUInt8(0, e + 2);                 // palette size
    dir.writeUInt8(0, e + 3);
    dir.writeUInt16LE(1, e + 4);              // colour planes
    dir.writeUInt16LE(32, e + 6);             // bits per pixel
    dir.writeUInt32LE(images[i].length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += images[i].length;
  });
  return Buffer.concat([header, dir, ...images]);
}

// ICNS element types that hold PNG data, by pixel size.
const ICNS_TYPES = [
  ['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
  ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512],
];
function icns() {
  const chunks = ICNS_TYPES.map(([type, size]) => {
    const data = png(size);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

function write(rel, buf) {
  const p = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, buf);
  console.log(`[icons] ${path.relative(ROOT, p)} (${buf.length} bytes)`);
}

write('icon.png', png(512));
write(path.join('icons', 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256]));
write(path.join('icons', 'icon.icns'), icns());
for (const s of [16, 32, 48, 64, 128, 256, 512, 1024]) write(path.join('icons', 'png', `${s}x${s}.png`), png(s));
