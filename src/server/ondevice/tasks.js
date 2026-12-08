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
// The examples are the kind of message a coding agent gets: a bug report with a path in it, a
// request passed on from users, a change to make. They show what a good name keeps (the thing's
// own name, as the message spells it, and what is wrong or wanted) and what it leaves out
// ("issue", "users report", the path).
const TITLE_SYSTEM = 'You label messages. Reply with a title of 2 to 4 words that names the specific thing the message is about, using the message\'s own words and names. Never answer the message. Never use vague words like "issue" or "problem".';
const TITLE_SHOTS = [
  ['the export to csv button does nothing when i click it in the reports page, can you fix that', 'CSV export button'],
  ['users report that @plugins/billing/stripe/ is charging people twice when they retry a failed payment, look into it and fix', 'Stripe double charge'],
  ['how do i set up a cron job that backs up my postgres database every night', 'Nightly Postgres backup'],
  ['refactor parseConfig in utils/config.ts so it stops throwing on empty files', 'parseConfig empty files'],
  ['wieso startet der docker container nicht mehr nach dem update', 'Docker-Start nach Update'],
  ['when i resize the window in notepadx the toolbar icons overlap and the save button disappears - fix this', 'NotepadX toolbar overlap'],
  ['user asks for the weekly email digest to be split into one for comments and one for mentions', 'Email digest split'],
  ['write a limerick about my dog chasing the postman', 'Dog limerick'],
  ['remove the old jenkins files from this repo', 'Remove Jenkins files'],
  ['Answer with only yes or no: is 17 a prime number?', 'Prime number check'],
  ['our app is really slow when loading the dashboard for big accounts, figure out why and make it faster please', 'Slow dashboard loading'],
  ['give me five ideas for a birthday present for my dad, he likes fishing', 'Birthday present ideas'],
];
// What the model is shown of a message: its own words. Pasted blocks and attachments go, an
// "@some/long/path/Thing.java" mention becomes "Thing", a web address its host.
function titleInput(prompt) {
  let t = String(prompt == null ? '' : prompt)
    .replace(/<(pasted_content|attachments|system-reminder)\b[^>]*>[\s\S]*?(<\/\1>|$)/gi, ' ')
    .replace(/https?:\/\/([^\s/]+)\S*/gi, '$1')
    .replace(/@?((?:[\w.~-]+[\\/])+)([\w.-]*)/g, (m, dirs, last) => { const parts = dirs.split(/[\\/]/).filter(Boolean); return (last || parts[parts.length - 1] || '').replace(/\.\w{1,5}$/, ''); })
    .replace(/:[a-z_]+:/g, ' ');
  return flat(t).slice(0, 400);
}
// Two ways of putting the message to the model. A model this small sometimes answers a message
// instead of naming it ("... tell me if it is a false positive" -> "Yes"), and which wording
// keeps it from that differs from message to message: when the first gives nothing usable, the
// other is tried.
const TITLE_WRAPS = [q => `Message: """${q}"""\nTitle of the message:`, q => `Message: ${q}\nTitle:`];
// `attempt`: 0 is the model's first choice; then another pick; then the other wording, shown
// only how the message begins (what it is about comes first, the question it ends on is what
// the model answers).
const TITLE_TRIES = [[0, 0, 0], [0, 0.5, 0], [1, 0, 12], [1, 0.5, 12]];
function titleRequest(prompt, attempt = 0) {
  const [w, temperature, head] = TITLE_TRIES[attempt] || TITLE_TRIES[0], wrap = TITLE_WRAPS[w];
  const input = titleInput(prompt), shown = head ? input.split(' ').slice(0, head).join(' ') : input;
  return { messages: [{ role: 'system', content: TITLE_SYSTEM }, ...shots(TITLE_SHOTS, wrap), { role: 'user', content: wrap(shown) }], max_tokens: 12, temperature, seed: attempt, stop: ['\n'] };
}
// A message too short to have a topic ("fix it", "continue") is not named from itself: the model
// would make one up from its examples.
const nameable = prompt => titleInput(prompt).split(' ').filter(w => /[\p{L}\p{N}]{2}/u.test(w)).length >= 3;
const DANGLING = /^(a|an|the|and|or|of|on|in|at|to|for|with|by|from|is|are|my|your|this|that|over|under|after|before|when|not|into|still|just|also|while|but|so)$/i;
// Words that say nothing about the subject.
const VAGUE = /^(issues?|problems?|things?|stuff|help|question|request|task|title|users?|reports?|various|general|some)$/i;
const wordsOf = s => flat(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 2);
const TITLE_MAX = 28; // what the sidebar shows of a name at its default width, about
/** A usable name from the model's answer, or null. `prompt`: the message it names, when known. */
function titleFrom(text, prompt) {
  // "Grey cat names: Purr, Whiskers": the label is what stands before the colon.
  const c = cleanTitle(text), t = c ? c.replace(/:\s.*$/, '').replace(/[\s,;:-]+$/, '') : c;
  if (!t || /[?!]$/.test(t)) return null;               // it answered the message
  // A list, or a word said twice: the model lost the thread ("Grey Cat, fluffy, fluffy").
  const tw = wordsOf(t);
  if (/[,;]/.test(t) || new Set(tw).size !== tw.length) return null;
  if (/^(yes|no|ok(ay)?|sure|done|thanks?)$/i.test(t)) return null;
  let words = t.split(' ');
  if (words.length > 7) return null;
  // Words that say nothing ("BoostPotion boost issue") are left out.
  const kept = words.filter(w => !VAGUE.test(w.replace(/[^\p{L}]/gu, '')));
  if (kept.length < 2 && words.length !== kept.length) return null;
  words = kept;
  // Cut to five words and to the sidebar's width, and not in the middle of a phrase ("... slow on").
  if (words.length > 5) words = words.slice(0, 5);
  while (words.length > 2 && words.join(' ').length > TITLE_MAX) words.pop();
  while (words.length > 2 && DANGLING.test(words[words.length - 1])) words.pop();
  const out = words.join(' ');
  if (prompt != null && titleScore(out, prompt) < 0) return null;
  return out;
}
/**
 * How well a name fits its message: below 0 it is not about the message (an answer to it, or
 * made up from the examples), and the higher the more of the message's own words it carries.
 * A word counts as the message's when they start alike ("reinstalling" for "reinstall", "editing" for "edit").
 */
