'use strict';
// "No folder" sessions: like the desktop app, a fresh scratch folder per session.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function makeScratch(root) {
  const d = new Date().toISOString().slice(0, 10);
  const dir = path.join(root, `scratch-${d}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = { makeScratch };
