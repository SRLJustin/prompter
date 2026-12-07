'use strict';
// The lifetime stats' view of a Codex CLI folder in another user's home (src/server/statsImport.js):
// where its rollout files are.

const fs = require('fs');
const path = require('path');

const readdir = d => { try { return fs.readdirSync(d); } catch { return []; } };

/** The chats in `home`: [{ id, file }]. `file` is a session handle (sessionStats reads it). */
function chats(home) {
  const out = [];
  const root = path.join(home, '.codex', 'sessions');
  for (const y of readdir(root)) for (const m of readdir(path.join(root, y))) for (const d of readdir(path.join(root, y, m))) {
    for (const n of readdir(path.join(root, y, m, d))) {
      const x = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(n);
      if (x) out.push({ id: x[1], file: path.join(root, y, m, d, n) });
    }
  }
  return out;
}

module.exports = { dir: '.codex', chats };