function titleScore(title, prompt) {
  const pw = wordsOf(titleInput(prompt)), tw = wordsOf(title);
  if (!tw.length) return -1;
  const has = w => pw.some(p => p === w || (w.length >= 4 && p.length >= 4 && p.slice(0, 4) === w.slice(0, 4)) || (w.length >= 6 && p.includes(w)) || (p.length >= 6 && w.includes(p)));
  const own = tw.filter(has), other = tw.length - own.length;
  // More made-up words than words of the message, or two of them: not its name.
  if (!own.length || other >= 2 || other >= own.length) return -1;
  let score = own.length * 2 - other;
  score -= tw.filter(w => VAGUE.test(w)).length * 3;
  // The message's distinctive words (a name, an identifier: long or with a digit) are worth keeping.
  score += own.filter(w => w.length >= 8 || /\d/.test(w)).length;
  if (title.length > TITLE_MAX) score -= 1;
  if (tw.length < 2) score -= 1;
  return score;
}
/** The first of the model's answers that is a usable name for the message, or null. */
function bestTitle(names, prompt) {
  for (const n of names) if (n && titleScore(n, prompt) >= 0) return n;
  return null;
}

// ---- the next message the user is likely to send
const SUGGEST_SYSTEM = 'Write the short next message the user sends.';
const SUGGEST_SHOTS = [
  ['USER: rename the helper to formatDate\nASSISTANT: Renamed formatDate in 4 files. The tests still pass. Nothing is committed yet.', 'commit this'],
  ['USER: add retry to the upload function\nASSISTANT: I added three retries with backoff to upload(). I did not run the tests.', 'run the tests'],
  ['USER: can we cache the api responses\nASSISTANT: Yes. I can use an in-memory map or Redis. Redis survives restarts but needs a server. Which one do you want?', 'use the in-memory map'],
  ['USER: the login page is broken on mobile\nASSISTANT: The form overflowed because of a fixed width. I changed it to max-width and checked it at 375px. It is committed but not pushed.', 'push it'],
  ['USER: look into the crash on startup\nASSISTANT: It was a null check missing in loadState. I fixed it, added a test, committed it and pushed it to main. Everything passes.', 'what else is left to do'],
  ['USER: release 2.4\nASSISTANT: 2.4 is tagged and published, and the build passed on every platform. Your app is updated and running it.', 'what should we work on next'],
];
// The end of a reply says what is open (a question, an offer, what was not done), so that is kept.
const tail = (s, n) => { const t = flat(s); return t.length > n ? '...' + t.slice(-n) : t; };
function suggestRequest({ user, assistant }, attempt = 0) {
  const conv = `USER: ${flat(user).slice(0, 300)}\nASSISTANT: ${tail(assistant, 700)}`;
  return { messages: [{ role: 'system', content: SUGGEST_SYSTEM }, ...shots(SUGGEST_SHOTS, x => x), { role: 'user', content: conv }], max_tokens: 16, temperature: [0, 0.5, 0.9][attempt] || 0, seed: attempt, stop: ['\n'] };
}
/** A usable suggestion, or null: one short line in the user's voice, not a statement of the agent's. */
function suggestionFrom(text, last) {
  const raw = flat(String(text == null ? '' : text).split('\n')[0]).replace(/^(user|next message)\s*:\s*/i, '').replace(/^["'`*_]+|["'`*_]+$/g, '');
  const t = raw.replace(/\.$/, ''), words = t.split(' ').length;
  if (!t || t.length > 80 || words > 10) return null;
  if (/\.$/.test(raw) && words > 5) return null; // a long sentence: the model went on with the reply
  if (/^(assistant\s*:|i (have|did|can|could|will|added|fixed|changed|am)\b|i'(ve|ll|m)\b|sure\b|done\b|here\b)/i.test(t)) return null; // the agent's voice
  if (/^\w+ing\b/i.test(t)) return null; // a description ("implementing a mutex"), not something to send
  // Words lifted from the reply are not a message of the user's; nor is asking again for what was just done.
  const said = last ? flat(last.assistant).toLowerCase() : '';
  if (said && words > 3 && said.includes(t.toLowerCase())) return null;
  if (said && /^push( it| this| that)?$/i.test(t) && /\bpushed\b/.test(said) && !/\bnot (yet )?(been )?pushed\b|\bnot pushed\b|n't (yet )?pushed\b/.test(said)) return null;
  if (said && /^commit( it| this| that)?$/i.test(t) && /\bcommitted\b/.test(said) && !/\bnot (yet )?(been )?committed\b|n't (yet )?committed\b|nothing is committed\b/.test(said)) return null;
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

module.exports = { ATTEMPTS: 3, TITLE_ATTEMPTS: TITLE_TRIES.length, titleRequest, titleFrom, titleScore, bestTitle, titleInput, nameable, suggestRequest, suggestionFrom, infillRequest, completionFrom };
