'use strict';
// The Codex CLI's user settings file ($CODEX_HOME/config.toml), for the settings editor in
// Prompter's provider card. The file is TOML and the user's: it is read and written as text, and
// a control changes one top-level `key = value` line, so comments, order and every other key stay
// as they are. Each write keeps the previous file next to it (config.toml.prompter-backup), in
// the CLI's own folder: config.toml can hold keys (model_providers, MCP server env), and Prompter
// never copies anything credential-like into its own data dir. auth.json is never touched.
//
// There is no TOML parser here: `json` holds only the top-level scalars the controls need, and a
// saved file is checked for the shape of its lines, not for everything TOML forbids. The CLI
// itself is the judge of the file (`--strict-config` makes it say so).

const fs = require('fs');
const path = require('path');
const { configFile } = require('./paths');
const { tomlValue } = require('./toml');

const backupFile = () => configFile() + '.prompter-backup';
function readText() { try { return fs.readFileSync(configFile(), 'utf8'); } catch { return ''; } }

/**
 * Walks TOML text a line at a time, knowing when a line is inside a multi-line string or an
 * unclosed array or inline table. Calls `each(line, index, { top, start })`: `start` when the
 * line begins a statement, `top` while no table header has been seen. Throws on a statement
 * that is neither a table header nor `key = value`.
 */
const KEY = `(?:[A-Za-z0-9_-]+|"(?:[^"\\\\]|\\\\.)*"|'[^']*')`;
const STATEMENT = new RegExp(`^\\s*${KEY}(?:\\s*\\.\\s*${KEY})*\\s*=\\s*\\S`);
const HEADER = /^\s*\[\[?\s*[^\[\]]+?\s*\]\]?\s*(?:#.*)?$/;
function walk(text, each) {
  let multi = null, depth = 0, top = true;
  const lines = String(text).split(/\r?\n/);
  lines.forEach((line, n) => {
    const start = !multi && depth === 0;
    if (start && line.trim() && !/^\s*#/.test(line)) {
      if (HEADER.test(line)) { top = false; if (each) each(line, n, { top, start, header: true }); return; }
      if (!STATEMENT.test(line)) throw new Error(`line ${n + 1} is not TOML: ${line.trim().slice(0, 60)}`);
    }
    if (each) each(line, n, { top, start });
    for (let i = 0; i < line.length; i++) {
      if (multi) { if (multi === '"""' && line[i] === '\\') i++; else if (line.startsWith(multi, i)) { i += 2; multi = null; } continue; }
      const ch = line[i];
      if (ch === '#') break;
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) { multi = line.substr(i, 3); i += 2; continue; }
      if (ch === '"') { for (i++; i < line.length && line[i] !== '"'; i++) if (line[i] === '\\') i++; if (i >= line.length) throw new Error(`line ${n + 1}: a string is not closed`); continue; }
      if (ch === "'") { i = line.indexOf("'", i + 1); if (i < 0) throw new Error(`line ${n + 1}: a string is not closed`); continue; }
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') { if (--depth < 0) throw new Error(`line ${n + 1}: an unexpected ${ch}`); }
    }
  });
  if (multi) throw new Error('a multi-line string is not closed');
  if (depth) throw new Error('an array or table is not closed');
  return lines;
}

// One top-level `key = <scalar>` line: [whole, before the value, the value, after it (a comment)].
const SCALAR = /^(\s*([A-Za-z0-9_-]+)\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s#"'\[{]+)(\s*(?:#.*)?)$/;
function scalarOf(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw.startsWith("'")) return raw.slice(1, -1);
  if (raw.startsWith('"')) { try { return JSON.parse(raw.replace(/\\U([0-9a-fA-F]{8})/g, (m, h) => String.fromCodePoint(parseInt(h, 16)))); } catch { return undefined; } }
  const n = Number(raw.replace(/_/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

/** The top-level scalars of the file ({ model: 'gpt-5.5', ... }), or null when it cannot be read as TOML lines. */
function topLevel(text) {
  const out = {};
  try {
    walk(text, (line, n, at) => {
      if (!at.top || !at.start || at.header) return;
      const m = SCALAR.exec(line), v = m ? scalarOf(m[3]) : undefined;
      if (m && v !== undefined && !['__proto__', 'constructor', 'prototype'].includes(m[2])) out[m[2]] = v;
    });
  } catch { return null; }
  return out;
}

function write(text) {
  const file = configFile();
  try { fs.copyFileSync(file, backupFile()); } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A temp file renamed over the original, so the CLI never reads a half-written one; the
  // original's permissions are kept, and a symlinked config.toml is written through.
  let target = file, mode = 0o600;
  try { target = fs.realpathSync(file); mode = fs.statSync(target).mode & 0o777; } catch {}
  const tmp = `${target}.prompter-${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, text, { mode }); fs.renameSync(tmp, target); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  return text;
}

/** Saves the whole file as the user wrote it, after checking that its lines have TOML's shape. */
function saveText(text) {
  if (typeof text !== 'string' || text.length > 2e6) throw new Error('the settings text is too long');
  try { walk(text); } catch (e) { throw new Error('Not valid TOML: ' + e.message); }
  return write(text.endsWith('\n') || !text ? text : text + '\n');
}

/**
 * Sets top-level keys ({ model: 'gpt-5.5', web_search: null }): null or '' removes the key.
 * Only a key that is one scalar line (or absent) is edited; anything else is left to the editor.
 */
function setKeys(set) {
  const text = readText(), eol = /\r\n/.test(text) ? '\r\n' : '\n';
  let lines;
  try { lines = walk(text); } catch (e) { throw new Error('config.toml is not valid TOML (' + e.message + '); fix it in the editor first'); }
  for (const [key, value] of Object.entries(set && typeof set === 'object' ? set : {})) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(key)) throw new Error('bad key ' + key);
    if (value != null && !['string', 'boolean', 'number'].includes(typeof value)) throw new Error('bad value for ' + key);
    if (typeof value === 'string' && /[\r\n\0]/.test(value)) throw new Error('bad value for ' + key);
    let at = -1, firstHeader = lines.length, complex = false;
    walk(lines.join('\n'), (line, n, st) => {
      if (st.header && firstHeader === lines.length) firstHeader = n;
      if (!st.top || !st.start || st.header) return;
      if (new RegExp(`^\\s*(?:${key}|"${key}"|'${key}')\\s*(=|\\.)`).test(line)) { const m = SCALAR.exec(line); if (m && m[2] === key) at = n; else complex = true; }
    });
    if (complex) throw new Error(`${key} is not a simple value in config.toml; change it in the editor below`);
    const remove = value == null || value === '';
    if (at >= 0) {
      if (remove) lines.splice(at, 1);
      else { const m = SCALAR.exec(lines[at]); lines[at] = m[1] + tomlValue(value) + m[4]; }
    } else if (!remove) {
      // After the last top-level line, before the first table.
      let i = firstHeader;
      while (i > 0 && !lines[i - 1].trim()) i--;
      lines.splice(i, 0, `${key} = ${tomlValue(value)}`, ...(i === firstHeader && firstHeader < lines.length ? [''] : []));
    }
  }
  const next = lines.join(eol);
  return write(next.endsWith(eol) || !next ? next : next + eol);
}

function read() { const text = readText(); return { path: configFile(), text, json: topLevel(text) }; }

module.exports = { read, saveText, setKeys, topLevel, walk, backupFile };
