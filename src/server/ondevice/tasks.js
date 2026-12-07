'use strict';
// The small jobs the on-device model does, as requests to its server and the checks on what
// comes back. A model of half a billion parameters follows examples far better than rules, so
// each job is a few solved examples followed by the case at hand, and anything that does not
// look like an answer (too long, a reply to the message instead of a label for it) is dropped:
// the caller then goes without, or asks the provider's own model.

const { cleanTitle } = require('../providers/title');

const flat = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const shots = (list, wrap) => list.flatMap(([u, a]) => [{ role: 'user', content: wrap(u) }, { role: 'assistant', content: a }]);

// ---- session names
const TITLE_SYSTEM = 'You label messages. Reply with a title of 2 to 4 words that names the topic of the message. Never answer the message.';
const TITLE_SHOTS = [
  ['the export to csv button does nothing when i click it in the reports page, can you fix that', 'CSV export button'],
  ['hello', 'Greeting'],
  ['how do i set up a cron job that backs up my postgres database every night', 'Nightly Postgres backup'],
  ['refactor parseConfig in utils/config.ts so it stops throwing on empty files', 'parseConfig empty files'],
  ['wieso startet der docker container nicht mehr nach dem update', 'Docker-Start nach Update'],
  ['our app is really slow when loading the dashboard for big accounts, figure out why and make it faster please', 'Slow dashboard loading'],
];
const titleWrap = q => `Message: ${flat(q).slice(0, 500)}\nTitle:`;
function titleRequest(prompt) {
  return { messages: [{ role: 'system', content: TITLE_SYSTEM }, ...shots(TITLE_SHOTS, titleWrap), { role: 'user', content: titleWrap(prompt) }], max_tokens: 12, temperature: 0, stop: ['\n'] };
}
/** A usable name from the model's answer, or null. */
function titleFrom(text) {
  const t = cleanTitle(text);
  if (!t || /[?!]$/.test(t)) return null;               // it answered the message
  const words = t.split(' ');
  if (words.length > 6) return null;
  return words.length > 5 ? words.slice(0, 5).join(' ') : t;
}

// ---- the next message the user is likely to send
const SUGGEST_SYSTEM = 'Write the short next message the user sends.';
const SUGGEST_SHOTS = [
  ['USER: rename the helper to formatDate\nASSISTANT: Renamed formatDate in 4 files. The tests still pass. Nothing is committed yet.', 'commit this'],
  ['USER: add retry to the upload function\nASSISTANT: I added three retries with backoff to upload(). I did not run the tests.', 'run the tests'],
  ['USER: can we cache the api responses\nASSISTANT: Yes. I can use an in-memory map or Redis. Redis survives restarts but needs a server. Which one do you want?', 'use the in-memory map'],
  ['USER: the login page is broken on mobile\nASSISTANT: The form overflowed because of a fixed width. I changed it to max-width and checked it at 375px. It is committed but not pushed.', 'push it'],
];
// The end of a reply says what is open (a question, an offer, what was not done), so that is kept.
const tail = (s, n) => { const t = flat(s); return t.length > n ? '...' + t.slice(-n) : t; };
function suggestRequest({ user, assistant }) {
  const conv = `USER: ${flat(user).slice(0, 300)}\nASSISTANT: ${tail(assistant, 700)}`;
  return { messages: [{ role: 'system', content: SUGGEST_SYSTEM }, ...shots(SUGGEST_SHOTS, x => x), { role: 'user', content: conv }], max_tokens: 16, temperature: 0, stop: ['\n'] };
}
/** A usable suggestion, or null: one short line in the user's voice, not a statement of the agent's. */
function suggestionFrom(text) {
  const raw = flat(String(text == null ? '' : text).split('\n')[0]).replace(/^(user|next message)\s*:\s*/i, '').replace(/^["'`]+|["'`]+$/g, '');
  const t = raw.replace(/\.$/, ''), words = t.split(' ').length;
  if (!t || t.length > 80 || words > 10) return null;
  if (/\.$/.test(raw) && words > 4) return null; // a sentence: the model went on with the reply
  if (/^(assistant\s*:|i (have|did|can|could|will|added|fixed|changed|am)\b|i'(ve|ll|m)\b|sure\b|done\b|here\b)/i.test(t)) return null; // the agent's voice
  return t;
}

// ---- code between a prefix and a suffix (Code view)
// Sized for the 2048-token context: about 1100 tokens before the caret and 300 after.
const PREFIX_MAX = 4000, SUFFIX_MAX = 1000;
function infillRequest({ prefix, suffix }) {
  const p = String(prefix || ''), s = String(suffix || '');
  return { input_prefix: p.slice(-PREFIX_MAX), input_suffix: s.slice(0, SUFFIX_MAX), n_predict: 48, temperature: 0.1, t_max_predict_ms: 1500, cache_prompt: true };
}
/** The text to offer at the caret, or null. */
function completionFrom(text, { suffix } = {}) {
  let t = String(text == null ? '' : text).replace(/\r/g, '');
  const fence = t.indexOf('```'); if (fence >= 0) t = t.slice(0, fence); // an instruct model closes a code block it never opened
  // One statement or block at a time: stop at the first blank line.
  const gap = t.search(/\n[ \t]*\n/); if (gap >= 0) t = t.slice(0, gap);
  t = t.replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
  // Not what already follows the caret.
  const next = String(suffix || '').replace(/\r/g, '');
  if (t && next.trimStart().startsWith(t.trim())) return null;
  // Drop closing lines the suffix already has ("}" then "}" again).
  const lines = t.split('\n');
  const firstRaw = next.split('\n').find(l => l.trim());
  if (lines.length > 1 && firstRaw && lines[lines.length - 1].trimEnd() === firstRaw.trimEnd()) lines.pop();
  t = lines.join('\n');
  return t.trim() ? t : null;
}

module.exports = { titleRequest, titleFrom, suggestRequest, suggestionFrom, infillRequest, completionFrom };
