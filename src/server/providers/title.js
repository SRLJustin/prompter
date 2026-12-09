'use strict';
// Generated session names: the request the built-in agent sends and the clean-up every
// provider's answer goes through before it is shown in the sidebar.

// The sidebar shows about 25 characters of a name at its default width, so names are asked for
// short: the subject in a few words, without the project's name (its group already shows that).
const TITLE_PROMPT = 'Name this conversation in 2 to 4 words and under 28 characters, in the language of the first message. Name the subject only, like a short label: no project or app name, no filler words ("the", "for", "issue", "help with"). Keep code identifiers and product names as written. Answer with the name only: no quotes, no punctuation at the end, no explanation.';
// The same limits for a provider that writes names with its own prompt (Claude Code's title
// request): added after the text it is asked to name.
const TITLE_HINT = '\n\n[Title rules: 2 to 4 words, under 28 characters, no project or app name, no filler words.]';
const MAX = 40;
// Built from code points: the source stays plain ASCII (the commit hooks refuse anything else).
const cp = String.fromCodePoint, range = (a, b) => `${cp(a)}-${cp(b)}`;
// Control characters, zero-width characters and text-direction controls.
const INVISIBLE = new RegExp(`[${range(0x00, 0x1f)}${cp(0x7f)}${range(0x200b, 0x200f)}${range(0x202a, 0x202e)}${range(0x2066, 0x2069)}]`, 'g');
// Quotes (straight and curly), Markdown marks and spaces around a name; a full stop after it.
const WRAPPERS = new RegExp(`^[\\s"'\`*_${cp(0x201c)}${cp(0x2018)}]+|[\\s"'\`*_${cp(0x201d)}${cp(0x2019)}.]+$`, 'g');

/** One short line from a model's answer, or null when there is nothing usable. */
function cleanTitle(raw) {
  if (typeof raw !== 'string') return null;
  const line = raw.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').split('\n').map(l => l.trim()).find(Boolean);
  if (!line) return null;
  let t = line.replace(INVISIBLE, ' ');
  // Wrappers nest ('**Title: "..."**'), so peel until nothing changes.
  for (let prev = null; prev !== t;) {
    prev = t;
    t = t.replace(/^#+\s*/, '').replace(/^(title|name)\s*:\s*/i, '').replace(WRAPPERS, '');
  }
  t = t.replace(/\s+/g, ' ').trim();
  if (t.length > MAX) t = t.slice(0, MAX).replace(/\s+\S*$/, '').trim();
  return t || null;
}

// What Prompter tells the agent about syncing the chat's repositories before a message
// (routes.js syncNote) is not part of what the user wrote: it never names a session.
const SYNC_NOTE = /^\s*<prompter-sync>[\s\S]*?<\/prompter-sync>\s*/;
/** A user message without the <prompter-sync> block ahead of it. */
function stripSync(text) { return typeof text === 'string' ? text.replace(SYNC_NOTE, '') : text; }

module.exports = { cleanTitle, stripSync, TITLE_PROMPT, TITLE_HINT };
