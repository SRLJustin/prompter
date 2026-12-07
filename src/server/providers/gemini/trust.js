'use strict';
// Folder trust of the Gemini CLI. An untrusted folder keeps the CLI in its default approval mode and
// stops stdio MCP servers (Prompter's own among them), so a folder the user works in from Prompter
// is worth trusting before the CLI opens there, when the user turned auto-trust on.
//
// Read in the CLI's source (packages/core/src/utils/trust.ts, config/storage.ts, utils/paths.ts):
//  - the file is GEMINI_CLI_TRUSTED_FOLDERS_PATH, else <config>/trustedFolders.json (~/.cache/.gemini
//    under SANDBOX=sandbox-exec, which Prompter never sets);
//  - its content is one JSON object, { "<folder>": "TRUST_FOLDER" | "TRUST_PARENT" | "DO_NOT_TRUST" },
//    comments allowed; any other value makes the CLI refuse to start until the file is fixed;
//  - a folder is trusted when the longest rule that contains it says so (TRUST_PARENT counts for
//    the rule's parent folder), compared by real path, lower-cased on macOS and Windows;
//  - the CLI writes a rule under normalizePath(folder): absolute, forward slashes, lower-cased on
//    macOS and Windows; it writes the file whole (0600, temp file + rename), under a lock
//    (proper-lockfile: a "<file>.lock" folder), and drops comments when it does.
// So does this: the user's rules are kept as they are and one is added. A file that is not what
// the CLI expects, or that the CLI is writing right now, is left alone.

const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const LEVELS = new Set(['TRUST_FOLDER', 'TRUST_PARENT', 'DO_NOT_TRUST']);
const INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

const trustedFoldersFile = () => process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH || path.join(paths.configDir(), 'trustedFolders.json');
const real = p => { try { return fs.realpathSync(p); } catch { return p; } };
const normalize = p => { const a = path.resolve(p).replace(/\\/g, '/'); return INSENSITIVE ? a.toLowerCase() : a; };
const contains = (parent, child) => { const r = path.posix.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.posix.isAbsolute(r)); };

/** JSON with // and block comments removed (outside strings), as strip-json-comments does. */
function stripComments(text) {
  let out = '', inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], d = text[i + 1];
    if (inStr) { out += c; if (c === '\\') { out += d ?? ''; i++; } else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && d === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && d === '*') { const e = text.indexOf('*/', i + 2); i = e < 0 ? text.length : e + 1; continue; }
    out += c;
  }
  return out;
}

/** The rules of a trusted-folders file's text, or null when it is not what the CLI accepts. */
function parseRules(text) {
  let j; try { j = JSON.parse(stripComments(text)); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  for (const v of Object.values(j)) if (!LEVELS.has(v)) return null;
  return j;
}

/** The CLI's own decision for `dir`: true, false, or undefined when no rule covers it. */
function isTrusted(rules, dir) {
  const loc = normalize(real(dir));
  let len = -1, level;
  for (const [rule, lv] of Object.entries(rules)) {
    const eff = normalize(real(lv === 'TRUST_PARENT' ? path.dirname(rule) : rule));
    if (contains(eff, loc) && rule.length > len) { len = rule.length; level = lv; }
  }
  return level === undefined ? undefined : level !== 'DO_NOT_TRUST';
}

/**
 * Trusts `dir` (TRUST_FOLDER) unless a rule already decides it: a folder the user marked as not
 * trusted stays so. @returns {boolean} Whether a rule was added.
 */
function trustFolder(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return false;
  const file = trustedFoldersFile();
  if (fs.existsSync(file + '.lock')) return false; // the CLI is writing it
  let text = null, rules = {};
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return false; }
  if (text != null) { rules = parseRules(text); if (!rules) return false; }
  if (isTrusted(rules, dir) !== undefined) return false;
  const next = { ...rules, [normalize(dir)]: 'TRUST_FOLDER' };
  // Atomic swap, as the CLI does; a symlinked file is written through and keeps its mode.
  let target = file, mode = 0o600;
  try { target = fs.realpathSync(file); mode = fs.statSync(target).mode & 0o777; } catch {}
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.prompter-${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode }); fs.renameSync(tmp, target); }
  catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  return true;
}

module.exports = { trustFolder, isTrusted, parseRules, trustedFoldersFile };
