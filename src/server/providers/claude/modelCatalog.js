'use strict';
// The CLI's built-in model catalog: per model its context window (and whether a 1M variant
// exists), output limit, knowledge cutoff and default effort. The CLI doesn't report this for
// models you haven't used, so it is read from the CLI itself: its program file carries the
// catalog as entries like {id:"claude-opus-5-5",family:"opus",...,context:{window:1e6,...},...}.
// The file is scanned once per CLI version (path + size + mtime), in chunks, and the result is
// cached in <dataDir>/model-catalog.json. Anything not found just means no extra details.

const fs = require('fs');
const path = require('path');
const { resolveLauncher } = require('./bin');

const CHUNK = 16 * 1024 * 1024, OVERLAP = 8192;
const ENTRY_RE = /\{id:"(claude-[a-z0-9-]+)",family:"([a-z]+)",display_name:"([^"]{1,40})"/g;

const num = v => { if (v == null) return null; const n = Number(String(v).replace(/_/g, '')); return Number.isFinite(n) ? n : null; };

/** One catalog entry's details from the text that follows its start. */
function parseEntry(text) {
  const ctx = (text.match(/context:\{([^}]*)\}/) || [])[1] || '';
  const field = (src, k) => (src.match(new RegExp(`(?:^|,)${k}:([^,}]+)`)) || [])[1];
  const truthy = v => v === '!0' || v === 'true';
  const out = (text.match(/max_output_tokens:\{([^}]*)\}/) || [])[1] || '';
  return {
    window: num(field(ctx, 'window')),
    maxWindow: num(field(ctx, 'maximum_window')),
    native1m: truthy(field(ctx, 'native_1m')),
    supports1m: truthy(field(ctx, 'supports_1m_suffix')) || truthy(field(ctx, 'supports_1m_beta')),
    maxOutput: num(field(out, 'default')) || num(field(out, 'upper')),
    cutoff: (text.match(/knowledge_cutoff:"([^"]{1,30})"/) || [])[1] || null,
    defaultEffort: (text.match(/default_effort:"([a-z]+)"/) || [])[1] || null,
  };
}

/** Scan a file (the CLI binary or its cli.js) for catalog entries: { id: details }. */
async function scanFile(file) {
  const found = {};
  const fh = await fs.promises.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    let pos = 0;
    while (pos < size) {
      const len = Math.min(CHUNK + OVERLAP, size - pos);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, pos);
      const text = buf.toString('latin1');
      ENTRY_RE.lastIndex = 0;
      let m;
      while ((m = ENTRY_RE.exec(text))) {
        if (found[m[1]]) continue;
        // Entries are ~1-2 KB; one that starts too near the chunk's end is picked up by the next.
        if (m.index > CHUNK && pos + len < size) continue;
        const d = parseEntry(text.slice(m.index, m.index + 4000));
        if (d.window) found[m[1]] = { family: m[2], label: m[3], ...d };
      }
      pos += CHUNK;
    }
  } finally { await fh.close(); }
  return found;
}

function cliFile() {
  const l = resolveLauncher();
  if (!l) return null;
  const js = (l.prefix || []).find(a => /\.[cm]?js$/i.test(a));
  try { return fs.realpathSync(js || l.file); } catch { return null; }
}

function createModelCatalog(dataDir) {
  const cacheFile = dataDir ? path.join(dataDir, 'model-catalog.json') : null;
  let mem = null, pending = null;
  /** { id: details } for the installed CLI; {} until known. Never throws. */
  async function get() {
    const file = cliFile();
    if (!file) return {};
    let st; try { st = fs.statSync(file); } catch { return {}; }
    const key = `${file}|${st.size}|${st.mtimeMs}`;
    if (mem && mem.key === key) return mem.models;
    if (!mem && cacheFile) { try { const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); if (c.key === key) { mem = c; return c.models; } } catch {} }
    if (!pending) {
      pending = scanFile(file).then(models => {
        mem = { key, models, at: Date.now() };
        if (cacheFile) { try { fs.writeFileSync(cacheFile, JSON.stringify(mem)); } catch {} }
        return models;
      }).catch(() => ({})).finally(() => { pending = null; });
    }
    return pending;
  }
  return { get };
}

module.exports = { createModelCatalog, parseEntry, scanFile };
