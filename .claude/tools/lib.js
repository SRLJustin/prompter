'use strict';
// Shared by the hooks (.claude/hooks/) and the lookup tool (.claude/tools/atlas.js): the skills and
// the paths each one names, per-session state, the owner's typed prompts, small logs.

const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const SKILLS = path.join(REPO, '.claude', 'skills');
const STATE = path.join(os.tmpdir(), 'prompter-skills');
// Top-level folders a backticked path in a skill may start with.
const TOP = ['src', 'electron', 'scripts', 'test', 'docs', 'build', 'bin', '.github', '.githooks', '.claude'];
const PATH_RE = new RegExp('^(?:' + TOP.map(t => t.replace('.', '\\.')).join('|') + ')(?:/[\\w.@-]+)*/?$');
const ROOT_FILE_RE = /^[\w.-]+\.(?:json|md|js|yml)$/;

const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const exists = rel => fs.existsSync(path.join(REPO, rel));

/** name, description, disabled from a SKILL.md's front matter. */
function frontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  const head = m ? m[1] : '';
  const get = k => { const r = head.match(new RegExp('^' + k + ':[ \\t]*(.*)$', 'm')); return r ? r[1].trim() : ''; };
  return { name: get('name'), description: get('description'), disabled: /^disable-model-invocation:\s*true/m.test(head) };
}
/** Every skill: { name (its folder), file, text, head, lines, mtime }. */
function skills() {
  let names = [];
  try { names = fs.readdirSync(SKILLS).filter(n => !n.startsWith('.')); } catch {}
  const out = [];
  for (const n of names.sort()) {
    const file = path.join(SKILLS, n, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const text = read(file);
    out.push({ name: n, file, text, head: frontmatter(text), lines: text.split('\n').length, mtime: fs.statSync(file).mtimeMs });
  }
  return out;
}
/** The quoted phrases (2+ words) of a description: what the owner types for this skill. */
const phrases = desc => [...String(desc).matchAll(/"([^"<>]{4,60})"/g)].map(m => m[1].toLowerCase()).filter(p => p.split(/\s+/).length >= 2);
/** Backticked tokens of a skill's text that look like repo paths: [{ token, rel, ok }]. */
function pathTokens(text) {
  const out = [], seen = new Set();
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const token = m[1].trim().replace(/:\d+$/, '');
    if (seen.has(token) || /[*<>{} $]/.test(token)) continue;
    if (!PATH_RE.test(token) && !(ROOT_FILE_RE.test(token) && exists(token))) continue;
    seen.add(token);
    out.push({ token, rel: token.replace(/\/$/, ''), ok: exists(token) });
  }
  return out;
}
/** skill name -> the existing repo paths its SKILL.md names (its own folder left out). */
function skillPaths() {
  const map = new Map();
  for (const s of skills()) map.set(s.name, pathTokens(s.text).filter(t => t.ok && !t.rel.startsWith('.claude')).map(t => t.rel));
  return map;
}
/** The skills that name a file or one of its folders, the most specific first: [{ name, depth }]. */
function skillsFor(rel, map = skillPaths()) {
  rel = String(rel).replace(/\\/g, '/').replace(/^\.\//, '');
  const hits = [];
  for (const [name, paths] of map) {
    let best = 0;
    for (const p of paths) if (rel === p || rel.startsWith(p + '/')) best = Math.max(best, p.split('/').length);
    if (best) hits.push({ name, depth: best });
  }
  return hits.sort((a, b) => b.depth - a.depth || a.name.localeCompare(b.name));
}

// ---- per-session state (which skills were named already, which commits were looked at)
const stateFile = (kind, sid) => path.join(STATE, kind + '-' + String(sid || 'none').replace(/\W/g, '_') + '.json');
function loadState(kind, sid, fallback) { try { return JSON.parse(fs.readFileSync(stateFile(kind, sid), 'utf8')); } catch { return fallback; } }
function saveState(kind, sid, value) { try { fs.mkdirSync(STATE, { recursive: true }); fs.writeFileSync(stateFile(kind, sid), JSON.stringify(value)); } catch {} }

// ---- this computer's Claude Code data for the repo: transcripts, and the logs kept next to them
const projectDir = () => path.join(os.homedir(), '.claude', 'projects', REPO.replace(/[^a-zA-Z0-9]/g, '-'));
const logFile = name => path.join(projectDir(), 'prompter-' + name + '.jsonl');
function appendLog(name, row) { try { fs.mkdirSync(projectDir(), { recursive: true }); fs.appendFileSync(logFile(name), JSON.stringify(row) + '\n'); } catch {} }
function readLog(name, last = 2000) {
  return read(logFile(name)).split('\n').filter(Boolean).slice(-last).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
const today = () => new Date().toISOString().slice(0, 10);

/** What the owner typed, without pasted material and notes the harness added. */
function ownWords(prompt) {
  return String(prompt).replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content[^>]*>/g, ' ').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ');
}
/** Not a request of the owner's: a notice, a continuation summary, a slash command's expansion. */
const notTyped = t => /^\s*(\[Prompter wake-up\]|<task-notification>|<command-|<local-command|\[Request interrupted|This session is being continued|Caveat:)/.test(t) || !t.trim();
/** The typed prompts of this computer's transcripts, oldest first: [{ ts, session, text }]. */
function prompts({ since = '', grep = '' } = {}) {
  const dir = projectDir(), rows = [], seen = new Set();
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^[0-9a-f-]{36}\.jsonl$/.test(f)); } catch {}
  for (const f of files) {
    for (const line of read(path.join(dir, f)).split('\n')) {
      if (!line.includes('"type":"user"')) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type !== 'user' || e.isSidechain || e.isMeta || !e.message) continue;
      const c = e.message.content;
      if (Array.isArray(c) && c.some(b => b && b.type === 'tool_result')) continue;
      const text = ownWords(typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (b && b.type === 'text' ? b.text : '')).join('\n') : '').trim();
      if (notTyped(text)) continue;
      const ts = String(e.timestamp || '');
      if ((since && ts.slice(0, 10) < since) || (grep && !text.toLowerCase().includes(grep.toLowerCase()))) continue;
      const key = text.slice(0, 200);          // the same prompt sent to two chats counts once
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ ts, session: f.slice(0, 8), text });
    }
  }
  return rows.sort((a, b) => a.ts.localeCompare(b.ts));
}

/** Print a hook's note for the model. */
function hookNote(event, text) { if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })); }
function stdinJson() { try { return JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return {}; } }

module.exports = { REPO, SKILLS, TOP, read, exists, frontmatter, skills, phrases, pathTokens, skillPaths, skillsFor, loadState, saveState, projectDir, appendLog, readLog, today, ownWords, notTyped, prompts, hookNote, stdinJson };
