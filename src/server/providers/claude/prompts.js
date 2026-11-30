'use strict';
// Captured system prompts. Each transcript records the exact system prompt the CLI sent
// (`api-request-shape`), so Prompter can show it and reuse it as an instruction set.

const fs = require('fs');
const { listSessionFiles, sessionMeta } = require('./transcripts');

function firstShape(file) {
  const text = fs.readFileSync(file, 'utf8');
  const i = text.indexOf('"type":"api-request-shape"');
  if (i < 0) return null;
  const start = text.lastIndexOf('\n', i) + 1;
  const end = text.indexOf('\n', i);
  try { return JSON.parse(text.slice(start, end < 0 ? undefined : end)); } catch { return null; }
}
function promptFromShape(shape) {
  const sys = (shape && shape.shape && shape.shape.system) || [];
  return {
    version: shape.version, timestamp: shape.timestamp,
    blocks: sys.map(b => b.text || ''),
    tools: ((shape.shape && shape.shape.tools) || []).map(t => t.name).filter(Boolean),
  };
}

// Newest captured prompt per entrypoint (desktop app, CLI, print mode...).
let cache = { at: 0, list: [] };
function capturedPrompts() {
  if (Date.now() - cache.at < 60000) return cache.list;
  const want = new Map();
  const files = listSessionFiles().map(f => { try { return [f, fs.statSync(f).mtimeMs]; } catch { return null; } }).filter(Boolean).sort((a, b) => b[1] - a[1]);
  for (const [f] of files.slice(0, 150)) {
    let meta; try { meta = sessionMeta(f); } catch { continue; }
    const ep = meta.entrypoint || 'unknown';
    if (want.has(ep)) continue;
    const shape = firstShape(f);
    if (!shape) continue;
    const p = promptFromShape(shape);
    want.set(ep, { entrypoint: ep, sessionId: meta.id, title: meta.title, cwd: meta.cwd, ...p, chars: p.blocks.join('\n\n').length });
  }
  cache = { at: Date.now(), list: [...want.values()] };
  return cache.list;
}
const ENTRY_LABEL = { 'claude-desktop': 'Desktop app', 'sdk-cli': 'CLI (print mode)', cli: 'CLI (interactive)', 'claude-vscode': 'VS Code', 'sdk-ts': 'Agent SDK' };

function sessionPrompt(file) {
  const shape = firstShape(file);
  return shape ? { ...promptFromShape(shape), entrypoint: sessionMeta(file).entrypoint } : { blocks: [], tools: [] };
}

module.exports = { capturedPrompts, sessionPrompt, ENTRY_LABEL };
