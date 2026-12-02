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

module.exports = { tomlValue, tomlString, tomlKey, override };
