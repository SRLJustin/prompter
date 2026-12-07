'use strict';
// A tiny TOML *value* encoder for `codex -c key=value` overrides (the CLI parses the value as
// TOML). Covers what the provider needs: strings, numbers, booleans, arrays and inline tables.
// Everything is written on one line, so the result is safe as a single argv entry.

const BARE_KEY = /^[A-Za-z0-9_-]+$/;
const ESC = { '\b': '\\b', '\t': '\\t', '\n': '\\n', '\f': '\\f', '\r': '\\r', '"': '\\"', '\\': '\\\\' };

/** TOML basic string: control characters, quotes and backslashes escaped. */
function tomlString(s) {
  return '"' + String(s).replace(/[\u0000-\u001f\u007f"\\]/g, c => ESC[c] || '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '"';
}
const tomlKey = k => (BARE_KEY.test(k) ? k : tomlString(k));

function tomlValue(v) {
  if (typeof v === 'string') return tomlString(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new TypeError('TOML: number must be finite'); return String(v); }
  if (typeof v === 'bigint') return String(v);
  if (Array.isArray(v)) return '[' + v.map(tomlValue).join(', ') + ']';
  if (v && typeof v === 'object') {
    // Null/undefined members are left out: TOML has no null.
    const parts = Object.entries(v).filter(([, x]) => x !== null && x !== undefined).map(([k, x]) => `${tomlKey(k)} = ${tomlValue(x)}`);
    return parts.length ? '{ ' + parts.join(', ') + ' }' : '{}';
  }
  throw new TypeError('TOML: cannot encode ' + (v === null ? 'null' : typeof v));
}

/** One `-c` argument value: `dotted.key=<toml>`. */
const override = (key, value) => `${key}=${tomlValue(value)}`;

// ---- config.toml: marking a project folder trusted
// The CLI keeps this as (codex-rs/core/src/config/mod.rs set_project_trust_level_inner):
//   [projects."/path/to/project"]
//   trust_level = "trusted"          (or "untrusted": protocol/src/config_types.rs TrustLevel)
// keyed by the folder's canonical path (config/src/loader project_trust_key). The file is the
// user's: it is edited as text, a line at a time, so comments, order and every other key stay as
// they are. Forms this can't edit safely (an inline `projects = { ... }`, a dotted key) are left alone.

/** A table header's quoted key ("basic" or 'literal') as the string it stands for, or null. */
function unquoteKey(q) {
  if (q.startsWith("'")) return q.slice(1, -1);
  try { return JSON.parse(q.replace(/\\U([0-9a-fA-F]{8})/g, (m, h) => String.fromCodePoint(parseInt(h, 16)))); } catch { return null; }
}
const PROJECT_HEADER = /^\s*\[\s*projects\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/;

/**
 * config.toml text with `dir` marked trusted, or null when nothing is to be changed: it has a
 * trust level already (a folder the user marked untrusted stays so), or the file keeps its
 * projects in a form this does not edit.
 */
function trustProject(text, dir) {
  const src = typeof text === 'string' ? text : '';
  const eol = /\r\n/.test(src) ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  if (lines.some(l => /^\s*projects\s*=/.test(l) || /^\s*projects\s*\.\s*["']/.test(l))) return null; // inline table or dotted keys
  // [projects] with "path" = { ... } entries under it: same.
  let inProjects = false;
  for (const l of lines) {
    if (/^\s*\[/.test(l)) { inProjects = /^\s*\[\s*projects\s*\]/.test(l); continue; }
    if (inProjects && /^\s*["']/.test(l)) return null;
  }
  const at = lines.findIndex(l => { const m = PROJECT_HEADER.exec(l); return !!m && unquoteKey(m[1]) === dir; });
  const line = 'trust_level = "trusted"';
  if (at >= 0) {
    let end = at + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end])) { if (/^\s*trust_level\s*=/.test(lines[end])) return null; end++; }
    lines.splice(at + 1, 0, line);
    return lines.join(eol);
  }
  const body = src.replace(/\s+$/, '');
  return (body ? body + eol + eol : '') + `[projects.${tomlString(dir)}]` + eol + line + eol;
}

module.exports = { tomlValue, tomlString, tomlKey, override, trustProject };
