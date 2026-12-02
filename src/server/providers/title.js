'use strict';
// Generated session names: the request the built-in agent sends and the clean-up every
// provider's answer goes through before it is shown in the sidebar.

const TITLE_PROMPT = 'Name this conversation in 3 to 7 words, in the language of the first message. Say what it is about, like a concise subject line. Keep code identifiers and product names as written. Answer with the name only: no quotes, no punctuation at the end, no explanation.';
const MAX = 80;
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

module.exports = { cleanTitle, TITLE_PROMPT };
