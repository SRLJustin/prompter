// Prompter front end. Talks to the local Prompter server (src/server), which runs the user's
// own agent CLIs and API services. Everything shown for one provider and not another comes
// from its capabilities and the data it supplies in /api/app; this file never asks which provider it has.
'use strict';

// ============================================================ utils
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
// One-time migration of browser storage from the prototype's deck.* keys to prompter.*.
try {
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith('deck.')) continue;
    const nk = 'prompter.' + k.slice(5);
    if (localStorage.getItem(nk) === null) localStorage.setItem(nk, localStorage.getItem(k));
    localStorage.removeItem(k);
  }
} catch {}
// toast(text) or toast(text, { undo: async () => {...} }): reversible actions get an Undo button
// and stay up for 5s instead of 1.8s; o.ms sets another duration. o.act is an entry of the undo
// history (did): its button undoes that entry.
// Centred over the chat column (#main, both halves of a split), not the window: the browser pane
// is a native view that paints above the page, so a toast reaching into the right sidebar is hidden.
function placeToast(el) {
  const r = document.getElementById('main')?.getBoundingClientRect();
  const ok = r && r.width > 120;
  el.style.left = ok ? `${Math.round(r.left)}px` : '';
  el.style.right = ok ? `${Math.round(window.innerWidth - r.right)}px` : '';
  el.style.maxWidth = ok ? `${Math.round(Math.min(560, r.width - 32))}px` : '';
}
function toast(t, o = {}) {
  if (o.act) o = { ...o, undo: () => undoStep(false, o.act), quiet: true };
  const el = $('#toast');
  el.innerHTML = `<span>${esc(t)}</span>` + (o.undo ? '<button class="tundo" type="button">Undo</button>' : '');
  el.classList.toggle('hasundo', !!o.undo);
  placeToast(el);
  el.classList.add('on'); clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('on'), o.ms || (o.undo ? 5000 : 1800));
  if (o.undo) el.querySelector('.tundo').onclick = async () => {
    el.classList.remove('on');
    try { await o.undo(); if (!o.quiet) toast('Undone'); } catch (e) { toast(e.message || String(e)); }
  };
}
// ---------- undo and redo (Ctrl+Z; Ctrl+Y or Ctrl+Shift+Z) for what was just done in the sidebar ----------
// did(label, undo, redo) records a reversible action; undo and redo must not record again.
// A text field keeps its own Ctrl+Z, except right after such an action and until a key is typed
// (UNDO.typed): the focus is often still in the message box then.
const UNDO = { done: [], undone: [], typed: false, busy: false };
function did(label, undo, redo) {
  if (SPLIT) return parent.did(label, undo, redo); // one history, in the main window
  const a = { label, undo, redo };
  UNDO.done.push(a); if (UNDO.done.length > 50) UNDO.done.shift();
  UNDO.undone = []; UNDO.typed = false;
  return a;
}
// Undo the newest action (or `a`, from a toast's Undo button); with `redo`, redo the last undone one.
async function undoStep(redo, a) {
  if (SPLIT) return parent.undoStep(redo, a);
  const from = redo ? UNDO.undone : UNDO.done, to = redo ? UNDO.done : UNDO.undone;
  a = a || from[from.length - 1];
  if (!a || UNDO.busy || !from.includes(a)) return;
  UNDO.busy = true;
  from.splice(from.indexOf(a), 1);
  try { await (redo ? a.redo() : a.undo()); to.push(a); toast((redo ? 'Redone: ' : 'Undone: ') + a.label); } catch (e) { toast(e.message || String(e)); }
  UNDO.busy = false; UNDO.typed = false;
}
// The key was taken (true) or belongs to the field it was typed in. A split view's half asks the main window.
function undoKey(redo, target) {
  if (SPLIT) return parent.undoKey(redo, target);
  if (!(redo ? UNDO.undone : UNDO.done).length || $$('.modal.on').length) return false;
  if (UNDO.typed && target && target.closest && target.closest('input, textarea, [contenteditable], .monaco-editor, .cm-editor')) return false;
  undoStep(redo);
  return true;
}
function undoTyped() { if (SPLIT) parent.undoTyped(); else UNDO.typed = true; }
addEventListener('keydown', e => {
  const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (!mod && !e.altKey && (e.key.length === 1 || k === 'backspace' || k === 'delete' || k === 'enter')) return undoTyped();
  if (!mod || e.altKey || !(k === 'z' || (k === 'y' && !e.shiftKey))) return;
  if (e.target && e.target.closest && e.target.closest('.xterm')) return; // a terminal's keys are its program's
  if (undoKey(k === 'y' || e.shiftKey, e.target)) { e.preventDefault(); e.stopPropagation(); }
}, true);
for (const type of ['paste', 'cut', 'drop']) addEventListener(type, undoTyped, true);

// Desktop: the main process clipboard (works unfocused, no permission prompt). Web: the async API.
const BRIDGE = window.prompter || null;
async function writeClipboard(t) { if (BRIDGE?.clipboard) return BRIDGE.clipboard.writeText(t); return navigator.clipboard.writeText(t); }
async function copyText(t, what) { try { await writeClipboard(String(t ?? '')); toast(what ? `Copied ${what}` : 'Copied'); } catch { prompt('Copy:', t); } }
/** Plain text plus HTML (pastes formatted into rich editors, as Markdown into plain ones). */
async function copyRich({ text, html }, what) {
  try {
    if (BRIDGE?.clipboard) await BRIDGE.clipboard.write({ text, html });
    else await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })]);
    toast(what ? `Copied ${what}` : 'Copied');
  } catch { copyText(text, what); }
}
async function readClipboard() { if (BRIDGE?.clipboard) return BRIDGE.clipboard.readText(); return navigator.clipboard.readText(); }
/** Save text: desktop save dialog, web download. */
async function saveTextFile(name, content, mime = 'text/plain') {
  if (BRIDGE?.dialog) {
    const ext = (name.match(/\.([\w]+)$/) || [])[1];
    const p = await BRIDGE.dialog.saveText({ defaultPath: name, content, filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }, { name: 'All files', extensions: ['*'] }] : undefined });
    if (p) toast('Saved');
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: mime }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
// In-app confirmation (a .modal, so the browser pane's native view hides while it shows).
// c: { title, body, ok, danger, code, cancel } -> Promise<boolean>
function confirmDialog(c) {
  return new Promise(resolve => {
    const m = $('#confirmModal');
    $('#confirmTitle').textContent = c.title || 'Are you sure?';
    $('#confirmBody').innerHTML = (c.body ? `<p>${esc(c.body).replace(/\n/g, '<br>')}</p>` : '') + (c.code ? `<pre class="ccode">${esc(c.code)}</pre>` : '')
      + (c.link ? `<p><button type="button" class="clink" data-extlink="${esc(c.link.url)}" title="${esc(c.link.url)}">${esc(c.link.text || c.link.url)}</button></p>` : ''); // a page to read first: opens in the system browser
    const ok = $('#confirmOk'), cancel = $('#confirmCancel');
    ok.textContent = c.ok || 'OK'; cancel.textContent = c.cancel || 'Cancel';
    ok.classList.toggle('danger', !!c.danger);
    const prev = document.activeElement;
    const done = v => { m.classList.remove('on'); ok.onclick = cancel.onclick = m.onkeydown = m.onclick = null; if (prev && prev.focus) prev.focus({ preventScroll: true }); resolve(v); };
    ok.onclick = () => done(true); cancel.onclick = () => done(false);
    m.onclick = e => { if (e.target === m) done(false); };
    m.onkeydown = e => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
    m.classList.add('on');
    (c.danger ? cancel : ok).focus();
  });
}
const fmtK = n => n == null ? '?' : n >= 1e6 ? (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n);
const money = n => n == null ? '' : '$' + (n < 1 ? n.toFixed(3) : n.toFixed(2));
function ago(ms) { const s = (Date.now() - ms) / 1000; if (s < 60) return 'now'; if (s < 3600) return Math.floor(s / 60) + 'm'; if (s < 86400) return Math.floor(s / 3600) + 'h'; if (s < 604800) return Math.floor(s / 86400) + 'd'; return Math.floor(s / 604800) + 'w'; }
function dur(ms) { const m = Math.round(Math.abs(ms) / 60000); return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`; }
// Server-provided app info (/api/app): name, paths, provider capabilities.
let APP = null;
// The provider in use: the open session's own, else the one picked for the new session
// (CFG.provider), else the default. Providers are turned on in Settings > Providers.
function provId() {
  const list = (APP && APP.providers) || [];
  // For a session the list doesn't hold (yet), the provider its saved choices were made under.
  const sess = S.current ? ((S.meta && S.meta.id === S.current && S.meta.provider) || S.sessions.find(x => x.id === S.current)?.provider || S.pendingProv || CFG.runOpts?.[S.current]?.optsFor) : null;
  const want = sess || (S.current ? null : CFG.provider) || (APP && APP.defaultProvider);
  return list.some(p => p.id === want) ? want : ((APP && APP.defaultProvider) || (list[0] && list[0].id) || '');
}
// Before /api/app has answered there is no provider yet: a stand-in without a name or features.
const NO_PROVIDER = { id: '', displayName: 'Agent', assistantName: 'the agent', cliName: null, capabilities: {}, links: [], runOptions: [], missing: {} };
const PROV = () => (APP && APP.providers.find(p => p.id === provId())) || NO_PROVIDER;
// A provider-scoped API path, and the name of its cached copy in this window's storage.
const pq = path => path + (path.includes('?') ? '&' : '?') + 'provider=' + encodeURIComponent(provId());
const provCache = name => `prompter.${name}.${provId()}`;
const slashed = p => String(p || '').replace(/\\/g, '/');
const base = p => slashed(p).split('/').filter(Boolean).pop() || p;
const tilde = p => {
  const s = String(p || ''), h = APP && APP.paths.home;
  if (h && (s === h || s.startsWith(h + APP.paths.sep))) return '~' + s.slice(h.length);
  return s.replace(/^\/home\/[^/]+/, '~');
};
// Prompter's own "No folder" scratch dirs, and the desktop app's scratch workspaces.
const isOwnScratch = p => !!(APP && p && slashed(p).startsWith(slashed(APP.paths.scratchRoot) + '/'));
const isScratch = p => slashed(p).includes('/scratch-workspaces/') || isOwnScratch(p);
// A shell command that resumes a session in its folder. Windows gets PowerShell syntax (its default
// terminal shell; `;` and '' quoting), elsewhere POSIX single quotes so $ and ` stay literal.
function resumeCommand(cwd, id, providerId) {
  const tpl = ((providerId && APP?.providers.find(p => p.id === providerId)) || PROV()).resumeCommand, dir = cwd || '.';
  if (!tpl) return ''; // no CLI to resume in (an API provider), or its CLI has no such command
  const resume = tpl.replace('{id}', id);
  if (APP && APP.platform === 'win32') return `cd '${dir.replace(/'/g, "''")}'; ${resume}`;
  return `cd '${dir.replace(/'/g, "'\\''")}' && ${resume}`;
}
const NOFOLDER = '__nofolder';
// getJSON / postJSON / getText / openStream: transport.js (IPC to the main process).

const IC = {
  unpin: '<path d="M9 4h6l-1 5 3 3v2H7v-2l3-3z"/><path d="M12 14v6"/><path d="M4 4l16 16"/>', play: '<path d="M7 5l12 7-12 7z"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>', zoomin: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5M8 11h6M11 8v6"/>', zoomout: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5M8 11h6"/>',
  bolt: '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>', sleep: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.25 4.1 1 5.8L12 16.9l-5.25 2.7 1-5.8L3.5 9.7l5.9-.9z"/>',
  terminal: '<path d="M4 17l6-5-6-5M12 19h8"/>', shield: '<path d="M12 3l7 3v6c0 4.5-3 8-7 9-4-1-7-4.5-7-9V6z"/>', image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>',
  video: '<rect x="3" y="5" width="13" height="14" rx="2"/><path d="M16 10l5-3v10l-5-3"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>', file: '<path d="M14 3H6a2 2 0 00-2 2v14a2 2 0 002 2h12a2 2 0 002-2V9z"/><path d="M14 3v6h6"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>', search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 010 18M12 3a14 14 0 000 18"/>', list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',
  bot: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01"/>', spark: '<path d="M12 3l2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z"/>',
  plug: '<path d="M9 7V3M15 7V3M7 7h10v4a5 5 0 01-10 0zM12 16v5"/>', tool: '<path d="M14.7 6.3a4 4 0 00-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 005.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/>',
  chev: '<path d="M9 6l6 6-6 6"/>', copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 012-2h10"/>', check: '<path d="M5 12l5 5L20 7"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  pin: '<path d="M12 17v5M9 3h6l-1 6 4 4H6l4-4z"/>', archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 001 1h12a1 1 0 001-1V9M10 13h4"/>',
  rename: '<path d="M4 20h4L19 9l-4-4L4 16z"/>', dot: '<circle cx="12" cy="12" r="4"/>', trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
  more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>', open: '<path d="M14 4h6v6M20 4l-9 9M19 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V6a1 1 0 011-1h5"/>',
  id: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9h4M7 13h10"/>', plus: '<path d="M12 5v14M5 12h14"/>', login: '<path d="M15 3h4a2 2 0 012 2v14a2 2 0 01-2 2h-4M10 17l5-5-5-5M15 12H3"/>',
  logout: '<path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9"/>', sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  refresh: '<path d="M20 11a8 8 0 10-2.3 5.7M20 5v6h-6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  pause: '<path d="M9 6v12M15 6v12"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 114 2c-.8.6-1.5 1.2-1.5 2.2M12 17h.01"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 01-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 010-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 014 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 010 4h-.1a1.7 1.7 0 00-1.5 1z"/>',
};
// Spinners are re-created whenever their row re-renders (the sidebar refreshes often), which
// would restart the rotation and make it jump. A negative delay puts every new spinner at the
// phase of one shared clock, so a re-rendered spinner continues where the old one was.
// A chat at work has no spinner in its sidebar row: a light moves back and forth over its title
// (.item.busy .t), which leaves the row's width to the title. Same shared clock as the spinners.
const flashPhase = () => `animation-delay:-${Math.round((document.timeline?.currentTime ?? performance.now()) % 3600)}ms`;
const spinHtml = (extra = '') => `<span class="spin" style="animation-delay:-${Math.round((document.timeline?.currentTime ?? performance.now()) % 800)}ms"${extra}></span>`;
const icon = (n, cls = 'i') => `<svg class="${cls}" viewBox="0 0 24 24">${IC[n] || IC.tool}</svg>`;

// ============================================================ state
const DEFAULT_CFG = {
  provider: '', optsFor: '', model: '', sentModel: '', defaultModel: null, ctx1m: false, favModels: [], customModel: '', effort: '', fast: '', perm: '', outputStyle: '', agent: '', fallback: [], budget: '', env: '', flags: {},
  instrModel: {}, instrSets: 0, instrSess: {}, instrApplied: {}, customText: '', append: '',
  closedGroups: [], lastSeen: {}, unread: [], inactive: {}, activeOrder: [], newCwd: '', hiddenFolders: [], collapsed: false, lastSession: null,
};
const CFG = Object.assign(JSON.parse(JSON.stringify(DEFAULT_CFG)), store.get('prompter.v4', {}));
// Split view (split.js): the second chat is this same page in a frame (?split). Both pages keep
// their settings in the one 'prompter.v4' entry and take over each other's changes, except for
// what belongs to the chat a page shows (PANE_KEYS). Those are saved by the main page only: the
// frame leaves them in storage as they are, and gets its own from runOpts and split.js.
window.SPLIT = window.parent !== window && new URLSearchParams(location.search).has('split');
if (SPLIT) document.body.classList.add('split');
const PANE_KEYS = ['provider', 'optsFor', 'model', 'sentModel', 'customModel', 'ctx1m', 'effort', 'fast', 'perm', 'newCwd', 'lastSession'];
const saveCfg = () => {
  if (!SPLIT) { store.set('prompter.v4', CFG); return; }
  const main = store.get('prompter.v4', {});
  store.set('prompter.v4', { ...CFG, ...Object.fromEntries(PANE_KEYS.map(k => [k, main[k] ?? DEFAULT_CFG[k]])) });
};
window.addEventListener('storage', e => {
  if (e.key !== 'prompter.v4' || !e.newValue) return;
  let v; try { v = JSON.parse(e.newValue); } catch { return; }
  for (const k of Object.keys(v)) if (!PANE_KEYS.includes(k)) CFG[k] = v[k];
  if (!SPLIT && !S.drag && !S.renaming && !(window.CM && CM.isOpen())) renderList(); // read marks
});
// The chat open in the other half of a split view, seen from the main page.
const splitId = () => (!SPLIT && window.Split ? Split.session() : null);
// The chat of the half that has the focus (the sidebar's highlighted row).
const focusedId = () => (!SPLIT && window.Split && Split.active() === 'side' ? Split.session() : S.current);
// Opening a chat, or starting one, from outside a split view's pair shows it alone: the pair
// steps aside and stays in its "Side by side" group.
function openChat(id) { if (!SPLIT && window.Split) Split.leave(); return openSession(id); }
function newChat(cwd) { if (!SPLIT && window.Split) Split.leave(); newSession(cwd); }
// The frame tells the main page which chat it shows.
function splitNotify() { if (SPLIT) { try { parent.Split.shows(S.current); } catch {} } }
// Once: the one choice of instructions for every new session is gone. New sessions run under the
// provider's own prompt unless the model has a choice of its own (CFG.instrModel).
if (CFG.instrSets !== 2) { delete CFG.instrNew; CFG.instrSets = 2; saveCfg(); }

const S = {
  installInfo: {}, // tool id -> how to install it here (/api/install/<id>), for the "not installed" bar
  sessions: [], current: null, cwd: null, meta: null, view: 'chat',
  runId: null, es: null, replaying: false, live: null, toolEls: new Map(), perms: new Map(), streamTools: [], cardWait: [], seen: new Set(), commits: [], edited: [], touched: [],
  catalog: null, models: null, prompts: null, flags: null, printCmds: [], liveCmds: [], limits: null, auth: null, ctx: null,
  lastArgs: null, runModel: null, replyModel: null, fallback: null, fbCount: 0, startedAt: 0, timer: null, coldArmed: 0, showAllGroups: new Set(), subOlder: new Set(), renaming: null,
  term: null, xterm: null, fit: null, slash: { items: [], sel: 0 },
};

// ============================================================ data loading
async function loadSessions() { if (SPLIT) { try { await parent.loadSessions(); S.sessions = parent.Split.sessions(); } catch {} return; } try { S.sessions = await getJSON('/api/sessions'); } catch { return; } mergePending(); if (!S.renaming && !S.drag && !(window.CM && CM.isOpen())) renderList(); if (!S.current && !$('#setup')?.matches(':hover')) renderSetup(); }
async function loadCatalog(refresh) { const id = provId(); try { const c = await getJSON(pq('/api/catalog' + (refresh ? '?refresh' : ''))); if (provId() !== id) return; S.catalog = c; store.set(provCache('catalogCache'), S.catalog); } catch {} syncPills(); renderAccount(); }
async function loadPrompts() { if (!PROV().capabilities.capturedPrompts) { S.prompts = []; return S.prompts; } if (!S.prompts) { const id = provId(); let p; try { p = await getJSON(pq('/api/prompts')); } catch { p = []; } if (provId() === id) S.prompts = p; } return S.prompts || []; }
// Prompter's own instruction sets (src/server/instructions): the same list for every provider.
async function loadInstrSets() { if (!S.instrSets) { try { S.instrSets = (await getJSON('/api/instructions')).sets; } catch {} } return S.instrSets || []; }
// The commands the provider's CLI last said it runs in a chat turn (names), and the ones it described.
async function loadPrintCmds() { const id = provId(); try { const r = await getJSON(pq('/api/commands')); if (provId() !== id) return; S.printCmds = r.names || []; S.liveCmds = r.commands || []; } catch {} }
// Both are the open chat's provider's: an answer that comes back after another provider's chat
// was opened is dropped, or the window would show one provider's figures under another's name.
async function loadLimits() { const id = provId(); try { const r = await getJSON(pq('/api/limits')); if (provId() === id) S.limits = r.rateLimit; } catch {} renderLimits(); loadPlan(); loadUsage(true); }
// Every provider that is on: its plan windows or what is left on its account (the server keeps the last known figures).
async function loadUsage(refresh) { try { S.usage = (await getJSON('/api/usage' + (refresh ? '?refresh' : ''))).providers || []; store.set('prompter.usageCache', S.usage); } catch {} renderLimits(); }
// Plan windows with "$ per 1%" calibration (provider-computed; no model call). Cached 2 min server-side.
async function loadPlan(refresh) {
  if (!PROV().capabilities.planLimits) { if (S.plan) { S.plan = null; renderLimits(); updateCache(); renderCost(); } return; }
  const id = provId();
  try { const p = await getJSON(pq('/api/plan' + (refresh ? '?refresh' : ''))); if (provId() !== id) return; S.plan = p; store.set(provCache('planCache'), p); } catch {}
  renderLimits(); updateCache(); renderCost();
}
// Server prefs win over this window's cached choice (theme.js), so all windows agree.
function applyThemePref() { if (S.prefs) setAppearance({ theme: S.prefs.theme, mode: S.prefs.mode }); }
async function loadPrefs() { try { S.prefs = await getJSON('/api/prefs'); } catch {} applyThemePref(); updateCache(); renderCost(); if (!S.drag && !S.renaming) renderList(); }
async function loadAuth() {
  const id = provId();
  if (!PROV().capabilities.auth) { S.auth = null; renderAccount(); return; }
  try { const a = await getJSON(pq('/api/auth')); if (provId() !== id) return; S.auth = a; } catch {}
  renderAccount();
}
// The active provider changed (another session opened, or another one picked for the new
// session): show its cached model list and catalog at once, then load everything that is per
// provider. True when it did change.
let lastProv = null;
function syncProvider() {
  const id = provId();
  if (id === lastProv) return false;
  lastProv = id;
  S.models = store.get(provCache('modelsCache'), null); S.catalog = store.get(provCache('catalogCache'), null);
  S.prompts = null; S.promptsLoaded = false; S.flags = null; S.auth = null; S.printCmds = []; S.liveCmds = []; S.preview = null;
  sanitizeRunOpts();
  // The live figures are per provider: the new one's are asked for.
  S.plan = PROV().capabilities.planLimits ? store.get(provCache('planCache'), null) : null; loadPlan();
  S.limits = null; getJSON(pq('/api/limits')).then(r => { if (provId() === id) { S.limits = r.rateLimit; renderLimits(); } }).catch(() => {});
  applyProvider(); syncPills(); renderAccount(); renderLimits(); updateCache();
  loadCatalog(); loadModels(); loadAuth(); loadPrintCmds(); Promise.all([loadPrompts(), loadInstrSets()]).then(() => { syncInstr(); syncPills(); });
  return true;
}
// Run choices made under one provider that another doesn't have fall back to its defaults.
function sanitizeRunOpts() {
  const p = PROV(), c = p.capabilities || {};
  if (CFG.optsFor && CFG.optsFor !== p.id) {
    // The choices in memory were made under another provider: use this one's last ones (new
    // session) or its defaults, never another provider's model ID.
    const o = (!S.current && CFG.provOpts && CFG.provOpts[p.id]) || {};
    for (const k of OPT_KEYS) CFG[k] = o[k] ?? DEFAULT_CFG[k];
  }
  CFG.optsFor = p.id;
  if (CFG.perm && !(p.permissionModes || []).some(m => m.id === CFG.perm)) CFG.perm = '';
  if (!c.effort || (p.efforts && CFG.effort && !p.efforts.includes(CFG.effort))) CFG.effort = '';
  if (!c.fastMode) CFG.fast = '';
  // The 1M context choice applies only to a model that has such a variant (selModel, fitOptsToModel).
}
// Picked in the model menu for the next new session. Each provider keeps its own model and options.
function pickProvider(id) {
  if (S.current || id === provId() || !APP?.providers.some(p => p.id === id)) return;
  CFG.provOpts = CFG.provOpts || {};
  CFG.provOpts[provId()] = Object.fromEntries(OPT_KEYS.map(k => [k, CFG[k]]));
  CFG.provider = id;
  syncProvider(); saveCfg(); renderSetup();
  if (menuOpen('modelMenu')) RENDER.modelMenu(true);
}

// ============================================================ sidebar
function isUnread(s) {
  if (s.id === S.current || s.id === splitId()) return false;
  if (CFG.unread.includes(s.id)) return true;
  const seen = CFG.lastSeen[s.id];
  // What a compaction wrote is not a new message (s.quiet, from the session list).
  return !!seen && (s.quiet ? s.quiet.from : s.mtime) > seen + 3000;
}
function markSeen(id) {
  if (!id) return;
  CFG.lastSeen[id] = Date.now(); CFG.unread = CFG.unread.filter(x => x !== id);
  const keys = Object.keys(CFG.lastSeen);
  if (keys.length > 600) for (const k of keys.sort((a, b) => CFG.lastSeen[a] - CFG.lastSeen[b]).slice(0, keys.length - 600)) delete CFG.lastSeen[k];
  saveCfg();
}
// Chats an agent of this chat started (agent_run) are its subchats: rows under it, not in a group of their own.
const isSub = s => !!s.parent && S.sessions.some(x => x.id === s.parent);
// They fold under it, and stay folded until the count on the chat's row is clicked (CFG.subShown
// keeps the choice) or one of them is the chat on screen. The count shows when one runs, is
// unread or waits for an answer.
const subsOf = s => S.sessions.filter(x => x.parent === s.id).sort((a, b) => (b.mtime || 0) - (a.mtime || 0)); // newest first
function subsOpen(s, kids) {
  const pick = (CFG.subShown || {})[s.id];
  if (kids.some(c => c.id === focusedId())) return true;
  return pick === true;
}
const SUB_OLD_MS = 3600e3;
function itemHtml(s, side) {
  const kids = subsOf(s), open = kids.length > 0 && subsOpen(s, kids);
  if (!open) return itemRow(s, side, false, kids, false);
  // Those not touched for an hour are behind a fold of their own, unless something is up with one.
  const old = kids.filter(c => Date.now() - (c.mtime || 0) > SUB_OLD_MS && !atWork(c) && !c.asking && !isUnread(c) && c.id !== focusedId());
  const rows = list => list.map(c => itemRow(c, null, true)).join('');
  if (!old.length) return itemRow(s, side, false, kids, true) + rows(kids);
  const shown = S.subOlder.has(s.id);
  return itemRow(s, side, false, kids, true) + rows(kids.filter(c => !old.includes(c)))
    + `<div class="showmore subolder ${shown ? 'open' : ''}" data-subolder="${s.id}" role="button" aria-expanded="${shown}" title="Chats this one's agent started that were last active over an hour ago">${icon('chev', 'i chev')}${old.length} older</div>`
    + (shown ? rows(old) : '');
}
// A chat waiting for a wake-up shows that in its time column, with the clock: how long until a
// timer is due, or how long a command has been waited on. Not the cache countdown, which says
// nothing about when the chat goes on (the cache can still go cold during a long wait).
function waitChip(s) {
  const w = s.wake, now = Date.now(), m = ms => { const v = Math.max(0, Math.round(ms / 60000)); return v < 60 ? `${v}m` : `${Math.floor(v / 60)}h${v % 60 ? (v % 60) + 'm' : ''}`; };
  const text = !w ? '' : w.kind === 'timer' ? m(w.due - now) : m(now - w.startedAt);
  const tip = !w ? `Waiting to wake up: ${s.waiting} thing${s.waiting > 1 ? 's' : ''} the agent set`
    : `Waiting: ${w.reason}\n${w.kind === 'timer' ? `wakes at ${new Date(w.due).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : `running for ${text}${w.timeoutAt ? `, gives up at ${new Date(w.timeoutAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ' in the terminal'}`}${s.waiting > 1 ? `\n(${s.waiting} wake-ups set)` : ''}`;
  return `<span class="ago wait" title="${esc(tip)}">${icon('clock')}${text ? `<span>${text}</span>` : ''}</span>`;
}
// A row has no action buttons of its own: a click anywhere on it opens the chat, and every
// action is in its menu (right-click, or the "more" button that takes the place of the time).
function itemRow(s, side, sub, kids = [], open = false) {
  // Unread (bold, with a dot) only once the agent has stopped: while it works the title has its moving light.
  const unread = isUnread(s) && !atWork(s), cur = s.id === focusedId();
  const title = S.renaming === s.id ? `<input value="${esc(s.title)}" data-rename="${s.id}">` : esc(s.title);
  // Rows are a roving-tabindex list: only the current session is in the tab order (see sidebar provider).
  const drag = S.canDrag && S.renaming !== s.id && !sub;
  const prov = sub ? APP?.providers.find(p => p.id === s.provider) : null;
  const busy = !s.asking && atWork(s) && S.renaming !== s.id;
  const busyKids = !open && kids.some(atWork), newKids = !open && kids.some(isUnread), askKids = kids.some(c => c.asking);
  return `<div class="item ${sub ? 'sub' : ''} ${busy ? 'busy' : ''} ${cur ? 'active' : ''} ${unread ? 'unread' : ''} ${S.bulk?.has(s.id) ? 'sel' : ''}" data-id="${s.id}"${side ? ` data-side="${side}"` : ''}${drag ? ' draggable="true"' : ''} tabindex="${cur ? 0 : -1}" role="option" aria-selected="${cur}" title="${esc(s.title)}${prov ? '\n' + esc(prov.displayName) + (s.model ? ` ${GL.dot} ` + esc(s.model) : '') : ''}${s.cwd ? '\n' + esc(tilde(s.cwd)) : ''}">
    ${side ? sideTag(side) : ''}${s.asking ? '<span class="udot" title="Waiting for your answer to a permission prompt"></span>' : unread ? '<span class="udot"></span>' : ''}${s.top && !s.pinned && !s.archived ? `<span class="toppin" title="Pinned">${icon('pin')}</span>` : ''}<span class="t"${busy ? ` style="${flashPhase()}"` : ''}>${title}</span><span class="imeta">${kids.length ? `<button class="subtog ${open ? 'open' : ''} ${busyKids ? 'busy' : ''} ${newKids ? 'new' : ''} ${askKids ? 'ask' : ''}" data-subtog="${s.id}" aria-expanded="${open}" title="${kids.length} chat${kids.length > 1 ? 's' : ''} started by this one's agent${askKids ? ', one waiting for your answer to a permission prompt' : busyKids ? ', one running' : ''}: ${open ? 'fold' : 'show'}" tabindex="-1">${icon('chev', 'i chev')}<span>${kids.length}</span></button>` : ''}${s.queued ? `<span class="qbadge" title="${s.queued} queued message${s.queued > 1 ? 's' : ''}">+${s.queued}</span>` : ''}${s.waiting ? waitChip(s) : s.archived || s.pinned || isSub(s) || !isWarm(s) || !knowsCache(s) || atWork(s) ? `<span class="ago">${ago(s.mtime)}</span>` : `<span class="ago warm" title="Prompt cache warm for ${Math.ceil(cacheLeft(s) / 60000)} more min">${Math.ceil(cacheLeft(s) / 60000)}m</span>`}</span><button class="more" data-more="${s.id}" title="More actions" aria-haspopup="menu" aria-expanded="false" tabindex="-1">${icon('more')}</button></div>`;
}
// ---------- split view: each pair of chats is a group of its own, below Active ----------
// A pair (split.js) is named "Side by side" until renamed. Each row is a half (data-side: main
// is the left one, side the right). Drop a chat on a row to put it there instead; the other
// row of the same pair swaps the two. A click on a row shows the pair. A row dragged out,
// to anywhere else in the list, leaves the pair and is back in its own group.
const sideTag = side => `<span class="sidetag" title="${side === 'main' ? 'Left' : 'Right'} half">${side === 'main' ? 'L' : 'R'}</span>`;
const PAIR_RENAME = '__pair:'; // S.renaming while a pair's name is edited
function splitGroupHtml(g) {
  const gkey = '__split:' + g.key, closed = CFG.closedGroups.includes(gkey), renaming = S.renaming === PAIR_RENAME + g.key;
  const row = (side, id) => {
    const s = id && S.sessions.find(x => x.id === id);
    if (s) return itemHtml(s, side);
    const cur = g.shown && Split.active() === side;
    return `<div class="item ph ${cur ? 'active' : ''}" data-side="${side}" tabindex="${cur ? 0 : -1}" role="option" aria-selected="${cur}">${sideTag(side)}<span class="t">New session</span></div>`;
  };
  const btn = (act, title, path) => `<button class="gnew" data-splitact="${act}" title="${title}" aria-label="${title}" tabindex="-1"><svg class="i" viewBox="0 0 24 24"><path d="${path}"/></svg></button>`;
  return `<div class="group splitgroup ${closed ? 'closed' : ''} ${g.shown ? 'shown' : ''}" data-key="${esc(gkey)}" data-pair="${esc(g.key)}"><div class="ghead" tabindex="0" role="button" aria-expanded="${!closed}" title="${esc(g.name)}\nTwo chats shown side by side">${icon('chev', 'i chev')}<svg class="i" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M12 4v16"/></svg>`
    + (renaming ? `<input class="pairname" value="${esc(g.name)}" data-pairrename="${esc(g.key)}" maxlength="60">` : `<span class="name">${esc(g.name)}</span>`
      + btn('rename', 'Rename', 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4') + btn('swap', 'Swap sides', 'M7 8h12l-3-3M17 16H5l3 3') + btn('remove', 'Ungroup: the chats go back to their folders', 'M18 6L6 18M6 6l12 12'))
    + `</div><div class="gitems">${row('main', g.left)}${row('side', g.right)}</div></div>`;
}
function finishPairRename(key, value) {
  if (S.renaming !== PAIR_RENAME + key) return;
  S.renaming = null;
  Split.rename(key, value);
  renderList();
}
function groupHtml(key, name, items, opts = {}) {
  const q = $('#search').value.trim();
  const closed = !q && (opts.defaultClosed ? !CFG.closedGroups.includes('open:' + key) : CFG.closedGroups.includes(key));
  const limit = S.showAllGroups.has(key) || q ? 1000 : (opts.limit || 8);
  let html = `<div class="group ${closed ? 'closed' : ''} ${opts.cls || ''}" data-key="${esc(key)}" data-defclosed="${opts.defaultClosed ? 1 : ''}"><div class="ghead" tabindex="0" role="button" aria-expanded="${!closed}"${S.canDrag && opts.drag ? ' draggable="true"' : ''} title="${esc(opts.title || name)}${S.canDrag && opts.drag ? '\nDrag (or Alt+Up/Down) to reorder' : ''}">${icon('chev', 'i chev')}${opts.icon ? icon(opts.icon, 'i') : ''}<span class="name">${esc(name)}</span>${opts.pinned ? icon('pin', 'i gpin') : ''}${opts.newIn ? `<button class="gnew" data-gnew="${esc(opts.newIn)}" title="New session in ${esc(opts.newIn === NOFOLDER ? 'a new scratch folder' : tilde(opts.newIn))}" aria-label="New session in ${esc(name)}" tabindex="-1">${icon('plus')}</button>` : ''}<span class="count">${items.length}</span></div><div class="gitems">`;
  html += items.slice(0, limit).map(s => itemHtml(s)).join('');
  if (items.length > limit) html += `<div class="showmore" data-showall="${esc(key)}">Show ${items.length - limit} more</div>`;
  else if (!q && S.showAllGroups.has(key) && items.length > (opts.limit || 8)) html += `<div class="showmore" data-showall="${esc(key)}">Show fewer</div>`;
  return html + '</div></div>';
}
// The group a session belongs to when it isn't pinned or archived: its folder, or one of the
// no-folder buckets. A session's folder is fixed, so it can only move within that group.
const folderKey = s => s.cwd && !isScratch(s.cwd) ? s.cwd : isOwnScratch(s.cwd) ? NOFOLDER : (s.cwd ? '__scratch' : '__none');
// Warm: the last reply's prompt cache hasn't expired yet (its lifetime is what the provider
// reports for the session), or a reply is running. Such chats sit in "Active" until it expires.
const cacheLeft = s => (s.lastApiAt ? (s.cacheTtlMs || 300e3) - (Date.now() - s.lastApiAt) : 0);
// At work: in a turn Prompter runs, or in an agent CLI another chat's agent started from its shell (s.external).
const atWork = s => !!(s.running || s.external);
const isWarm = s => atWork(s) || cacheLeft(s) > 0;
// Whether the row may show the cache countdown: only where the provider reports how long its
// cache lasts (cacheTtlMs in the session's metadata). Other chats show their age, and stay in
// Active for an hour after their last request instead of a guessed five minutes.
const knowsCache = s => !!s.cacheTtlMs;
const RECENT_MS = 3600e3;
// A compaction is not activity (s.quiet, from the session list): a chat being compacted is not at work
// here, and its last request is the one before the compaction (quiet.apiAt).
const replying = s => !!((s.running && !(s.quiet && s.quiet.running)) || s.external);
const lastAsk = s => (s.quiet && s.quiet.apiAt != null && (s.quiet.running || s.lastApiAt > s.quiet.apiAt) ? s.quiet.apiAt : s.lastApiAt) || 0;
const isRecent = s => replying(s) || (!!lastAsk(s) && Date.now() - lastAsk(s) < (knowsCache(s) ? s.cacheTtlMs : RECENT_MS));
// Marked inactive (CFG.inactive: id -> when): back in its folder until its next reply. A compacted chat
// (s.quiet: compacting, or nothing written since) counts as marked inactive too.
const isActive = s => replying(s) || (isRecent(s) && !s.quiet && !((CFG.inactive[s.id] || 0) >= lastAsk(s)));
function setInactive(id, on) {
  if (on) CFG.inactive[id] = Date.now(); else delete CFG.inactive[id];
  for (const k of Object.keys(CFG.inactive)) if (Date.now() - CFG.inactive[k] > 2 * 3600e3) delete CFG.inactive[k]; // caches last an hour at most
  saveCfg(); renderList();
}
const groupKeyOf = s => s.archived ? '__archived' : s.pinned ? '__pinned' : isActive(s) ? '__active' : folderKey(s);
const groupName = key => key === '__pinned' ? 'Favourites' : key === '__active' ? 'Active' : key === '__archived' ? 'Archived' : key === '__scratch' ? 'Desktop app (no folder)' : key === NOFOLDER ? 'No folder' : key === '__none' ? 'Unknown folder' : base(key);
// The order chats entered Active in, newest arrival first (CFG.activeOrder); chats that left are dropped.
function activeSeq() {
  const now = S.sessions.filter(s => groupKeyOf(s) === '__active' && !isSub(s)), ids = new Set(now.map(s => s.id));
  const kept = (CFG.activeOrder || []).filter(id => ids.has(id)), had = new Set(kept);
  const fresh = now.filter(s => !had.has(s.id)).sort((a, b) => (b.lastApiAt || b.mtime) - (a.lastApiAt || a.mtime)).map(s => s.id);
  const seq = [...fresh, ...kept];
  if (seq.join() !== (CFG.activeOrder || []).join()) { CFG.activeOrder = seq; saveCfg(); }
  return seq;
}
// Groups (key -> sessions), each in its saved drag order (prefs.sessionOrder; unknown sessions
// first by recency), and the group keys in their order (see the end).
function sidebarGroups(sessions) {
  const groups = new Map(), so = S.prefs?.sessionOrder || {};
  for (const s of [...sessions].sort((a, b) => b.mtime - a.mtime)) {
    const k = groupKeyOf(s);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  // Pinned chats keep their place: newest pin first, not most recent activity. A dragged
  // order (prefs.sessionOrder.__pinned) still wins.
  const favs = groups.get('__pinned');
  if (favs) favs.sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0));
  for (const [k, items] of groups) {
    const byId = new Map(items.map(s => [s.id, s]));
    // Active: a chat keeps its place while it stays active (new arrivals go on top), so rows
    // don't swap around as replies come in. A dragged order still wins.
    if (k === '__active') { const seq = activeSeq(); items.sort((a, b) => seq.indexOf(a.id) - seq.indexOf(b.id)); }
    let ordered = PLogic.mergeOrder(so[k], items.map(s => s.id)).map(id => byId.get(id));
    // Chats pinned in a folder stay at its top: newest pin first, then the dragged order.
    if (k !== '__pinned' && k !== '__archived' && k !== '__active') {
      const known = new Set(Array.isArray(so[k]) ? so[k] : []);
      const fresh = ordered.filter(s => s.top && !known.has(s.id)).sort((a, b) => (b.topAt || 0) - (a.topAt || 0));
      ordered = [...fresh, ...ordered.filter(s => s.top && known.has(s.id)), ...ordered.filter(s => !s.top)];
    }
    groups.set(k, ordered);
  }
  // On top, in their dragged order (prefs.topOrder): Active, Favourites and the pinned folders; by default
  // in that order, a folder pinned later at the end. Then the other folders by how many chats they show
  // (counted over the whole list, so a search does not reorder them; ties newest first), Archived.
  const counts = folderCounts(), folders = [...groups.keys()].filter(k => !k.startsWith('__') || k === NOFOLDER || k === '__scratch' || k === '__none');
  const pins = folders.filter(isPinnedFolder);
  const top = PLogic.mergeOrder(S.prefs?.topOrder, ['__active', '__pinned'].filter(k => groups.has(k)).concat(pins), pins);
  const rest = folders.filter(k => !isPinnedFolder(k)).sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0));
  const order = top.concat(rest, groups.has('__archived') ? ['__archived'] : []);
  return { groups, order };
}
// Pinned folders (prefs.pinnedFolders: group keys) stay on top with Active and Favourites; only those drag.
const isPinnedFolder = key => (S.prefs?.pinnedFolders || []).includes(key);
const isTopGroup = key => key === '__active' || key === '__pinned' || isPinnedFolder(key);
function folderCounts() {
  const n = new Map();
  for (const s of S.sessions) if (!isSub(s)) n.set(groupKeyOf(s), (n.get(groupKeyOf(s)) || 0) + 1);
  return n;
}
function setPinnedFolder(key, on) {
  const prev = S.prefs?.pinnedFolders || [], next = on ? [key, ...prev.filter(k => k !== key)] : prev.filter(k => k !== key);
  const put = list => { S.prefs = { ...(S.prefs || {}), pinnedFolders: list }; renderList(); return postJSON('/api/prefs', { pinnedFolders: list }).then(p => { S.prefs = p; renderList(); }).catch(err => toast(err.message)); };
  put(next);
  return did(on ? 'Folder pinned' : 'Folder unpinned', () => put(prev), () => put(next));
}
function renderList() {
  const q = $('#search').value.trim().toLowerCase();
  const match = s => !q || (s.title + ' ' + (s.cwd || '')).toLowerCase().includes(q);
  S.canDrag = !q; // filtered lists hide sessions, so their order can't be edited
  const pairs = !SPLIT && window.Split ? Split.groups() : [], paired = new Set(pairs.flatMap(g => [g.left, g.right]));
  const pairsHtml = pairs.map(splitGroupHtml).join('');
  const { groups, order } = sidebarGroups(S.sessions.filter(s => match(s) && !paired.has(s.id) && !isSub(s)));
  let html = '';
  for (const key of order) {
    const items = groups.get(key);
    if (key === '__pinned') html += groupHtml(key, 'Favourites', items, { icon: 'star', limit: 50, drag: true });
    else if (key === '__active') html += groupHtml(key, 'Active', items, { icon: 'bolt', limit: 50, drag: true, title: 'Chats whose prompt cache is still warm: replying now is cheaper' });
    else if (key === '__archived') html += groupHtml(key, 'Archived', items, { icon: 'archive', defaultClosed: true, limit: 30 });
    else html += groupHtml(key, groupName(key), items, { title: key.startsWith('__') ? groupName(key) : tilde(key), newIn: key === NOFOLDER || !key.startsWith('__') ? key : null, pinned: isPinnedFolder(key), drag: isPinnedFolder(key) });
    // The split view's pairs come right after Active (first when nothing is active).
    if (key === '__active') html += pairsHtml;
  }
  if (!groups.has('__active')) html = pairsHtml + html;
  // While a chat is dragged and nothing is pinned yet, an empty Pinned group is the drop target.
  $('#list').innerHTML = html || `<div class="listempty">${$('#search').value.trim() ? 'No sessions match' : 'No sessions yet'}</div>`;
  if (!$('#list .item[tabindex="0"]')) $('#list .item')?.setAttribute('tabindex', '0');
  const inp = $('#list input[data-rename], #list input[data-pairrename]');
  if (inp) { inp.focus(); inp.select(); }
  flashTick();
}
// The light that moves back and forth over the title of a chat at work (.item.busy .t in app.css):
// its position is set here, 20 times a second while such a chat is listed and the window shows.
// Taken from the clock, so a list drawn again goes on where the light was.
let flashTimer = null;
function flashTick() {
  const els = document.hidden ? [] : $$('#list .item.busy .t');
  if (!els.length) { clearInterval(flashTimer); flashTimer = null; return; }
  const ph = (Date.now() % 3600) / 1800, at = Math.round((ph < 1 ? 1 - ph : ph - 1) * 36) / 36 * 100;
  for (const el of els) el.style.backgroundPosition = `${at.toFixed(1)}% 0`;
  if (!flashTimer) flashTimer = setInterval(flashTick, 50);
}
document.addEventListener('visibilitychange', flashTick);

// ---------- sidebar drag and drop: reorder groups and chats, drag onto Pinned to pin ----------
// Orders are saved server-side (prefs.topOrder / prefs.sessionOrder) so they survive restarts.
function putGroupOrder(topOrder) {
  S.prefs = { ...(S.prefs || {}), topOrder };
  renderList();
  return postJSON('/api/prefs', { topOrder }).then(p => { S.prefs = p; }).catch(err => toast(err.message));
}
function saveGroupOrder(keys) {
  const prev = S.prefs?.topOrder || [], next = PLogic.nextSaved(keys, prev);
  putGroupOrder(next);
  did('Group moved', () => putGroupOrder(prev), () => putGroupOrder(next));
}
// A group's saved order; null forgets it (the list's own order again).
function putSessionOrder(key, list) {
  const so = { ...(S.prefs?.sessionOrder || {}) };
  if (list) so[key] = list; else delete so[key];
  S.prefs = { ...(S.prefs || {}), sessionOrder: so };
  return postJSON('/api/prefs', { sessionOrder: { [key]: list || null } }).then(p => { S.prefs = p; }).catch(err => toast(err.message));
}
const saveSessionOrder = (key, ids) => putSessionOrder(key, PLogic.nextSaved(ids, [], 2000));
// A chat just pinned or added to favourites goes first, also in a group with a dragged order.
function orderFirst(key, id) {
  const cur = S.prefs?.sessionOrder?.[key];
  if (Array.isArray(cur) && cur.includes(id)) saveSessionOrder(key, [id, ...cur.filter(x => x !== id)]);
}
const groupIds = key => (sidebarGroups(S.sessions).groups.get(key) || []).map(s => s.id);
const visibleGroupKeys = () => $$('#list .group:not(.splitgroup)').map(g => g.dataset.key).filter(isTopGroup);
// The half of the split view a dragged chat is over (its row in the "Side by side" group).
// Anywhere in the group counts: between the rows or on the header it is the nearest row.
function splitRowAt(e) {
  if (!S.drag || S.drag.kind !== 'item') return null;
  const g = e.target.closest('#list .splitgroup'); if (!g) return null;
  const mid = r => { const b = r.getBoundingClientRect(); return b.top + b.height / 2; };
  return e.target.closest('.item[data-side]') || [...g.querySelectorAll('.item[data-side]')].sort((a, b) => Math.abs(mid(a) - e.clientY) - Math.abs(mid(b) - e.clientY))[0] || null;
}
/** Move session `id` to position `to` of group `key` (pinning or unpinning when it changes group). */
async function moveSession(id, key, to) {
  const s = S.sessions.find(x => x.id === id); if (!s) return;
  const from = groupKeyOf(s), pin = key === '__pinned', moved = from !== key;
  const setPinned = async on => { await postJSON('/api/sessions/bulk', { action: on ? 'pin' : 'unpin', ids: [id] }); const z = S.sessions.find(x => x.id === id); if (z) z.pinned = on; };
  if (moved) {
    if (!(pin ? !s.archived : from === '__pinned' && key === folderKey(s))) return;
    try { await setPinned(pin); } catch (err) { toast(err.message); return; }
  }
  const before = S.prefs?.sessionOrder?.[key] || null;
  const ids = PLogic.nextSaved(PLogic.moveTo(groupIds(key), id, to), [], 2000);
  if (!moved && String(ids) === String(groupIds(key))) return;
  const done = putSessionOrder(key, ids);
  renderList();
  const act = did(moved ? (pin ? 'Pinned' : 'Unpinned') : 'Chat moved',
    async () => { if (moved) await setPinned(!pin); await putSessionOrder(key, before); renderList(); },
    async () => { if (moved) await setPinned(pin); await putSessionOrder(key, ids); renderList(); });
  if (moved) toast(pin ? 'Pinned' : 'Unpinned', { act });
  return done;
}
/**
 * "Drop here to add to favourites", laid over a sidebar's top row (`top`) while a row is dragged and
 * the list has no Favourites group to drop it in: nothing under it moves. can(): the dragged row may
 * be dropped; drop(): it was. Returns show(on).
 */
function favDrop(top, can, drop) {
  const el = document.createElement('div');
  el.className = 'favdrop';
  el.innerHTML = `${icon('star', 'i')}<span>Add to favourites</span>`;
  el.addEventListener('dragover', e => { if (!can()) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; el.classList.add('over'); });
  el.addEventListener('dragleave', () => el.classList.remove('over'));
  el.addEventListener('drop', e => { el.classList.remove('over'); if (!can()) return; e.preventDefault(); drop(); });
  top.appendChild(el);
  return on => top.classList.toggle('dragfav', !!on);
}
const showFavDrop = favDrop($('.sidetop'), () => !!S.drag && S.drag.kind === 'item' && !S.drag.pair && dropAllowed(S.drag, '__pinned'),
  () => { const id = S.drag.id; endDrag(); moveSession(id, '__pinned', 0); });
// What may be dropped where: a chat into its own group (reorder), into Pinned (pin), or from
// Pinned back into its folder's group (unpin). Groups only move among groups.
function dropAllowed(d, key) {
  if (d.kind === 'group') return true;
  const s = S.sessions.find(x => x.id === d.id); if (!s) return false;
  const from = groupKeyOf(s);
  return key === from || (key === '__pinned' && !s.archived) || (from === '__pinned' && key === folderKey(s));
}
function clearDropMarks() { $$('#list .dropbefore, #list .dropafter, #list .dropin, #list .dropdeny').forEach(x => x.classList.remove('dropbefore', 'dropafter', 'dropin', 'dropdeny')); }
// The drop position under the pointer: { key, el, after } for a chat, { el, after } for a group.
function dropTarget(e) {
  const d = S.drag; if (!d) return null;
  const g = e.target.closest('#list .group'); if (!g) return null;
  if (g.classList.contains('splitgroup')) return null;
  if (d.kind === 'group') {
    if (!isTopGroup(g.dataset.key)) return null;
    const r = g.getBoundingClientRect();
    return { el: g, after: e.clientY > r.top + r.height / 2 };
  }
  const key = g.dataset.key;
  const it = e.target.closest('.item');
  if (it && g.contains(it)) { const r = it.getBoundingClientRect(); return { key, el: it, after: e.clientY > r.top + r.height / 2, group: g }; }
  const items = [...g.querySelectorAll('.gitems .item')];
  return { key, el: items[items.length - 1] || g, after: true, into: !items.length, group: g };
}
$('#list').addEventListener('dragstart', e => {
  if (!S.canDrag || e.target.closest('input')) return;
  const it = e.target.closest('.item[draggable]'), gh = e.target.closest('.ghead[draggable]');
  // A row of a split view's pair remembers its place: dropped elsewhere in the list, it leaves the pair.
  if (it) { const pg = it.dataset.side ? it.closest('.splitgroup') : null; S.drag = { kind: 'item', id: it.dataset.id, pair: pg ? pg.dataset.pair : null, side: pg ? it.dataset.side : null }; }
  else if (gh) S.drag = { kind: 'group', key: gh.parentElement.dataset.key };
  else return;
  if (it && window.Split) Split.dragStart();
  e.dataTransfer.effectAllowed = 'move';
  try { e.dataTransfer.setData('text/plain', S.drag.id || S.drag.key); } catch {}
  // After dragstart has returned: a row that changes during dragstart makes Chromium end the drag
  // at once.
  const el = it || gh.parentElement, d = S.drag;
  setTimeout(() => {
    if (S.drag !== d) return;
    el.classList.add('dragging');
    $('#list').classList.add('dragging', d.kind === 'item' ? 'dragitem' : 'draggroup');
    showFavDrop(d.kind === 'item' && !d.pair && !$('#list .group[data-key="__pinned"]') && dropAllowed(d, '__pinned'));
  }, 0);
});
$('#list').addEventListener('dragover', e => {
  if (!S.drag) return;
  clearDropMarks();
  const half = splitRowAt(e);
  if (half) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; half.classList.add('dropin'); return; }
  if (S.drag.pair) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; e.target.closest('#list .group:not(.splitgroup)')?.classList.add('dropin'); return; }
  const t = dropTarget(e);
  if (!t) { e.dataTransfer.dropEffect = 'none'; return; }
  if (S.drag.kind === 'item' && !dropAllowed(S.drag, t.key)) { t.group.classList.add('dropdeny'); e.dataTransfer.dropEffect = 'none'; return; }
  e.preventDefault(); e.dataTransfer.dropEffect = 'move';
  if (t.into) t.group.classList.add('dropin'); else t.el.classList.add(t.after ? 'dropafter' : 'dropbefore');
});
$('#list').addEventListener('dragleave', e => { if (!e.relatedTarget || !$('#list').contains(e.relatedTarget)) clearDropMarks(); });
$('#list').addEventListener('drop', e => {
  const half = splitRowAt(e);
  if (half) { const id = S.drag.id, side = half.dataset.side, pair = half.closest('.splitgroup').dataset.pair; e.preventDefault(); endDrag(); Split.put(pair, side, id); return; }
  if (S.drag && S.drag.pair) { const { pair, side } = S.drag; e.preventDefault(); endDrag(); Split.take(pair, side); return; }
  const d = S.drag, t = d && dropTarget(e);
  if (!t) return;
  e.preventDefault();
  if (d.kind === 'group') {
    const keys = visibleGroupKeys().filter(k => k !== d.key);
    let i = keys.indexOf(t.el.dataset.key); if (i < 0) i = keys.length; else if (t.after) i++;
    endDrag();
    if (t.el.dataset.key !== d.key) saveGroupOrder(PLogic.moveTo(keys, d.key, i));
    return;
  }
  if (!dropAllowed(d, t.key)) { endDrag(); return; }
  const ids = groupIds(t.key).filter(x => x !== d.id);
  let i = t.into || t.el.classList.contains('group') ? ids.length : ids.indexOf(t.el.dataset.id);
  if (i < 0) i = ids.length; else if (!t.into && t.after && t.el.classList.contains('item')) i++;
  endDrag();
  moveSession(d.id, t.key, i);
});
function endDrag() {
  S.drag = null; clearDropMarks();
  if (window.Split) Split.dragEnd();
  $$('#list .dragging').forEach(x => x.classList.remove('dragging'));
  $('#list').classList.remove('dragging', 'dragitem', 'draggroup');
  showFavDrop(false);
}
$('#list').addEventListener('dragend', () => { if (S.drag) { endDrag(); renderList(); } else showFavDrop(false); });
// Keyboard alternative: Alt+Up/Down moves the focused chat within its group, or the focused
// group header among the groups. (Registered before the list's own arrow-key navigation.)
$('#list').addEventListener('keydown', e => {
  if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.target.closest('input')) return;
  e.preventDefault(); e.stopImmediatePropagation();
  if (!S.canDrag) { toast('Clear the search to reorder'); return; }
  const dir = e.key === 'ArrowUp' ? -1 : 1;
  const gh = e.target.closest('.ghead'), it = e.target.closest('.item');
  if (gh) {
    if (!isTopGroup(gh.parentElement.dataset.key)) { toast('Pin the folder to reorder it'); return; }
    const keys = visibleGroupKeys(), key = gh.parentElement.dataset.key, i = keys.indexOf(key);
    if (i < 0 || i + dir < 0 || i + dir >= keys.length) return;
    saveGroupOrder(PLogic.moveTo(keys, key, i + dir));
    $(`#list .group[data-key="${CSS.escape(key)}"] > .ghead`)?.focus();
  } else if (it) {
    const s = S.sessions.find(x => x.id === it.dataset.id); if (!s) return;
    const key = groupKeyOf(s), ids = groupIds(key), i = ids.indexOf(s.id);
    if (i + dir < 0 || i + dir >= ids.length) return;
    moveSession(s.id, key, i + dir);
    const again = $(`#list .item[data-id="${CSS.escape(s.id)}"]`);
    if (again) { $$('#list .item').forEach(x => x.setAttribute('tabindex', x === again ? '0' : '-1')); again.focus(); again.scrollIntoView({ block: 'nearest' }); }
  }
});
$('#list').addEventListener('click', e => {
  if (e.target.closest('input')) return;
  const more = e.target.closest('[data-more]');
  if (more) { e.stopPropagation(); CM.openFor(more.closest('.item'), more); return; }
  const sa = e.target.closest('[data-splitact]');
  if (sa) {
    e.stopPropagation();
    const pair = sa.closest('.splitgroup').dataset.pair, act = sa.dataset.splitact;
    if (act === 'rename') { S.renaming = PAIR_RENAME + pair; renderList(); } else if (act === 'swap') Split.swap(pair); else Split.remove(pair);
    return;
  }
  const tog = e.target.closest('[data-subtog]');
  if (tog) { e.stopPropagation(); const id = tog.dataset.subtog; CFG.subShown = CFG.subShown || {}; CFG.subShown[id] = tog.getAttribute('aria-expanded') !== 'true'; saveCfg(); renderList(); return; }
  const gnew = e.target.closest('[data-gnew]');
  if (gnew) { e.stopPropagation(); clearBulk(); newChat(gnew.dataset.gnew); syncFolder(); validateSend(); document.body.classList.remove('sideopen'); return; }
  const it = e.target.closest('.item');
  if (it && (e.ctrlKey || e.metaKey || e.shiftKey)) { toggleBulk(it.dataset.id, e.shiftKey); return; }
  if (it && it.dataset.side) { clearBulk(); Split.show(it.closest('.splitgroup').dataset.pair, it.dataset.side); return; }
  if (it && it.dataset.id.startsWith('pending:')) return; // a new chat whose session id is not known yet
  if (it) { clearBulk(); openChat(it.dataset.id); document.body.classList.remove('sideopen'); return; }
  const so = e.target.closest('[data-subolder]');
  if (so) { const id = so.dataset.subolder; if (S.subOlder.has(id)) S.subOlder.delete(id); else S.subOlder.add(id); renderList(); return; }
  const sm = e.target.closest('[data-showall]');
  if (sm) { const k = sm.dataset.showall; if (S.showAllGroups.has(k)) S.showAllGroups.delete(k); else S.showAllGroups.add(k); renderList(); return; }
  const gh = e.target.closest('.ghead');
  if (gh) {
    const g = gh.parentElement, key = g.dataset.key, tok = g.dataset.defclosed ? 'open:' + key : key;
    CFG.closedGroups = CFG.closedGroups.includes(tok) ? CFG.closedGroups.filter(x => x !== tok) : [...CFG.closedGroups, tok];
    saveCfg(); g.classList.toggle('closed'); gh.setAttribute('aria-expanded', String(!g.classList.contains('closed')));
  }
});
// Multi-selection for bulk menu actions: Ctrl/Cmd+click toggles, Shift+click extends.
function toggleBulk(id, range) {
  S.bulk = S.bulk || new Set();
  // The first Ctrl/Shift+click starts from the open chat, as in a file list.
  if (!S.bulk.size && S.current && S.current !== id && $(`#list .item[data-id="${CSS.escape(S.current)}"]`)) { S.bulk.add(S.current); S.bulkAnchor = S.current; }
  if (range && S.bulkAnchor) {
    const ids = $$('#list .item').map(x => x.dataset.id), a = ids.indexOf(S.bulkAnchor), b = ids.indexOf(id);
    if (a >= 0 && b >= 0) for (const x of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) S.bulk.add(x);
  } else if (S.bulk.has(id)) S.bulk.delete(id); else S.bulk.add(id);
  S.bulkAnchor = id;
  if (S.current && !S.bulk.size) S.bulkAnchor = null;
  renderList();
}
function clearBulk() { if (S.bulk && S.bulk.size) { S.bulk.clear(); renderList(); } }
$('#list').addEventListener('keydown', e => {
  const pn = e.target.closest('input[data-pairrename]');
  if (pn) {
    e.stopPropagation(); // the header is a button: Space and Enter are the field's here
    if (e.key === 'Enter') { e.preventDefault(); finishPairRename(pn.dataset.pairrename, pn.value); }
    if (e.key === 'Escape') { S.renaming = null; renderList(); }
    return;
  }
  const inp = e.target.closest('input[data-rename]'); if (!inp) return;
  if (e.key === 'Enter') { e.preventDefault(); finishRename(inp.dataset.rename, inp.value); }
  if (e.key === 'Escape') { S.renaming = null; renderList(); }
});
$('#list').addEventListener('focusout', e => { const pn = e.target.closest('input[data-pairrename]'); if (pn) finishPairRename(pn.dataset.pairrename, pn.value); });
$('#list').addEventListener('focusout', e => { const inp = e.target.closest('input[data-rename]'); if (inp && S.renaming) finishRename(inp.dataset.rename, inp.value); });
$('#search').oninput = renderList;

async function finishRename(id, value) {
  S.renaming = null;
  const s = S.sessions.find(z => z.id === id);
  const t = value.trim();
  if (!s || !t || t === s.title) { renderList(); return; }
  const was = s.title;
  const put = async title => {
    await postJSON(`/api/session/${id}/rename`, { title });
    const z = S.sessions.find(x => x.id === id); if (z) z.title = title;
    renderList();
    if (S.current === id) document.title = `${title} ${GL.dot} Prompter`;
  };
  try { await put(t); toast('Renamed', { act: did('Renamed', () => put(was), () => put(t)) }); } catch (e) { toast(e.message); renderList(); }
}

// ---------- sidebar footer: view toggle, limits, account ----------
function until(ts) {
  if (!ts) return '';
  const ms = (ts > 1e12 ? ts : ts * 1000) - Date.now();
  return ms <= 0 ? 'resetting' : 'resets in ' + dur(ms);
}
function limitRow(w, title) {
  const pct = Math.round(w.percent || 0);
  return `<div class="lim${w.active ? ' active' : ''}"${title ? ` title="${esc(title)}"` : ''}><span class="ln">${esc(w.label)}${w.active ? '<i class="ldot" title="The limit that applies right now"></i>' : ''}</span><span class="lp">${pct}%</span><div class="lbar"><span style="width:${Math.min(100, pct)}%" class="${pct >= 90 ? 'hot' : pct >= 70 ? 'warm' : ''}"></span></div><span class="lr">${esc(until(w.resetsAt))}</span></div>`;
}
// Both sources are already 0..100 (the server normalizes on ingest), so percents are never rescaled here.
// The footer shows each window as one compact line (short label, thin bar, %); the full rows with
// reset times and calibration are in the popover (#limitsPop, opened by clicking the summary).
const usageWindows = () => { const plan = S.plan?.limits?.length ? S.plan : null; return { plan, ws: plan ? plan.limits : (S.limits?.windows || []), at: plan ? plan.at : S.limits?.at }; };
const shortLabel = w => String(w.label || w.short || '').replace(/^Current\s+/i, '').replace(/\s*\(.*\)$/, '') || '?';
// One entry per provider that has figures: the provider of the open chat from what this window
// knows live (its plan, or the last reply's rate limits), the others from the server's last known.
function usageList() {
  // The plan (S.plan) is the open chat's provider's (capability planLimits); S.limits holds its last reply's figures.
  const cur = PROV(), caps = cur.capabilities || {};
  const live = caps.planLimits ? usageWindows() : caps.rateLimits ? { ws: S.limits?.windows || [], at: S.limits?.at } : { ws: [] };
  // Request-rate windows (`rate`) come with every reply and sit beside the provider's other figures; plan windows replace them.
  const rateOnly = live.ws.length > 0 && live.ws.every(w => w.rate);
  const list = (S.usage || []).map(u => (u.id === cur.id && live.ws.length ? { ...u, limits: [...live.ws, ...(u.limits || []).filter(w => (rateOnly ? !w.rate : isBalance(w)))], at: live.at, plan: live.plan } : u));
  if (live.ws.length && !list.some(u => u.id === cur.id)) list.unshift({ id: cur.id, name: cur.displayName, limits: live.ws, at: live.at, plan: live.plan });
  const on = new Set((APP?.providers || []).map(p => p.id));
  return list.filter(u => (!on.size || on.has(u.id)) && u.limits?.length);
}
const isBalance = w => w.percent == null && w.amount != null && !w.spent;
// What a provider without plan windows used lately (the server's `spent` entry): its cost when it
// is priced, else its tokens.
const isSpent = w => !!w.spent;
const spentText = w => (w.amount > 0 && w.amount < 0.005 && w.currency === 'USD' ? '<$0.01' : w.amount > 0 || w.account ? balanceText(w) : `${fmtK(Math.round(w.tokens || 0))} tok`);
// The period of a spend entry: what the service says for its whole account this month, or what
// Prompter counted over the last 7 days.
const spentPer = w => (w.period === 'month' ? 'mo' : '7d');
const spentWhat = w => (w.period === 'month' ? `Spent this month${w.account ? ' (whole account)' : ''}` : 'Used, last 7 days');
const balanceText = w => (w.currency === 'USD' ? (w.amount < 0 ? '-$' : '$') + Math.abs(w.amount).toFixed(2) : `${Number(w.amount).toFixed(2)} ${w.currency || ''}`.trim());
// How far through its window a limit is (0..1), for the pace tick on its bar: the window's own
// start when the server knows it, else the usual length of a weekly or five-hour window.
function windowElapsed(w) {
  if (!w.resetsAt) return null;
  const end = w.resetsAt > 1e12 ? w.resetsAt : w.resetsAt * 1000;
  const len = w.startedAt ? end - (w.startedAt > 1e12 ? w.startedAt : w.startedAt * 1000) : /week/i.test(w.label || '') ? 7 * 86400e3 : /5.?h|session/i.test(w.label || '') ? 5 * 3600e3 : 0;
  return len > 0 ? Math.max(0, Math.min(1, 1 - (end - Date.now()) / len)) : null;
}
// The footer: one line per reset time: the figures and the time left, no bars. Limits that reset
// together (the weekly one and its per-model part) share the line. The weekly figure goes by the
// provider's name ("Codex 93%"), other windows by the name and the window ("Codex 5h"). Names
// are never cut short and the line never wraps (see fitLimits). One line holds the balances.
const leftShort = ms => { const m = Math.max(0, Math.round(ms / 60000)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60); return (d ? `${d}d ` : '') + (d || h ? `${h}h ` : '') + `${m % 60}m`; };
// Each footer line holds its names, figures and time left whole, on one line: when the sidebar is
// too narrow for that, the text of the footer shrinks a little rather than wrap or lose letters.
function fitLimits() {
  const el = $('#limits'); if (!el) return;
  // Each tile by itself: a line that fits keeps the full size, whatever the one above it needs.
  for (const row of el.querySelectorAll('.lgrp, .lbal')) {
    const line = row.querySelector('.lrow') || row;
    row.style.fontSize = '';
    for (let px = 11; px >= 8 && line.scrollWidth > line.clientWidth + 0.5; px -= 0.5) row.style.fontSize = px + 'px';
  }
}
function renderLimits() {
  const list = usageList(), el = $('#limits');
  const cls = pct => pct >= 90 ? 'hot' : pct >= 70 ? 'warm' : '';
  let html = '', tip = [];
  const bals = [];
  for (const u of list) {
    const groups = [];
    for (const w of u.limits.filter(w => !isBalance(w) && !isSpent(w)).slice(0, 4)) {
      const g = groups.find(x => x.at && w.resetsAt && Math.abs(x.at - w.resetsAt) < 60e3);
      if (g) g.ws.push(w); else groups.push({ at: w.resetsAt || 0, ws: [w] });
      }
    for (const g of groups) {
      const head = shortLabel(g.ws[0]).split(` ${GL.dot} `)[0];
      const pv = APP?.providers.find(x => x.id === u.id), who = (pv && (pv.assistantName || pv.displayName)) || u.name;
      const end = g.at > 1e12 ? g.at : g.at * 1000;
      const ws = g.ws.map((w, k) => ({
        w, pct: Math.round(w.percent || 0),
        // A limit for part of the same window ("Weekly - Fable") is named by that part.
name: k ? shortLabel(w).replace(head, '').replace(new RegExp(`^\\s*${GL.dot}\\s*`), '').trim() || shortLabel(w) : /week/i.test(head) ? who : `${who} ${head}`,
      }));
      const figs = ws.map(x => `<span class="lfig${x.w.active ? ' active' : ''}"><span class="ln">${esc(x.name)}</span><span class="lp ${cls(x.pct)}">${x.pct}%</span></span>`).join('');
      const gone = windowElapsed(g.ws[0]);
      const title = ws.map(x => `${u.name}, ${x.w.label}: ${x.pct}% used`).join('\n') + (g.at ? `\n${until(g.at)} (${new Date(end).toLocaleString([], { weekday: 'long', hour: '2-digit', minute: '2-digit' })})${gone != null ? `, ${Math.round(gone * 100)}% of the time gone` : ''}` : '');
      html += `<span class="lgrp" title="${esc(title)}"><span class="lrow"><span class="lfigs">${figs}</span>${g.at ? `<span class="lr">${end > Date.now() ? esc(leftShort(end - Date.now())) : 'now'}</span>` : ''}</span></span>`;
    }
    const bal = u.limits.filter(isBalance), sps = u.limits.filter(isSpent);
    if (bal.length || sps.length) {
      // Named like its plan lines: the assistant's name ("Codex"), else the provider's.
      const pv = APP?.providers.find(x => x.id === u.id), who = (pv && pv.cliName && pv.assistantName) || u.name;
      const left = [bal.length ? `${u.name}: ${bal.map(w => `${balanceText(w)}${w.label && w.label !== w.currency ? ' ' + w.label.toLowerCase() : ''}`).join(', ')} left` : '',
        ...sps.map(sp => sp.period === 'month' ? `${u.name}: ${spentText(sp)} spent this month${sp.account ? ', whole account' : ''}` : `${u.name}: ${spentText(sp)} used in the last 7 days (${sp.replies} repl${sp.replies === 1 ? 'y' : 'ies'}${sp.amount > 0 ? ', API prices' : ''})`)].filter(Boolean).join('\n');
      const figs = [...bal.map(balanceText), ...sps.map(sp => `${spentText(sp)}/${spentPer(sp)}`)];
      bals.push(`<span class="lbal" title="${esc(left)}"><span class="ln">${esc(who)}</span><span class="lp">${esc(figs.join(` ${GL.dot} `))}</span></span>`);
    }
  }
  if (bals.length) html += `<span class="lbals">${bals.join('')}</span>`;
  el.innerHTML = html || '<span class="lmini empty">Usage appears after a reply</span>';
  fitLimits();
  if (!fitLimits.ro && window.ResizeObserver) (fitLimits.ro = new ResizeObserver(fitLimits)).observe(el);
  el.title = ''; el.removeAttribute('data-tip'); // each tile carries its own
  $('.limwrap').hidden = CFG.showLimits === false;
  if (menuOpen('limitsPop')) renderLimitsPop();
}
function renderLimitsPop() {
  const list = usageList();
  let html = '';
  if (!list.length) html += `<div class="lh"><span>Usage</span><span></span></div><div class="note">Appears after your next reply.</div>`;
  for (const u of list) {
    html += `<div class="lh"><span>${esc(u.name)}</span><span>${u.at ? 'updated ' + ago(u.at) + (ago(u.at) === 'now' ? '' : ' ago') : ''}</span></div>`;
    for (const w of u.limits) html += isSpent(w) ? `<div class="lim" title="${w.account ? 'Whole account' : `Counted from your chats${w.amount > 0 ? ', API prices' : ''}`}"><span class="ln">${esc(spentWhat(w))}</span><span class="lp">${esc(spentText(w))}${w.amount > 0 && w.tokens ? ` ${GL.dot} ${esc(fmtK(Math.round(w.tokens)))} tok` : ''}</span></div>`
      : isBalance(w) ? `<div class="lim"><span class="ln">${esc(w.label || 'Balance')} left</span><span class="lp">${esc(balanceText(w))}</span></div>` : limitRow(w, u.plan ? (w.usdPerPercent ? `${GL.approx}${money(w.usdPerPercent)} per 1%` : 'Calibrating') : '');
    if (u.plan) html += `<div class="lcal">${u.limits.map(w => `<div><span>${esc(w.label)}</span><span>${w.usdPerPercent ? `${GL.approx}${money(w.usdPerPercent)} per 1%` : 'calibrating'}</span></div>`).join('')}</div>`;
  }
  $('#limitsPop').innerHTML = html;
}
// Lifetime usage (GET /api/stats): spend, tokens, replies, turns, every model, plan percent.
const bigNum = n => n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n || 0));
const usd2 = n => '$' + (n >= 100 ? Math.round(n).toLocaleString() : (n || 0).toFixed(2));
// A day key ('2026-06-03') as text: 'Wed 3 Jun 2026'; without the weekday and/or the year on request.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// A time (ms or ISO text) as its local day, the same way.
const dateText = t => { const d = new Date(t); return isNaN(d) ? '?' : dayText(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, { weekday: false }); };
function dayText(key, { weekday = true, year = true } = {}) {
  const x = /^(\d{4})-(\d\d)-(\d\d)$/.exec(key || ''); if (!x) return key || '';
  const wd = WEEKDAYS[new Date(+x[1], +x[2] - 1, +x[3]).getDay()];
  return `${weekday ? wd + ' ' : ''}${+x[3]} ${MONTHS[+x[2] - 1]}${year ? ' ' + x[1] : ''}`;
}
async function openStats(refresh, quiet) {
  closeMenus();
  $('#detailsTitle').textContent = 'Stats';
  const body = $('#detailsBody');
  if (!refresh) body.innerHTML = '<div class="note" style="padding-top:12px">Loading...</div>';
  $('#detailsModal').classList.add('on');
  let st; try { st = await getJSON('/api/stats' + (refresh && !quiet ? '?refresh' : '')); } catch (e) { body.innerHTML = `<div class="note" style="padding-top:12px">${esc(e.message || 'Could not load')}</div>`; return; }
  const t = st.total, hrs = st.seconds / 3600;
  const tile = (k, v, sub) => `<div class="sttile"><span class="stv">${esc(v)}</span><span class="stk">${esc(k)}</span>${sub ? `<span class="sts">${esc(sub)}</span>` : ''}</div>`;
  const hit = t.input + t.cacheRead + t.cacheWrite ? Math.round(100 * t.cacheRead / (t.input + t.cacheRead + t.cacheWrite)) : 0;
  const cn = st.counting || {}, es = st.estimated;
  let html = cn.busy ? `<section class="stcount"><div class="stcbar"><span style="width:${cn.total ? Math.max(3, Math.round(100 * cn.done / cn.total)) : 3}%"></span></div><div class="note">${spinHtml()} Counting ${cn.what === 'other folders' ? 'the chats of other user folders' : 'chats'}${cn.total ? `: ${cn.done.toLocaleString()} of ${cn.total.toLocaleString()}` : ''}. The figures below fill in as it goes.</div></section>` : '';
  html += `<section><div class="sttiles">
    ${tile('Spend', usd2(t.usd), t.replies ? `${money(t.usd / t.replies)} a reply` : '')}
    ${tile('Tokens', bigNum(t.tokens), `${bigNum(t.output)} written`)}
    ${tile('Replies', t.replies.toLocaleString(), `${st.chats.toLocaleString()} chats`)}
    ${tile('Turns', st.turns.toLocaleString(), st.seconds ? `${hrs >= 10 ? Math.round(hrs) : hrs.toFixed(1)}h of work` : '')}
    ${tile('Read from cache', hit + '%', `${bigNum(t.cacheRead)} of the input`)}
    ${tile('Days in use', String(st.activeDays), st.busiest ? `most: ${usd2(st.busiest.usd)} on ${dayText(st.busiest.day, { weekday: false, year: false })}` : '')}
  </div><div class="note">Spend is at API prices. On a plan it is what the same use would have cost, not what you paid. Counted from the chats on this computer; turns and time since ${dateText(st.since)}.${es ? ` ${GL.approx}${usd2(es.usd)} and ${bigNum(es.tokens)} tokens of this are estimated: ${es.days} days from ${esc(dayText(es.from, { weekday: false }))} to ${esc(dayText(es.to, { weekday: false }))}, whose chats are no longer on disk, taken from Claude Code's own daily count (lighter bars).` : ''}</div></section>`;
  // Every day from the first one with use to today, days without use included, as bars (by spend,
  // or by tokens when nothing is priced) that scroll sideways, and as a table.
  const dayKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const bars = (points, unit) => { // points: [{ day, v, tip }]
    if (!points.length) return '';
    const by = new Map(points.map(x => [x.day, x])), max = Math.max(...points.map(x => x.v), 0.000001), out = [];
    const end = new Date(points[points.length - 1].day + 'T12:00:00');
    for (const d = new Date(points[0].day + 'T12:00:00'); d <= end && out.length < 5000; d.setDate(d.getDate() + 1)) {
      const k = dayKey(d), x = by.get(k);
      // The whole column takes the pointer, so a day with a low bar or none is as easy to hit.
      const mo = d.getDate() === 1 || !out.length ? MONTHS[d.getMonth()] + (d.getMonth() === 0 || !out.length ? ' ' + d.getFullYear() : '') : '';
      out.push(`<i class="${x && x.v ? '' : 'none'}${x && x.est ? ' est' : ''}${d.getDate() === 1 ? ' mo' : ''}"${mo ? ` data-mo="${mo}"` : ''} title="${esc(x ? x.tip : `${dayText(k)}\nNothing`)}"><b style="height:${x && x.v ? Math.max(3, Math.round(100 * x.v / max)) : 0}%"></b></i>`);
    }
    return `<div class="stdays" data-stdays>${out.join('')}</div><div class="note">${esc(dayText(points[0].day, { weekday: false }))} to ${esc(dayText(points[points.length - 1].day, { weekday: false }))}, by ${unit}. Point at a day for its figures.</div>`;
  };
  if (st.days.length) {
    const priced = t.usd > 0;
    const tip = d => `${dayText(d.day)}\n${d.est ? GL.approx : ''}${usd2(d.usd)}, ${d.est ? GL.approx : ''}${bigNum(d.tokens)} tokens, ${d.est ? `${(d.messages || 0).toLocaleString()} messages` : `${d.replies.toLocaleString()} replies`}`
      + (d.est ? `\n${d.spread ? 'Estimated: the CLI kept only a message count for this day, so it has its share of the all-time tokens, by messages' : 'Estimated from the CLI\'s own count of the day'}` : '')
      + d.models.slice(0, 6).map(m => `\n${m.model}: ${m.usd ? (m.est ? GL.approx : '') + usd2(m.usd) + ', ' : ''}${bigNum(m.tokens)} tokens${m.est ? '' : `, ${m.replies.toLocaleString()} replies`}`).join('');
    html += `<section><h4>Per day <span>${st.activeDays} day${st.activeDays > 1 ? 's' : ''} with use</span></h4>${bars(st.days.map(d => ({ day: d.day, est: d.est, v: (priced ? d.usd : d.tokens) || (d.est ? 1e-9 : 0), tip: tip(d) })), priced ? 'spend' : 'tokens')}
      <details class="stall"><summary>Every day</summary><div class="stscroll"><table class="sttable"><thead><tr><th>Day</th><th>Spend</th><th>Replies</th><th>Input</th><th>Cached</th><th>Output</th></tr></thead><tbody>${[...st.days].reverse().map(d => `<tr title="${esc(tip(d))}"><td><span class="stm">${esc(dayText(d.day))}</span><span class="stp">${esc(d.models.slice(0, 2).map(m => m.model).join(', '))}${d.models.length > 2 ? ` +${d.models.length - 2}` : ''}</span></td><td>${d.est ? GL.approx : ''}${usd2(d.usd)}</td><td>${d.est ? '' : d.replies.toLocaleString()}</td><td>${bigNum(d.input + d.cacheWrite)}</td><td>${bigNum(d.cacheRead)}</td><td>${bigNum(d.output)}</td></tr>`).join('')}</tbody></table></div></details></section>`;
  }
  const table = (rows, first) => `<table class="sttable"><thead><tr><th>${first}</th><th>Spend</th><th>Replies</th><th>Input</th><th>Cached</th><th>Output</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
  const cells = r => `<td>${usd2(r.usd)}<span class="stshare"><span style="width:${t.usd ? Math.round(100 * r.usd / t.usd) : 0}%"></span></span></td><td>${r.replies.toLocaleString()}</td><td>${bigNum(r.input + r.cacheWrite)}</td><td>${bigNum(r.cacheRead)}</td><td>${bigNum(r.output)}</td>`;
  if (st.models.length) html += `<section><h4>Models</h4>${table(st.models.map(m => `<tr title="${esc(`${m.model}\nFirst use ${dayText(m.first, { weekday: false })}, last ${dayText(m.last, { weekday: false })}`)}"><td><span class="stm">${esc(m.model)}</span><span class="stp">${esc(m.providerName)}</span></td>${cells(m)}</tr>`), 'Model')}</section>`;
  if (st.providers.length > 1) html += `<section><h4>Providers</h4>${table(st.providers.map(p => `<tr><td><span class="stm">${esc(p.name)}</span><span class="stp">${p.turns.toLocaleString()} turn${p.turns === 1 ? '' : 's'}</span></td>${cells(p)}</tr>`), 'Provider')}</section>`;
  if (st.limits.length) html += `<section><h4>Plan limits <span>percent used, added up over every window seen</span></h4>${st.limits.map(l => `<div class="stlim"><span>${esc(l.providerName)} ${GL.dot} ${esc(l.label)}</span><b>${Math.round(l.percent).toLocaleString()}%</b><span class="stp">over ${l.windows} window${l.windows > 1 ? 's' : ''}, ${Math.round(l.current)}% now</span></div>`).join('')}</section>`;
  // Where the figures come from: each provider's own record of its chats on this computer.
  const src = (APP?.providers || []).filter(p => p.enabled !== false).map(p => {
    const row = st.providers.find(x => x.id === p.id), priced = p.capabilities?.costs || (row && row.usd > 0);
    return `<div class="stlim"><span>${esc(p.displayName)}</span><b>${row ? row.replies.toLocaleString() + ' replies' : 'nothing yet'}</b><span class="stp">${esc(p.cliName ? `every ${p.cliName} chat kept on this computer, whichever app ran it${priced ? '' : '; tokens only, no prices'}` : 'chats made in Prompter')}</span></div>`;
  });
  // A CLI's own daily count (a provider's statsSource), which reaches back past the transcripts it has deleted since.
  for (const x of st.extra || []) {
    if (x.kind !== 'own-count' && x.kind !== 'claude-stats-cache') continue; // the second: a stats file from before 'own-count'
    const owner = st.providers.find(p => p.id === x.provider)?.name || APP?.providers.find(p => p.id === x.provider)?.displayName || 'The CLI';
    html += `<section><h4>${esc(owner)}'s own count <span>${esc(tilde(x.home))}${x.upTo ? `, up to ${esc(dayText(x.upTo, { weekday: false }))}` : ''}</span></h4><div class="sttiles">
      ${tile('First session', x.first ? dateText(x.first) : '?', '')}${tile('Sessions', x.sessions.toLocaleString(), '')}${tile('Messages', bigNum(x.messages), `${Object.keys(x.days).length} days`)}</div>
      <div class="note">Kept by the CLI itself (its <code>/stats</code>), and it goes back further than the chats that are still on disk. Its days from before the chats that are still on disk are in the chart and totals above, as estimates: per day it has the tokens per model and a message count, but no cost and no split, so those come from each model's all-time split at today's prices. The first weeks have message counts only: they share the tokens its all-time totals hold beyond the later days, by their message counts.</div></section>`;
  }
  const o = st.other || {};
  if (src.length || o.homes?.length) html += `<section><h4>Counted from <span>the providers' own chat records</span></h4>${src.join('')}
    ${o.homes?.length || o.enabled === false ? `<label class="stother"><input type="checkbox" id="statsOtherHomes" ${o.enabled !== false ? 'checked' : ''}><span>Also count the chats in other user folders on this computer${o.homes?.length ? `: ${o.homes.map(h => esc(h)).join(', ')}` : ''}${st.otherChats ? ` (${st.otherChats.toLocaleString()} chats counted)` : ''}</span></label>` : ''}
    </section>`;
  if (!st.models.length) html += `<section><div class="note">Nothing counted yet. Chats are counted as their turns end, and the ones from before in the background.</div></section>`;
  html += `<section><button class="pill" data-stats="refresh">Count again now</button></section>`;
  // Redrawn while a count runs: keep what was open and how far it was scrolled.
  const keep = { top: body.scrollTop, all: !!body.querySelector('.stall[open]') };
  body.innerHTML = html;
  if (keep.all) body.querySelector('.stall')?.setAttribute('open', '');
  body.scrollTop = keep.top;
  for (const el of body.querySelectorAll('[data-stdays]')) el.scrollLeft = el.scrollWidth; // newest in view
  clearTimeout(openStats.timer);
  watchCounting(cn.busy);
  if (o.busy || cn.busy) openStats.timer = setTimeout(() => { if ($('#detailsModal').classList.contains('on') && $('#detailsTitle').textContent === 'Stats') openStats(true, true); }, 4000);
}
// ---------- instant tooltips ----------
// In the lists and the stats (TIP_SCOPE) the browser's own tooltip, slow and small, is replaced by
// one that shows at once: the title of what the pointer is on is taken over (data-tip) and drawn
// beside it. The first line is the heading. Rows in the sidebar get it to their right, so it
// never covers the list; anything else gets it above (or below when there is no room).
const TIP_SCOPE = '#list, #gitRepoList, #sidefoot, #detailsBody .stdays, #detailsBody .sttable, #detailsBody .sttiles';
const tipEl = document.createElement('div'); tipEl.id = 'tip'; tipEl.setAttribute('role', 'tooltip'); document.body.appendChild(tipEl);
let tipFor = null;
function hideTip() { tipFor = null; tipEl.classList.remove('on'); }
function showTip(el) {
  const text = el.dataset.tip; if (!text) return hideTip();
  tipFor = el;
  const [head, ...rest] = text.split('\n');
  tipEl.innerHTML = `<b>${esc(head)}</b>${rest.length ? `<span>${esc(rest.join('\n'))}</span>` : ''}`;
  tipEl.classList.add('on');
  const r = el.getBoundingClientRect(), w = tipEl.offsetWidth, h = tipEl.offsetHeight, pad = 8, side = el.closest('#side');
  let x, y;
  if (side && !el.closest('#sidefoot')) { x = side.getBoundingClientRect().right + 6; y = r.top + r.height / 2 - Math.min(h / 2, 14); }
  else { x = r.left + r.width / 2 - w / 2; y = r.top - h - 6; if (y < pad) y = r.bottom + 6; }
  tipEl.style.left = Math.round(Math.max(pad, Math.min(x, innerWidth - w - pad))) + 'px';
  tipEl.style.top = Math.round(Math.max(pad, Math.min(y, innerHeight - h - pad))) + 'px';
}
document.addEventListener('mouseover', e => {
  const scope = e.target.closest?.(TIP_SCOPE); if (!scope) return hideTip();
  const el = e.target.closest('[title], [data-tip]'); if (!el || !scope.contains(el)) return hideTip();
  if (el.hasAttribute('title')) { const t = el.getAttribute('title'); el.removeAttribute('title'); if (t) el.dataset.tip = t; else delete el.dataset.tip; }
  if (el !== tipFor || !tipEl.classList.contains('on')) showTip(el);
});
// Typing does not hide it: the mouse can rest on a row while you write. Escape does.
for (const ev of ['mousedown', 'wheel', 'dragstart']) addEventListener(ev, hideTip, { capture: true, passive: true });
addEventListener('blur', e => { if (e.target === window) hideTip(); }, { capture: true }); // the window's own, not a field's
addEventListener('keydown', e => { if (e.key === 'Escape') hideTip(); }, { capture: true, passive: true });
document.addEventListener('mouseleave', hideTip);

// The Stats button shows when a count runs (after start-up, or one asked for): checked now and
// then, and every few seconds while one runs.
function watchCounting(busy) {
  $('#statsBtn')?.classList.toggle('counting', !!busy);
  clearTimeout(watchCounting.timer);
  watchCounting.timer = setTimeout(async () => { let c = null; try { c = await getJSON('/api/stats?counting'); } catch {} watchCounting(c?.busy); }, busy ? 4000 : 60000);
  watchCounting.busy = !!busy;
}
setTimeout(() => watchCounting(false), 0); setTimeout(async () => { try { watchCounting((await getJSON('/api/stats?counting')).busy); } catch {} }, 25000);
document.addEventListener('change', async e => { if (e.target.id !== 'statsOtherHomes') return; try { S.prefs = await postJSON('/api/prefs', { statsOtherHomes: e.target.checked }); } catch {} setTimeout(() => openStats(true, true), 300); });
document.addEventListener('click', e => { const b = e.target.closest('[data-stats]'); if (b) { e.preventDefault(); openStats(b.dataset.stats === 'refresh'); } });
function renderAccount() {
  const a = S.auth?.json;
  const pv = PROV(), hasAuth = !!pv.capabilities.auth;
  const email = !hasAuth ? pv.displayName : a?.email || (a?.loggedIn ? `Signed in to ${pv.displayName}` : S.auth ? 'Not signed in' : '...');
  const sub = [S.catalog?.subscriptionType, a?.authMethod].filter(Boolean).join(` ${GL.dot} `);
  // One button: accounts, sign-in and plan usage live in Settings > Providers, per provider.
  $('#account').innerHTML = `<button class="iconbtn${watchCounting.busy ? ' counting' : ''}" id="statsBtn" data-stats title="Stats: lifetime spend, tokens, replies, models and plan use" aria-label="Stats"><svg class="i" viewBox="0 0 24 24"><path d="M5 20v-8M12 20V4M19 20v-11"/></svg></button><button class="iconbtn" id="acctSettings" title="${esc('Settings\n' + pv.displayName + (hasAuth ? ': ' + email : '') + (sub ? ` ${GL.dot} ` + sub : ''))}" aria-label="Settings">${icon('gear')}</button>`;
  $('#acctSettings').onclick = () => openSettings();
  renderSignin();
}
// A clear banner when the agent CLI is missing or not signed in. Sign in runs the CLI's own
// `auth login`, which opens the system browser; Prompter never sees the credentials.
function renderSignin() {
  let bar = $('#signinBar');
  if (!bar) { bar = document.createElement('div'); bar.id = 'signinBar'; bar.className = 'signinbar'; $('#hero').before(bar); }
  const a = S.auth?.json, text = S.auth?.text || '';
  const missing = !!S.auth && !a && /ENOENT|not found|no such file|could not find/i.test(text);
  const out = !!S.auth && !missing && (!a || a.loggedIn === false);
  bar.hidden = !(missing || out);
  document.body.classList.toggle('signedout', out || missing);
  if (bar.hidden) { bar.innerHTML = ''; return; }
  // How this computer would install it (src/server/install.js), asked once the CLI turns out to be missing.
  const pid = PROV().id, how = missing ? S.installInfo[pid] : null;
  if (missing && how === undefined) { S.installInfo[pid] = null; getJSON(`/api/install/${pid}`).then(i => { S.installInfo[pid] = i; renderSignin(); }).catch(() => {}); }
  const canInstall = !!(how && how.methods.length);
  bar.innerHTML = missing
    ? `${icon('terminal')}<span class="t"><b>${esc(PROV().displayName)} is not installed.</b> ${canInstall ? `Install it here, or set its path in Settings ${GL.dot} Providers.` : `Install the CLI, or set its path in Settings ${GL.dot} Providers.`}</span>${canInstall ? `<button class="pill primary" id="installBtn" title="${esc('Runs in a terminal you can watch:\n' + how.methods[0].command)}">${icon('download')}Install</button>` : how && how.url ? `<a class="pill" href="${esc(how.url)}" target="_blank" rel="noopener">Install guide</a>` : ''}`
    : `${icon('login')}<span class="t"><b>You are not signed in.</b> Sign in to start a session. Your browser opens to finish.</span><button class="pill primary" id="signinBtn">${icon('login')}Sign in</button>`;
  const b = $('#signinBtn');
  if (b) b.onclick = () => openTerminal({ kind: 'login', label: `Sign in to ${PROV().displayName} (finish in your browser)` });
  const ib = $('#installBtn');
  if (ib) ib.onclick = () => installTool(pid);
}
// Install a command-line tool in the Terminal view (the command comes from the back end's own
// list, src/server/install.js), then carry on with what it needs next: signing in, for an agent CLI.
function installTool(tool, method, { then } = {}) {
  $('#setModal').classList.remove('on');
  return openTerminal({ kind: 'install', install: { tool, method: method || null }, onExit: code => afterInstall(tool, code, then) });
}
async function afterInstall(tool, code, then) {
  delete S.installInfo[tool];
  if (window.ProvidersUI) ProvidersUI.forget(tool);
  if (code) { toast('The install did not finish. The terminal shows why.'); if (then) then(false); return; }
  // A provider says itself whether its CLI is there now (and signed in); other tools are looked up by name.
  const st = await getJSON(`/api/providers/${tool}/status?refresh`).catch(() => null);
  const info = (st && st.install) || await getJSON(`/api/install/${tool}`).catch(() => null);
  const name = (info && info.label) || tool;
  if (then) then(!!(info && info.installed));
  if (!info || !info.installed) { toast(`${name} was installed, but Prompter can't find it yet. Restart Prompter, or set its path in Settings.`); return; }
  if (st && st.auth && !(st.auth.json && st.auth.json.loggedIn !== false)) {
    if (await confirmDialog({ title: `Sign in to ${name}?`, body: `${name} is installed. Signing in runs its own sign-in in a terminal and opens your browser to finish.`, ok: 'Sign in' })) ProvidersUI.auth(tool, 'login');
    return;
  }
  toast(`${name} is installed.${info.after ? ' ' + info.after.replace(/`/g, '') : ''}`);
}
// Signing in in another terminal or browser tab is picked up when the window is focused again.
{ let last = 0; addEventListener('focus', () => { if (S.auth && PROV().capabilities.auth && !S.auth.json?.loggedIn && Date.now() - last > 5000) { last = Date.now(); loadAuth(); } }); }
function setCollapsed(c) {
  if (innerWidth <= 760) { document.body.classList.toggle('sideopen', !c); return; }
  document.body.classList.toggle('collapsed', c); if (!S.viewSide) { CFG.collapsed = c; saveCfg(); } sideBtnTitle();
  requestAnimationFrame(() => S.doFit && S.doFit());
}
// In a session's Code and Git views (alone or beside the chat) the session list is hidden: the
// window is that session's. It comes back with the chat alone. Showing it there (Ctrl+B, the
// views' sidebar buttons) lasts until the view is left and does not change the saved setting.
// The window's own views (the eye button) keep it: their list is in it. git.js and workspace.js call this.
function syncViewSide() {
  const b = document.body, on = (b.classList.contains('gitmode') || b.classList.contains('codemode')) && !b.classList.contains('gview');
  if (on === !!S.viewSide) return;
  S.viewSide = on;
  if (innerWidth > 760) b.classList.toggle('collapsed', on || !!CFG.collapsed); else if (on) b.classList.remove('sideopen');
  sideBtnTitle(); requestAnimationFrame(() => S.doFit && S.doFit());
}
// One button, in the top left corner of the chat, hides and shows the sidebar. While the sidebar
// is shown it stays out of sight until the pointer is within 10px of where it is.
const sideBtnTitle = () => { $('#expandBtn').title = `${document.body.classList.contains('collapsed') || (innerWidth <= 760 && !document.body.classList.contains('sideopen')) ? 'Show' : 'Hide'} sidebar (Ctrl+B)`; };
addEventListener('mousemove', e => {
  const b = $('#expandBtn'), r = b.getBoundingClientRect(); if (!r.width) return;
  b.classList.toggle('near', e.clientX >= r.left - 10 && e.clientX <= r.right + 10 && e.clientY >= r.top - 10 && e.clientY <= r.bottom + 10);
}, { passive: true });
document.addEventListener('mouseleave', () => $('#expandBtn').classList.remove('near'));
// The x in a search field: there while the field has text, and empties it.
document.addEventListener('input', e => { const box = e.target.closest?.('.search'); if (box) box.classList.toggle('filled', !!e.target.value); });
document.addEventListener('click', e => {
  const x = e.target.closest('.search .sclear'); if (!x) return;
  const inp = x.parentElement.querySelector('input'); inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.focus();
});
// The sidebar's search is a button until it is used: then the field takes the whole row, until a
// result is picked or the search is left (Escape, its x, or leaving the empty field).
function setSearching(on) {
  const inp = $('#search');
  if (on === $('.sidetop').classList.contains('searching')) { if (on) inp.focus(); return; }
  $('.sidetop').classList.toggle('searching', on); document.body.classList.toggle('sidesearch', on);
  if (on) { if (document.body.classList.contains('collapsed')) setCollapsed(false); inp.focus(); }
  else { inp.blur(); if (inp.value) { inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); } }
}
$('#searchBtn').onclick = () => setSearching(true);
$('.sidetop .sclear').onclick = e => { e.stopPropagation(); setSearching(false); };
$('#search').addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setSearching(false); }
  else if (e.key === 'Enter') { const first = $('#list .item[data-id]'); if (first) { e.preventDefault(); first.click(); } }
});
$('#search').addEventListener('blur', () => setTimeout(() => { if (!$('#search').value && document.activeElement !== $('#search')) setSearching(false); }, 120));
$('#list').addEventListener('click', e => { if (e.target.closest('.item[data-id]') && !e.target.closest('.more') && !(e.ctrlKey || e.metaKey || e.shiftKey)) setSearching(false); });
$('#expandBtn').onclick = () => setCollapsed(innerWidth <= 760 ? false : !document.body.classList.contains('collapsed'));
if (CFG.collapsed && innerWidth > 760) document.body.classList.add('collapsed');
sideBtnTitle();
document.body.classList.toggle('hidethinking', CFG.showThinking === false);

// ============================================================ thread rendering
marked.setOptions({ gfm: true, breaks: false });
// Code blocks: highlighted (language given or detected), line numbers, wrap toggle, copy,
// and long blocks folded behind "Show all N lines".
const FOLD_LINES = 24;
// Data the context menus need that the rendered DOM loses: Markdown source of .md blocks, code
// block source/language, tool input/output, and per-message ids (uuid, message id, usage).
const MDSRC = new WeakMap(), CODE = new WeakMap(), TOOL = new WeakMap(), META = new WeakMap();
// ---------- "Run in terminal" for commands in replies ----------
// Shell code blocks get a Run button: the command is typed into a terminal in the chat's folder
// (the pane opens), a status line under the block follows it live, and once the shell is back
// at its prompt the agent gets the command and its output as your next message (queued while
// a reply runs). "Don't tell" on the status line skips that.
const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'console', 'shellsession', 'fish', 'powershell', 'ps1', 'pwsh', 'cmd', 'bat']);
// Programs a command line commonly starts with, for blocks the agent did not mark as shell.
const CMD_WORDS = new Set(('sudo doas env sh bash zsh fish dash pwsh powershell cmd npm npx pnpm yarn bun deno node python python3 py pip pip3 pipx uv ruby gem perl php java javac mvn gradle go cargo rustc rustup dotnet make cmake ninja gcc g++ clang '
  + 'git gh docker podman kubectl helm terraform ansible systemctl journalctl service apt apt-get dnf yum pacman zypper brew winget choco scoop snap flatpak cd ls ll dir cat less head tail grep rg find fd sed awk sort uniq wc cut tr xargs tee echo printf '
  + 'touch mkdir rmdir rm mv cp ln chmod chown tar zip unzip gzip gunzip curl wget ssh scp rsync ping dig nslookup ip ifconfig netstat ss lsof ps top htop kill killall pkill df du free mount umount lsblk which whereis type export source set unset alias '
  + 'code open xdg-open start explorer claude codex gemini ollama prompter xrandr nvidia-smi nvidia-settings modprobe dmesg uname hostname whoami id date sleep watch time timeout nohup crontab openssl base64 jq yq sqlite3 psql mysql redis-cli ffmpeg').split(' '));
// One line that reads as a command: a "$ " prompt, a known program, a script path, or VAR=value before one.
function commandLine(line) {
  let l = line.trim();
  if (!l || l.startsWith('#')) return null; // blank lines and comments say nothing either way
  if (/^[$>]\s+\S/.test(l)) return true;
  l = l.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '');
  const first = l.split(/\s+/)[0];
  // ./run.sh, /usr/bin/x, ~/bin/x, C:\x.exe: a path that is run, not one that is listed or quoted in an error ("/x/y.js", "/bin/x: not found").
  if (/^((\.{1,2}|~)?[\\/]|[A-Za-z]:\\)\S*[^\s:,;]$/.test(first)) return l.split(/\s+/).length > 1 || first.startsWith('./') || /\.(sh|bash|zsh|py|rb|pl|ps1|cmd|bat|exe|run|AppImage)$/i.test(first) || !/\.[A-Za-z0-9]{1,5}$/.test(first);
  return CMD_WORDS.has(first.toLowerCase().replace(/\.exe$/, ''));
}
// `tagged` is the language the agent wrote on the block (not one guessed from its text). A block
// marked as shell is runnable. An unmarked or "text" block is when every line of it reads as a
// command; one whose lines merely could be (a first word followed by arguments) needs the text
// before it to say so ("run this in a terminal").
function runnable(tagged, src, before = '') {
  if (!window.Panes || !src.trim() || src.length > 4000) return false;
  const lang = String(tagged || '').toLowerCase();
  if (SHELL_LANGS.has(lang)) return true;
  if (lang && !['text', 'txt', 'plaintext', 'plain', 'terminal', 'command'].includes(lang)) return false;
  const lines = src.split('\n').map(commandLine).filter(v => v !== null);
  if (!lines.length || lines.length > 8) return false;
  if (lines.every(Boolean)) return true;
  const cue = /\b(run|running|execute|terminal|shell|command line|command prompt|powershell)\b/i.test(before.slice(-300));
  return cue && lines.length <= 3 && src.split('\n').filter(l => l.trim()).every(l => /^\s*[\w.~\/\\$-][^\s]*(\s|$)/.test(l) && !/[.:;,]$/.test(l.trim()) && l.trim().split(/\s+/).length <= 20 && !/^[A-Z][a-z]+ [a-z]+ [a-z]+/.test(l.trim()));
}
const SHELL_NAMES = /(^|[\\/])(bash|zsh|fish|sh|dash|ksh|tcsh|csh|pwsh|powershell|cmd)(\.exe)?$/i;
// A command written inline in the text (`sudo fstrim -v /mnt/e`) gets a small Run button after it
// when it reads as one: a known program with arguments, or any command line the text before it
// says to run. A lone word or path (`/mnt/e`, `git`) does not.
function inlineRunnable(code) {
  if (!window.Panes || code.closest('pre, a, h1, h2, h3, h4, h5, h6')) return false;
  const src = code.textContent.trim();
  if (!src || src.length > 300 || src.includes('\n') || commandLine(src) !== true) return false;
  if (src.replace(/^\$\s+/, '').split(/\s+/).length >= 2) return true;
  let before = '', n = code.previousSibling;
  while (n && before.length < 60) { before = n.textContent + before; n = n.previousSibling; }
  return /\b(run|execute|type|enter)\b[^.]{0,20}$/i.test(before);
}
function enhanceInlineCode(code) {
  if (!inlineRunnable(code)) return;
  const b = document.createElement('button');
  b.className = 'irun'; b.title = "Run in a terminal in this chat's folder; the agent is told when it finishes";
  b.innerHTML = icon('play');
  b.onclick = e => { e.stopPropagation(); runInTerminal(code, code.textContent, true); };
  code.after(b);
}
const RUNROW = new WeakMap(); // inline command -> its status line
async function runInTerminal(pre, src, inline = false) {
  const cmd = src.replace(/^\s*\$\s+/gm, '').trim(); // "$ cmd" prompts copied from docs
  const sid = S.current, body = { ...settingsBody(), cwd: S.cwd };
  let row = inline ? RUNROW.get(pre) : pre.nextElementSibling?.classList.contains('termrun') ? pre.nextElementSibling : null;
  if (!row?.isConnected) {
    row = document.createElement('div'); row.className = 'termrun';
    if (!inline) pre.after(row);
    else {
      // Under the line the command is in: inside a list item or cell, after a paragraph.
      RUNROW.set(pre, row);
      const blk = pre.closest('li, td, th, p, blockquote');
      if (!blk) pre.after(row); else if (/^(LI|TD|TH)$/.test(blk.tagName)) blk.appendChild(row); else blk.after(row);
    }
  }
  const st = { notify: true, done: false };
  const draw = (state, line) => {
    row.className = 'termrun ' + state + (inline ? ' inline' : '');
    row.innerHTML = `<span class="tr-dot"></span><span class="tr-line">${esc(line || '')}</span><span class="sp"></span>`
      + (state === 'running' && sid ? `<button class="linkbtn" data-tr="mute">${st.notify ? "Don't tell the agent" : 'Tell the agent when done'}</button>` : '')
      + `<button class="tr-open" data-tr="open" title="Show this terminal">${icon('terminal')}</button>`;
  };
  const dockWasOpen = window.Panes.dock.isOpen();
  let tab, bracketed;
  try { ({ tab, bracketed } = await window.Panes.dock.readyShell(S.cwd)); } catch (e) { toast(e.message); return; }
  if (!tab?.termId) { draw('failed', "Couldn't start a terminal"); return; }
  row.onclick = e => {
    const b = e.target.closest('[data-tr]'); if (!b) return;
    if (b.dataset.tr === 'open') window.Panes.dock.focusTerm(tab.termId);
    if (b.dataset.tr === 'mute') { st.notify = !st.notify; draw('running', row.querySelector('.tr-line')?.textContent); }
  };
  // A shell that takes a paste as one piece gets the whole command. Any other gets it a line at a
  // time, each once the one before has ended: lines sent ahead would be read by whatever the
  // first one runs (a password prompt would take the next command as the password).
  const parts = bracketed || !cmd.includes('\n') ? [cmd] : cmd.split('\n').map(l => l.trimEnd()).filter(l => l.trim());
  // What you type while it runs is never passed on: a line typed at a password prompt, and any
  // line typed at all that then shows up in the output (a terminal that echoed it), is cut out.
  const typed = []; let cur = '', atSecretPrompt = false;
  const SECRET_PROMPT = /(pass(word|phrase|code)?|pin|secret|token|otp|verification code)[^\n]{0,40}:\s*$/i;
  const keys = tab.xterm.onData(d => {
    if (d.length > 64 || d.includes('\x1b')) return; // a paste or a key sequence, not typing
    for (const ch of d) {
      if (ch === '\r' || ch === '\n') { if (cur) typed.push({ text: cur, secret: atSecretPrompt }); cur = ''; }
      else if (ch === '\x7f' || ch === '\b') cur = cur.slice(0, -1);
      else if (ch === '\x15' || ch === '\x03') cur = '';
      else if (ch >= ' ') cur += ch;
    }
  });
  let since = 0; try { since = (await getJSON(`/api/term/${tab.termId}/info`)).written || 0; } catch {}
  draw('running', 'Running in the terminal...');
  let last = '', failed = null;
  for (const part of parts) {
    try { await window.Panes.dock.sendText(part, { enter: true, cwd: S.cwd }); } catch (e) { failed = e.message; break; }
    const t0 = Date.now(); let busySeen = false, idle = 0, ended = false;
    while (!ended) {
      await new Promise(r => setTimeout(r, 400));
      let o; try { o = await getJSON(`/api/term/${tab.termId}/output?since=${since}`); } catch { failed = 'The terminal was closed'; break; }
      const lines = o.text.split('\n').map(l => l.trimEnd()).filter(Boolean);
      // Skip the echoed command line itself; show the newest output line (prompts like "Password:").
      const out = lines.filter(l => !l.endsWith(part.split('\n')[0].slice(-40)));
      last = out[out.length - 1] || last;
      atSecretPrompt = SECRET_PROMPT.test(last);
      if (!o.alive) { ended = true; st.done = true; break; }
      const atShell = !o.process || SHELL_NAMES.test(o.process);
      if (!atShell) busySeen = true;
      // Finished: back at the shell (after running something, or after a short command that never showed).
      idle = atShell && (busySeen || Date.now() - t0 > 1500) ? idle + 1 : 0;
      if (idle >= 2) ended = true;
      // A password prompt's line is shown as it is; what you type there is not output.
      else draw('running', last || 'Running in the terminal...');
    }
    if (failed || st.done) break;
  }
  keys.dispose();
  if (failed) { draw('failed', failed); return; }
  let o = { text: '' }; try { o = await getJSON(`/api/term/${tab.termId}/output?since=${since}`); } catch {}
  // Just what the command printed: not the echoed command line, not the shell prompt after it.
  let outLines = o.text.split('\n').map(l => l.trimEnd());
  while (outLines.length && !outLines[0].trim()) outLines.shift();
  // The echoed command sits on the prompt line ("user@host:~$ cmd"), within the first few lines.
  { const echo = parts[0].split('\n')[0].slice(-40); const at = outLines.slice(0, 4).findIndex(l => l.includes(echo)); if (at >= 0) outLines.splice(0, at + 1); }
  while (outLines.length && !outLines[outLines.length - 1].trim()) outLines.pop();
  if (outLines.length && /[$#%>]\s*$/.test(outLines[outLines.length - 1]) && outLines[outLines.length - 1].length < 200) outLines.pop();
  // Typed input: a secret is removed wherever it stands; other typed lines where they are a line of their own.
  const secrets = [...new Set(typed.filter(t => t.secret).map(t => t.text))], typedLines = new Set(typed.map(t => t.text.trim()).filter(Boolean));
  let hidden = 0;
  outLines = outLines.filter(l => { if (typedLines.has(l.trim())) { hidden++; return false; } return true; })
    .map(l => { for (const s of secrets) if (s.length >= 4 && l.includes(s)) { l = l.split(s).join('[hidden]'); hidden++; } return l; });
  const output = outLines.join('\n').trim();
  const tail = output.split('\n').slice(-60).join('\n');
  draw('done', (st.notify && sid ? 'Finished: output sent to the agent' : 'Finished') + (hidden ? ' (what you typed was left out)' : ''));
  // The terminal pane opened for this command: put it away again now that it is done. One that
  // was open already stays, and so does one showing another tab by now.
  if (!dockWasOpen && window.Panes.dock.active()?.termId === tab.termId) window.Panes.dock.hide();
  if (!st.notify || !sid) return;
  const text = `I ran this in the terminal:\n\`\`\`\n${cmd}\n\`\`\`\nTerminal output${output.split('\n').length > 60 ? ' (last 60 lines)' : ''}:\n\`\`\`\n${tail || '(no output)'}\n\`\`\``;
  try {
    const r = await postJSON(`/api/queue/${sid}`, { ...body, text });
    if (S.current === sid) { S.queueItems = r.items; if (r.started) followRun(r.started); else renderQueue(); }
  } catch (e) { toast("Couldn't send the result to the agent: " + e.message); }
}
function enhanceCode(code) {
  const pre = code.parentElement;
  const src = code.textContent.replace(/\n$/, '');
  let lang = (code.className.match(/language-(\S+)/) || [])[1] || '';
  const tagged = lang; // what the agent wrote, before a language is guessed from the text
  try {
    if (lang && hljs.getLanguage(lang)) code.innerHTML = hljs.highlight(src, { language: lang }).value;
    else if (src.length < 6000) { const r = hljs.highlightAuto(src); if (r.relevance > 4) { code.innerHTML = r.value; lang = lang || r.language || ''; } }
  } catch {}
  const n = src.split('\n').length;
  CODE.set(pre, { src, lang });
  pre.classList.add('codeblock');
  pre.tabIndex = 0;
  const bar = document.createElement('div'); bar.className = 'bar';
  bar.innerHTML = `<span class="lang">${esc(lang || 'text')}</span><span class="lines">${n} line${n > 1 ? 's' : ''}</span><span class="sp"></span>`
    + (runnable(tagged, src, pre.previousElementSibling?.textContent || '') ? `<button class="copy" data-run title="Run in a terminal in this chat's folder; the agent is told when it finishes">${icon('play')}<span>Run</span></button>` : '')
    + `<button class="copy" data-wrap title="Wrap long lines">Wrap</button><button class="copy" data-copy>${icon('copy')}<span>Copy</span></button>`;
  const rb = bar.querySelector('[data-run]'); if (rb) rb.onclick = e => { e.stopPropagation(); runInTerminal(pre, src); };
  bar.querySelector('[data-copy]').onclick = async e => {
    const b = e.currentTarget;
    try { await navigator.clipboard.writeText(src); } catch { prompt('Copy:', src); return; }
    b.querySelector('span').textContent = 'Copied'; b.classList.add('done');
    setTimeout(() => { b.querySelector('span').textContent = 'Copy'; b.classList.remove('done'); }, 1400);
  };
  bar.querySelector('[data-wrap]').onclick = e => { pre.classList.toggle('wrap'); e.currentTarget.classList.toggle('on'); };
  const body = document.createElement('div'); body.className = 'cbody';
  if (n > 1) {
    const g = document.createElement('div'); g.className = 'gutter';
    g.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n');
    body.appendChild(g);
  }
  pre.insertBefore(body, code); body.appendChild(code);
  pre.prepend(bar);
  if (n > FOLD_LINES) {
    pre.classList.add('folded');
    const more = document.createElement('button'); more.className = 'cmore';
    more.textContent = `Show all ${n} lines`;
    more.onclick = () => { const f = pre.classList.toggle('folded'); more.textContent = f ? `Show all ${n} lines` : 'Show less'; };
    pre.appendChild(more);
  }
}
function md(src) {
  const t = document.createElement('div'); t.className = 'md';
  MDSRC.set(t, String(src || ''));
  t.innerHTML = DOMPurify.sanitize(PLink.keepLocal(marked.parse(String(src || ''))));
  // A link to a local file is opened by the window (the click handler below); the rest are web links.
  t.querySelectorAll('a').forEach(a => { const l = PLink.localHref(a.getAttribute('href')); if (l) { a.classList.add('flink'); if (!a.title) a.title = l.path; } else { a.target = '_blank'; a.rel = 'noopener'; } });
  t.querySelectorAll('pre > code').forEach(enhanceCode);
  t.querySelectorAll(':not(pre) > code').forEach(enhanceInlineCode);
  return t;
}
// A reply's link to a file on this computer (helpers.js PLink) opens it, at its line when it names one.
document.addEventListener('click', e => {
  const a = e.button === 0 && e.target.closest ? e.target.closest('.md a[href]') : null, l = a ? PLink.localHref(a.getAttribute('href')) : null;
  if (!l) return;
  e.preventDefault();
  CMA.openPath(l.path, 'default', { line: l.line }).catch(err => toast((err && err.message) || 'Could not open the file'));
});
const rel = p => { if (!p) return ''; const c = S.cwd; return c && p.startsWith(c + '/') ? p.slice(c.length + 1) : p; };
// agent_run (the built-in MCP server): an agent of another provider, whose session is a subchat of this one.
const isAgentRun = name => /(^|__)agent_run$/.test(String(name || ''));
const provName = id => APP?.providers.find(p => p.id === id)?.displayName || id || 'Agent';
const fmtWait = s => { s = Math.max(0, Math.round(Number(s) || 0)); return s >= 60 ? `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}` : `${s} s`; };
function toolInfo(name, inp) {
  inp = inp || {};
  if (isAgentRun(name)) return { ic: 'bot', verb: `${provName(inp.provider)} agent${inp.model ? ` (${inp.model})` : ''}`, arg: inp.prompt };
  const short = name.startsWith('mcp__') ? name.split('__').slice(2).join('__') || name : name;
  switch (name) {
    case 'TerminalInput': return { ic: 'terminal', verb: inp.chars ? 'Sent input to' : 'Waited for', arg: 'terminal ' + inp.session };
    // Codex CLI: a wait (for an answer, a sub-agent, a command), and its steps about sub-agents.
    case 'Sleep': return { ic: 'clock', verb: 'Waited', arg: fmtWait(inp.seconds) };
    case 'wait_agent': return { ic: 'bot', verb: 'Waited for agents', arg: (inp.agents || []).join(', ') };
    case 'send_message': case 'followup_task': case 'send_input': return { ic: 'bot', verb: 'Messaged agent', arg: inp.target || (inp.agents || []).join(', ') || inp.prompt || '' };
    case 'close_agent': case 'interrupt_agent': case 'resume_agent': return { ic: 'bot', verb: name === 'close_agent' ? 'Closed agent' : name === 'resume_agent' ? 'Resumed agent' : 'Interrupted agent', arg: inp.target || (inp.agents || []).join(', ') || '' };
    case 'JavaScript': return { ic: 'terminal', verb: 'Ran JavaScript', arg: String(inp.script || '').split('\n').find(l => l.trim() && !l.trim().startsWith('//')) || '' };
    case 'Bash': return { ic: 'terminal', verb: 'Ran', arg: inp.description || String(inp.command || '').replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, '') };
    case 'Read': return { ic: 'file', verb: 'Read', arg: rel(inp.file_path) };
    case 'Edit': case 'MultiEdit': return { ic: 'edit', verb: 'Edited', arg: rel(inp.file_path) };
    case 'Write': return { ic: 'edit', verb: 'Wrote', arg: rel(inp.file_path) };
    case 'NotebookEdit': return { ic: 'edit', verb: 'Edited', arg: rel(inp.notebook_path) };
    case 'Grep': return { ic: 'search', verb: 'Searched', arg: inp.pattern + (inp.path ? '  in ' + rel(inp.path) : '') };
    case 'Glob': return { ic: 'search', verb: 'Found files', arg: inp.pattern };
    case 'LS': return { ic: 'folder', verb: 'Listed', arg: rel(inp.path) };
    // File changes reported as one patch (Codex CLI): the files it names, or the ones in the patch text.
    case 'apply_patch': {
      let files = Array.isArray(inp.changes) ? inp.changes.map(c => c && c.path).filter(Boolean) : [];
      if (!files.length && typeof inp.patch === 'string') files = [...inp.patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(m => m[1].trim());
      return { ic: 'edit', verb: files.length > 1 ? `Edited ${files.length} files` : 'Edited', arg: files.map(rel).join(', ') || inp.description || '' };
    }
    case 'WebFetch': return { ic: 'globe', verb: 'Fetched', arg: inp.url };
    case 'WebSearch': return { ic: 'globe', verb: 'Searched web', arg: inp.query };
    case 'TodoWrite': return { ic: 'list', verb: 'Updated todos', arg: '' };
    case 'ExitPlanMode': return { ic: 'list', verb: 'Plan', arg: String(inp.plan || '').replace(/^[#\s]+/, '').split('\n')[0] };
    case 'AskUserQuestion': { const qs = Array.isArray(inp.questions) ? inp.questions : []; return { ic: 'help', verb: qs.length > 1 ? `Asked ${qs.length} questions` : 'Asked', arg: qs.map(q => q?.header || q?.question || '').filter(Boolean).join(', ') }; }
    case 'Task': case 'Agent': return { ic: 'bot', verb: 'Agent', arg: inp.description || inp.subagent_type };
    case 'Skill': return { ic: 'spark', verb: 'Skill', arg: inp.skill || inp.name };
    case 'Workflow': { const m = wfMeta(inp); return { ic: 'bot', verb: inp.resumeFromRunId ? 'Resumed workflow' : 'Workflow', arg: [m.name, m.description].filter(Boolean).join(': ') }; }
    default: return { ic: name.startsWith('mcp__') ? 'plug' : 'tool', verb: short, arg: inp.command || inp.file_path || inp.path || inp.pattern || inp.url || inp.query || inp.description || inp.prompt || '' };
  }
}
// What a Workflow call's script says about itself (its `meta` block: name, description, phases).
// A call that names a saved script has only the name.
function wfMeta(inp) {
  const s = String(inp.script || ''), at = s.indexOf('meta'), end = at < 0 ? -1 : s.indexOf('\n}', at);
  const head = at < 0 ? '' : s.slice(at, end < 0 ? at + 6000 : end);
  const Q = '([\'"`])((?:\\\\.|(?!\\1)[^\\\\])*)\\1', un = v => String(v || '').replace(/\\(.)/g, '$1');
  const val = k => un((head.match(new RegExp('\\b' + k + ':\\s*' + Q)) || [])[2]);
  const phases = [...head.matchAll(new RegExp('\\{\\s*title:\\s*' + Q + '(?:\\s*,\\s*detail:\\s*' + Q.replace(/1/g, '3') + ')?', 'g'))].map(m => ({ title: un(m[2]), detail: un(m[4]) }));
  const file = String(inp.scriptPath || '').split('/').pop().replace(/(-wf_[\w-]+)?\.js$/, '');
  return { name: val('name') || String(inp.name || '') || file, description: val('description'), phases };
}
function lineDiff(a, b) {
  const A = a.split('\n'), B = b.split('\n');
  if (A.length * B.length > 250000) return [...A.map(l => ['d', l]), ...B.map(l => ['a', l])];
  const n = A.length, m = B.length, dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n && j < m) { if (A[i] === B[j]) { out.push([' ', A[i]]); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(['d', A[i++]]); else out.push(['a', B[j++]]); }
  while (i < n) out.push(['d', A[i++]]); while (j < m) out.push(['a', B[j++]]);
  return out;
}
function diffHtml(rows, ctx = 3) {
  const keep = rows.map(() => false);
  rows.forEach(([t], k) => { if (t !== ' ') for (let x = Math.max(0, k - ctx); x <= Math.min(rows.length - 1, k + ctx); x++) keep[x] = true; });
  let html = '', skipped = 0;
  rows.forEach(([t, l], k) => {
    if (!keep[k]) { skipped++; return; }
    if (skipped) { html += `<div class="gap">${GL.hdots} ${skipped} unchanged line${skipped > 1 ? 's' : ''}</div>`; skipped = 0; }
    html += `<div class="ln ${t === 'a' ? 'a' : t === 'd' ? 'd' : ''}"><span class="g">${t === 'a' ? '+' : t === 'd' ? GL.minus : ''}</span><span class="c">${esc(l)}</span></div>`;
  });
  if (skipped) html += `<div class="gap">${GL.hdots} ${skipped} unchanged</div>`;
  return html;
}
// A diff from patch hunks (what the CLI reports for an edit, with line numbers; the files a shell
// command changed; a Codex patch). files: [{ path, hunks, kind?, moveTo? }]. With `headers`, every
// file gets a line naming it.
const DIFF_MAX = 1500;
const DIFF_KIND = { add: 'new file', create: 'new file', delete: 'deleted' };
function rowsHtml(rows) {
  const numbered = rows.some(r => r.no != null);
  let html = '';
  for (const r of rows.slice(0, DIFF_MAX)) {
    if (r.gap) { html += `<div class="gap">${r.label ? esc(r.label) : GL.hdots}</div>`; continue; }
    html += `<div class="ln ${r.t === 'a' ? 'a' : r.t === 'd' ? 'd' : ''}">${numbered ? `<span class="no">${r.no ?? ''}</span>` : ''}<span class="g">${r.t === 'a' ? '+' : r.t === 'd' ? GL.minus : ''}</span><span class="c">${esc(r.text)}</span></div>`;
  }
  if (rows.length > DIFF_MAX) html += `<div class="gap">${GL.hdots} ${rows.length - DIFF_MAX} more lines</div>`;
  return html;
}
const diffStat = (add, del) => `<span class="add">+${add}</span><span class="del">${GL.minus}${del}</span>`;
function filesDiff(files, headers = files.length > 1) {
  let add = 0, del = 0, html = '';
  for (const f of files) {
    const r = PDiff.hunkRows(f.hunks);
    add += r.add; del += r.del;
    if (headers) html += `<div class="dfile"><span class="dpath" title="${esc(f.path)}">${esc(rel(f.path))}${f.moveTo ? ` ${GL.right} ${esc(rel(f.moveTo))}` : ''}</span>${DIFF_KIND[f.kind] ? `<span class="dkind">${DIFF_KIND[f.kind]}</span>` : ''}${diffStat(r.add, r.del)}</div>`;
    html += rowsHtml(r.rows);
  }
  return { html, stat: diffStat(add, del) };
}
// An Agent step: what it was asked (the brief) beside what it is doing (its live messages and
// tool steps, then its result). Either side folds; the divider drags; both are remembered for
// every agent (CFG.agentSplit / CFG.agentFold).
function agentSplitHtml(inp) {
  const f = CFG.agentFold || {};
  const brief = DOMPurify.sanitize(PLink.keepLocal(marked.parse(String(inp.prompt || ''))));
  const meta = [inp.subagent_type, inp.model].filter(Boolean).map(esc).join(` ${GL.dot} `);
  return `<div class="agentsplit ${f.brief ? 'fold-brief' : ''} ${f.act ? 'fold-act' : ''}" style="--split:${Number(CFG.agentSplit) || 42}%">
    <section class="as-side as-brief"><button class="as-head" data-as="brief" title="Fold or unfold the brief">${icon('chev', 'i chev')}<b>Brief</b>${meta ? `<small>${meta}</small>` : ''}</button><div class="as-body md">${brief}</div></section>
    <div class="as-div" title="Drag to resize ${GL.dot} double-click to reset"></div>
    <section class="as-side as-act"><button class="as-head" data-as="act" title="Fold or unfold the activity">${icon('chev', 'i chev')}<b>Activity</b><small class="as-count"></small></button><div class="as-body"><div class="as-empty">Waiting for the agent...</div></div></section>
  </div>`;
}
function toolBody(name, inp) {
  inp = inp || {};
  if (name === 'Edit' || name === 'MultiEdit') {
    const edits = name === 'Edit' ? [inp] : (inp.edits || []);
    let add = 0, del = 0, html = '';
    for (const e of edits) { const rows = lineDiff(e.old_string || '', e.new_string || ''); rows.forEach(([t]) => { if (t === 'a') add++; else if (t === 'd') del++; }); html += diffHtml(rows); }
    return { html: `<div class="diff">${html}</div>`, stat: diffStat(add, del), open: true, shows: true };
  }
  if (name === 'Write' || name === 'NotebookEdit') {
    const lines = String((name === 'Write' ? inp.content : inp.new_source) || '').split('\n');
    const cell = name === 'NotebookEdit' ? [inp.edit_mode, inp.cell_type, inp.cell_id && 'cell ' + inp.cell_id].filter(Boolean).join(` ${GL.dot} `) : '';
    return { html: `<div class="diff">${cell ? `<div class="gap">${esc(cell)}</div>` : ''}${lines.slice(0, 300).map(l => `<div class="ln a"><span class="g">+</span><span class="c">${esc(l)}</span></div>`).join('')}${lines.length > 300 ? `<div class="gap">${GL.hdots} ${lines.length - 300} more lines</div>` : ''}</div>`, stat: `<span class="add">+${lines.length}</span>`, open: true, shows: true };
  }
  if (name === 'apply_patch' && typeof inp.patch === 'string') {
    // Codex: the patch text (a saved session has all of it; a live turn only names the files).
    const files = PDiff.parseApplyPatch(inp.patch);
    if (files.length) { const d = filesDiff(files, true); return { html: `<div class="diff">${d.html}</div>`, stat: files.some(f => f.hunks.length) ? d.stat : '', open: true, shows: true }; }
  }
  if (name === 'TodoWrite') {
    const todos = inp.todos || [];
    return { html: `<div class="todos">${todos.map(t => `<div class="todo ${esc(t.status)}"><span class="box"></span><span>${esc(t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content)}</span></div>`).join('')}</div>`, stat: `${todos.filter(t => t.status === 'completed').length}/${todos.length}`, open: true };
  }
  // A plan put up for approval, as it was written (Markdown).
  if (name === 'ExitPlanMode' && typeof inp.plan === 'string') return { html: `<div class="md">${DOMPurify.sanitize(PLink.keepLocal(marked.parse(inp.plan)))}</div>`, open: true };
  if (name === 'AskUserQuestion' && Array.isArray(inp.questions)) {
    // The questions as text, with the answers once they are in (the CLI adds them to the input).
    const ans = inp.answers && typeof inp.answers === 'object' ? inp.answers : {};
    return { html: `<div class="qlog">${inp.questions.map(q => `<div class="qq"><div class="qt">${esc(q?.question || '')}</div><ul>${(Array.isArray(q?.options) ? q.options : []).map(o => `<li><b>${esc(o?.label || '')}</b>${o?.description ? ` <span>${esc(o.description)}</span>` : ''}</li>`).join('')}</ul>${typeof ans[q?.question] === 'string' ? `<div class="qa">Answer: <b>${esc(ans[q.question])}</b></div>` : ''}</div>`).join('')}</div>` };
  }
  if (name === 'TerminalInput') return { html: inp.chars ? `<pre class="term">${esc(inp.chars)}</pre>` : '' };
  if (name === 'JavaScript' && typeof inp.script === 'string') return { html: `<pre class="term"><span class="cmd">${esc(inp.script)}</span></pre>` };
  if (name === 'Bash') return { html: `<pre class="term"><span class="cmd">$ ${esc(inp.command)}</span></pre>` };
  if (name === 'Workflow') {
    // What it is for and its plan; the agents of each phase come in as it runs (wfDraw). The
    // script itself is folded away.
    const m = wfMeta(inp), script = String(inp.script || '');
    const facts = [inp.resumeFromRunId && `Carries on run ${inp.resumeFromRunId}`, inp.scriptPath && `Script: ${rel(inp.scriptPath)}`, inp.args != null && `Input: ${JSON.stringify(inp.args).slice(0, 300)}`].filter(Boolean);
    return { html: `<div class="wfinfo">${m.description ? `<div class="wfdesc">${esc(m.description)}</div>` : ''}${m.phases.length ? `<ol class="wfplan">${m.phases.map(p => `<li><b>${esc(p.title)}</b>${p.detail ? ` <span>${esc(p.detail)}</span>` : ''}</li>`).join('')}</ol>` : ''}${facts.map(f => `<div class="wffact">${esc(f)}</div>`).join('')}<div class="wfprog" hidden></div></div>`
      + (script ? `<details class="wfscript"><summary>Script <small>${script.split('\n').length} lines</small></summary><pre class="term">${esc(script)}</pre></details>` : '') };
  }
  if (name === 'Task' || name === 'Agent') return { html: agentSplitHtml(inp) };
  if (isAgentRun(name)) return { html: agentSplitHtml({ prompt: inp.prompt, subagent_type: provName(inp.provider), model: inp.model }) };
  return { html: `<pre class="term">${esc(JSON.stringify(inp, null, 2))}</pre>` };
}
const resultText = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : b.title && b.url ? `${b.title}\n${b.url}` : '').join('\n') : JSON.stringify(c);
function makeTool(b) {
  const info = toolInfo(b.name, b.input), body = toolBody(b.name, b.input);
  const el = document.createElement('div');
  el.className = 'tool' + (body.open ? ' open' : '') + (body.shows ? ' shows' : '');
  el.dataset.name = b.name;
  TOOL.set(el, { id: b.id, name: b.name, input: b.input || {}, output: null, isError: false });
  el.innerHTML = `<div class="head" tabindex="0">${icon(info.ic, 'i ico')}<span class="verb">${esc(info.verb)}</span><span class="arg">${esc(String(info.arg || '').split('\n')[0])}</span><span class="stat"><span class="sv">${body.stat || ''}</span><span class="pending">${spinHtml()}</span></span>${icon('chev', 'i chev')}</div><div class="body">${body.html}</div>`;
  el.querySelector('.head').onclick = () => el.classList.toggle('open');
  if (b.name === 'Workflow' && S.wf.has(b.id)) S.wf.get(b.id).drawn = null; // drawn into this row by the next wfDraw
  // An agent_run step keeps its waiting text: its agent's chat is looked up and read (pollSubchats).
  if (!S.runId || S.replaying) { el.querySelector('.pending').remove(); const w = el.querySelector('.as-empty'); if (w && !isAgentRun(b.name)) w.textContent = 'Nothing was recorded for this agent.'; }
  return el;
}
// Consecutive tool calls collapse into one "steps" block, like Claude's apps. A step that shows
// a change to a file (class "shows": an edit and its diff) is not folded away with them: it
// stands in the reply on its own, open, like in the terminal.
function makeSteps(live) {
  const g = document.createElement('div');
  g.className = 'steps' + (live ? ' open live' : '');
  g.innerHTML = `<div class="shead">${icon('chev', 'i chev')}<span class="stitle"></span><span class="slast"></span><span class="spend"></span></div><div class="sbody"></div>`;
  g.querySelector('.shead').onclick = () => g.classList.toggle('open');
  return g;
}
function addToolToTurn(c, el) {
  const last = c.lastElementChild;
  if (el.classList.contains('shows')) { c.appendChild(el); return; }
  if (last && last.classList.contains('steps')) { last.querySelector('.sbody').appendChild(el); updateSteps(last); return; }
  if (last && last.classList.contains('tool') && !last.classList.contains('shows')) {
    const g = makeSteps(S.runId && !S.replaying);
    last.replaceWith(g);
    g.querySelector('.sbody').append(last, el);
    updateSteps(g); return;
  }
  c.appendChild(el);
}
// Takes a step out of its group once it turns out to have changed files (a shell command): it
// goes after the group, and the steps that came after it get a group of their own.
function surface(el) {
  const sb = el.parentElement, g = sb?.parentElement;
  if (!sb?.classList.contains('sbody') || !g.classList.contains('steps')) return;
  const after = []; for (let n = el.nextElementSibling; n; n = n.nextElementSibling) after.push(n);
  let at = g; while (at.nextElementSibling?.matches('.mediastrip, .commitnote')) at = at.nextElementSibling;
  at.after(el);
  if (after.length === 1) el.after(after[0]);
  else if (after.length) { const g2 = makeSteps(g.classList.contains('live')); g2.querySelector('.sbody').append(...after); el.after(g2); updateSteps(g2); }
  const left = [...sb.children];
  if (!left.length) g.remove(); else if (left.length === 1) g.replaceWith(left[0]); else updateSteps(g);
}
function updateSteps(g) {
  const tools = [...g.querySelectorAll('.sbody > .tool')];
  const counts = new Map();
  for (const t of tools) { const v = t.querySelector('.verb')?.textContent || 'Step'; counts.set(v, (counts.get(v) || 0) + 1); }
  g.querySelector('.stitle').textContent = `${tools.length} steps ${GL.dot} ` + [...counts].map(([v, n]) => n > 1 ? `${v} ${GL.times}${n}` : v).join(', ');
  g.classList.toggle('err', tools.some(t => t.classList.contains('err')));
  // Folded, the group still says what it is at: the step that runs (with the last line it printed),
  // else the last one.
  const cur = tools.find(t => t.querySelector('.pending')) || tools[tools.length - 1], sl = g.querySelector('.slast');
  if (sl && cur) {
    const live = cur.querySelector(':scope > .head .sv.liveline')?.textContent || '';
    const txt = [cur.querySelector('.arg')?.textContent || '', live].filter(Boolean).join(` ${GL.right} `);
    if (sl.textContent !== txt) { sl.textContent = txt; sl.title = txt; }
  }
  g.querySelector('.spend').innerHTML = tools.some(t => t.querySelector('.pending')) ? spinHtml() : '';
}
function settleSteps(c) { c.querySelectorAll('.steps.live').forEach(g => { g.classList.remove('live', 'open'); updateSteps(g); }); }
// ---------- media in the chat: images and videos agents produce or look at ----------
// Image blocks in tool results (screenshots, images an agent read) and local media files a reply
// names by path (an image it generated, a recording it saved) show as previews in the reply,
// outside the collapsed steps. Click one for full size.
const MEDIA_EXT = 'png|jpe?g|gif|webp|bmp|svg|mp4|webm|mov|m4v|ogv';
const MEDIA_PATH_RE = new RegExp(`(?<![\\w/.:\\\\-])((?:~|[A-Za-z]:)?[\\w.~/\\\\-]*?[\\w-]+\\.(?:${MEDIA_EXT}))(?![\\w/\\\\])`, 'gi');
function mediaPaths(text) {
  const out = [];
  for (const m of String(text || '').matchAll(MEDIA_PATH_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out.slice(0, 8);
}
function mediaFromBlocks(content) {
  const out = [];
  const walk = c => { for (const b of Array.isArray(c) ? c : []) {
    if (b && b.type === 'image' && b.source?.type === 'base64' && /^image\/(png|jpeg|gif|webp)$/.test(b.source.media_type || '')) out.push({ kind: 'image', src: `data:${b.source.media_type};base64,${b.source.data}` });
    else if (b && b.type === 'tool_result') walk(b.content);
  } };
  walk(content);
  return out;
}
// What an image in the thread shows (its file, when it has one): for the image menu.
const MEDIA = new WeakMap();
function mediaEl(item) {
  const el = item.kind === 'video' ? document.createElement('video') : document.createElement('img');
  el.src = item.src;
  if (item.kind !== 'video') MEDIA.set(el, item);
  if (item.kind === 'video') { el.controls = true; el.preload = 'metadata'; el.muted = true; }
  else { el.alt = item.name || ''; el.loading = 'lazy'; el.decoding = 'async'; el.onclick = () => openLightbox(item); }
  if (item.name || item.path) el.title = item.path || item.name;
  return el;
}
// A strip right after `anchor` (a reply's text, or a tool / its steps group), made on first use.
function mediaStrip(anchor) {
  const next = anchor.nextElementSibling;
  if (next && next.classList.contains('mediastrip')) return next;
  const s = document.createElement('div'); s.className = 'mediastrip';
  anchor.after(s); return s;
}
function showToolMedia(toolEl, content) {
  const items = mediaFromBlocks(content);
  if (!items.length) return;
  const strip = mediaStrip(toolEl.closest('.steps') || toolEl);
  for (const it of items) strip.appendChild(mediaEl(it));
}
// Local files named in a reply (or written by a tool): loaded through the desktop bridge, which
// only reads media files. Inline markdown images with a local src are loaded the same way.
async function showLocalMedia(anchor, text, cwd = S.cwd) {
  const api = window.prompter?.attachments?.media; if (!api) return;
  const done = new Set();
  for (const img of anchor.querySelectorAll?.('img') || []) {
    const src = img.getAttribute('src') || '';
    if (/^(data:|blob:|https?:)/.test(src)) continue;
    done.add(src);
    try { const r = await api(src, cwd); if (r) { img.src = URL.createObjectURL(new Blob([r.bytes], { type: r.type })); const it = { kind: 'image', src: img.src, path: r.path, name: base(r.path) }; MEDIA.set(img, it); img.onclick = () => openLightbox(it); } else img.remove(); } catch { img.remove(); }
  }
  for (const p of mediaPaths(text)) {
    if (done.has(p)) continue;
    let r; try { r = await api(p, cwd); } catch { continue; }
    if (!r || done.has(r.path)) continue;
    done.add(r.path);
    const url = URL.createObjectURL(new Blob([r.bytes], { type: r.type }));
    mediaStrip(anchor).appendChild(mediaEl({ kind: r.type.startsWith('video/') ? 'video' : 'image', src: url, path: r.path, name: base(r.path) }));
  }
}
const MEDIA_Q = [];
let mediaBusy = false;
function queueMedia(anchor, text) {
  MEDIA_Q.push([anchor, text, S.cwd]);
  if (mediaBusy) return;
  mediaBusy = true;
  const next = () => {
    const job = MEDIA_Q.shift();
    if (!job) { mediaBusy = false; return; }
    const go = () => showLocalMedia(job[0], job[1], job[2]).catch(() => {}).finally(next);
    window.requestIdleCallback ? requestIdleCallback(go, { timeout: 500 }) : setTimeout(go, 30);
  };
  next();
}
// Image inspector: zoom (wheel at the pointer, buttons, keys + - 0 1), drag to pan, fit / 1:1,
// download, and open or show in folder for files on disk. For your attachments, images agents
// read or produce, and images in replies.
function openLightbox(item) {
  let lb = $('#lightbox');
  if (!lb) {
    lb = document.createElement('div'); lb.id = 'lightbox'; lb.tabIndex = -1;
    lb.innerHTML = `<div class="lbstage"><img alt="" draggable="false"></div><div class="lbbar"><span class="lbname"></span><span class="sp"></span>`
      + `<button class="pill" data-lb="out" title="Zoom out (-)">${icon('zoomout')}</button><button class="pill lbpct" data-lb="fit" title="Fit to window (0)">100%</button><button class="pill" data-lb="in" title="Zoom in (+)">${icon('zoomin')}</button>`
      + `<button class="pill" data-lb="one" title="Actual size (1)">1:1</button><button class="pill" data-lb="copy" title="Copy image (${/Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd' : 'Ctrl'}+C)">${icon('copy')}</button><button class="pill" data-lb="dl" title="Download">${icon('download')}</button>`
      + `<button class="pill" data-lb="open" title="Open with your image viewer">${icon('open')}</button><button class="pill" data-lb="folder" title="Show in folder">${icon('folder')}</button><button class="pill" data-lb="close" title="Close (Esc)">${icon('x')}</button></div>`;
    document.body.appendChild(lb);
    const stage = lb.querySelector('.lbstage'), img = lb.querySelector('img');
    const V = lb.view = { s: 1, x: 0, y: 0, fit: 1 };
    const apply = () => { img.style.transform = `translate(${V.x}px, ${V.y}px) scale(${V.s})`; lb.querySelector('.lbpct').textContent = Math.round(V.s * 100) + '%'; stage.classList.toggle('zoomed', V.s > V.fit + 0.001); };
    const zoomAt = (ns, cx, cy) => {
      ns = Math.min(32, Math.max(0.05, ns));
      const r = stage.getBoundingClientRect(), px = cx - r.left - r.width / 2, py = cy - r.top - r.height / 2;
      V.x = px - (px - V.x) * (ns / V.s); V.y = py - (py - V.y) * (ns / V.s); V.s = ns; apply();
    };
    const fit = () => { const r = stage.getBoundingClientRect(); V.fit = Math.min(1, r.width / (img.naturalWidth || 1), r.height / (img.naturalHeight || 1)); V.s = V.fit; V.x = V.y = 0; apply(); };
    lb.fitNow = fit; lb.apply = apply;
    img.onload = fit;
    stage.addEventListener('wheel', e => { e.preventDefault(); zoomAt(V.s * Math.pow(1.0015, -e.deltaY), e.clientX, e.clientY); }, { passive: false });
    let drag = null;
    stage.addEventListener('pointerdown', e => { if (e.target !== img || e.button !== 0) return; drag = { x: e.clientX - V.x, y: e.clientY - V.y, moved: false }; stage.setPointerCapture(e.pointerId); });
    stage.addEventListener('pointermove', e => { if (!drag) return; V.x = e.clientX - drag.x; V.y = e.clientY - drag.y; drag.moved = true; apply(); });
    stage.addEventListener('pointerup', () => { drag = null; });
    stage.addEventListener('dblclick', e => { if (V.s > V.fit + 0.001) fit(); else zoomAt(Math.max(1, V.fit * 2), e.clientX, e.clientY); });
    stage.addEventListener('click', e => { if (e.target === stage) closeLightbox(); });
    lb.addEventListener('click', e => {
      const b = e.target.closest('[data-lb]'); if (!b) return;
      const r = stage.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, it = lb.item;
      switch (b.dataset.lb) {
        case 'in': zoomAt(V.s * 1.25, cx, cy); break;
        case 'out': zoomAt(V.s / 1.25, cx, cy); break;
        case 'fit': fit(); break;
        case 'one': V.x = V.y = 0; V.s = 1; apply(); break;
        case 'copy': copyImage(it); break;
        case 'dl': saveImage(it); break;
        case 'open': Promise.resolve(window.prompter?.shell.openPath(it.path)).catch(err => toast(err.message)); break;
        case 'folder': Promise.resolve(window.prompter?.shell.showItemInFolder(it.path)).catch(err => toast(err.message)); break;
        case 'close': closeLightbox(); break;
      }
    });
    lb.addEventListener('keydown', e => {
      const r = stage.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (e.key === 'Escape') { e.stopPropagation(); closeLightbox(); }
      else if (e.key === '+' || e.key === '=') zoomAt(V.s * 1.25, cx, cy);
      else if (e.key === '-') zoomAt(V.s / 1.25, cx, cy);
      else if (e.key === '0') fit();
      else if (e.key === '1') { V.x = V.y = 0; V.s = 1; apply(); }
      else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') { e.preventDefault(); copyImage(lb.item); }
    });
    window.addEventListener('resize', () => { if (lb.classList.contains('on')) fit(); });
  }
  lb.item = item;
  const img = lb.querySelector('img');
  lb.querySelector('.lbname').textContent = item.path ? tilde(item.path) : (item.name || 'Image');
  lb.querySelector('.lbname').title = item.path || '';
  for (const k of ['open', 'folder']) lb.querySelector(`[data-lb="${k}"]`).hidden = !(item.path && window.prompter?.shell);
  lb.classList.add('on'); lb.focus();
  if (img.src === item.src && img.complete) lb.fitNow(); else img.src = item.src;
}
// Inspect an image file on disk (an attachment, a file a reply named): loaded through the bridge.
async function imageFile(p, name) {
  const api = window.prompter?.attachments; if (!api) return null;
  let r = null;
  try { r = (await api.preview(p)) || (await api.media(p, S.cwd)); } catch { try { r = await api.media(p, S.cwd); } catch {} }
  if (!r || !/^image\//.test(r.type)) return null;
  return { kind: 'image', src: URL.createObjectURL(new Blob([r.bytes], { type: r.type })), path: r.path || p, name: name || base(p) };
}
async function inspectFile(p, name) {
  const it = await imageFile(p, name); if (!it) return false;
  openLightbox(it);
  return true;
}
function closeLightbox() { $('#lightbox')?.classList.remove('on'); }
// The image under a right-click: in the inspector, a thumbnail on an attachment, or one in the
// thread. A thread attachment has no `src` yet: imageSrc loads its file (`thumb` if that fails).
function imageAt(t) {
  if (!t.closest) return null;
  if (t.closest('#lightbox .lbstage img')) return { ...$('#lightbox').item, inViewer: true };
  const chip = t.closest('.attchip');
  if (chip) {
    const th = chip.querySelector('img'); if (!th) return null;
    const a = chip.closest('#attachRow') ? ATT.list.find(z => z.label === chip.dataset.label) : null;
    return { kind: 'image', src: a?.url || '', thumb: th.src, path: chip.dataset.path || a?.path || '', name: chip.querySelector('.an')?.textContent || '' };
  }
  const img = t.closest('#thread img'); if (!img) return null;
  return MEDIA.get(img) || { kind: 'image', src: img.currentSrc || img.src, name: img.alt || '' };
}
async function imageSrc(it) {
  if (!it.src) it.src = (it.path && (await imageFile(it.path, it.name))?.src) || it.thumb || '';
  return it.src;
}
// Copied as a picture: redrawn as PNG, the format every clipboard takes.
async function copyImage(it) {
  try {
    const im = new Image(); im.src = await imageSrc(it); await im.decode();
    const c = document.createElement('canvas'); c.width = im.naturalWidth || 300; c.height = im.naturalHeight || 150;
    c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
    if (BRIDGE?.clipboard?.writeImage) await BRIDGE.clipboard.writeImage(c.toDataURL('image/png'));
    else { const blob = await new Promise(r => c.toBlob(r, 'image/png')); await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); }
    toast('Copied image');
  } catch { toast("Couldn't copy the image"); }
}
async function saveImage(it) {
  const a = document.createElement('a'); a.href = await imageSrc(it); a.download = it.name || (it.path ? base(it.path) : 'image.png');
  document.body.appendChild(a); a.click(); a.remove();
}
// A subagent's own messages (--forward-subagent-text), inside its Agent step: what it writes and
// thinks, and the tools it runs with what they returned (a step each, like the reply's own: an
// edit shows its diff), as they happen. The status line names what it is doing. A saved session
// has the same records (from the subagent's own transcript).
function addSubagentMessage(ev) {
  const who = agentKey(ev.parent), el = S.toolEls.get(ev.parent) || S.toolEls.get(who); if (!el) return;
  const body = el.querySelector('.as-act .as-body') || el.querySelector('.body'); if (!body) return;
  body.querySelector(':scope > .as-empty')?.remove();
  let log = body.querySelector(':scope > .sublog');
  if (!log) { log = document.createElement('div'); log.className = 'sublog'; body.prepend(log); }
  const mine = ev.message?.role !== 'user';
  // When this was written, for the agent's row (how long a step took, when it was last heard from): the
  // line's own time, else when the event came in; unknown (0) for a record that carries neither.
  const at = Date.parse(ev.ts || '') || ev.at || (S.replaying ? 0 : Date.now()), mid = ev.message?.id || '';
  if (mine && typeof ev.message?.model === 'string' && ev.message.model && !/^<.*>$/.test(ev.message.model) && S.agentModel.get(who) !== ev.message.model) { S.agentModel.set(who, ev.message.model); if (!S.replaying) renderTasks(); }
  for (const b of Array.isArray(ev.message?.content) ? ev.message.content : []) {
    if (b.type === 'tool_result') { if (!seen('r:' + b.tool_use_id)) { applyResult(b, ev); feedResult(who, b.tool_use_id, !!b.is_error, resultText(b.content), at); } continue; }
    if (!mine || !['text', 'thinking', 'tool_use'].includes(b.type)) continue;
    const k = 's:' + PLogic.blockKey(b, mid);
    if (seen(k)) continue;
    if (b.type === 'text' && b.text.trim()) { log.appendChild(md(b.text)); feedAdd(who, { k: 'text', text: b.text, at, mid, limit: PAgent.isLimit(ev) }); }
    else if (b.type === 'thinking' && b.thinking?.trim()) { const t = document.createElement('div'); t.className = 'subthink'; t.textContent = b.thinking.trim(); log.appendChild(t); feedAdd(who, { k: 'think', text: b.thinking.trim(), at, mid }); }
    else if (b.type === 'tool_use') {
      if (isAgentRun(b.name) && b.input?.provider) { let r = S.agentRuns.get(who); if (!r) S.agentRuns.set(who, r = new Map()); r.set(b.id, { provider: b.input.provider, model: b.input.model || '' }); if (!S.replaying) renderTasks(); }
      const t = makeTool(b); S.toolEls.set(b.id, t); log.appendChild(t);
      const n = log.querySelectorAll(':scope > .tool').length, cnt = el.querySelector('.as-count');
      if (cnt) cnt.textContent = `${n} step${n > 1 ? 's' : ''}`;
      // An agent with a row above the message box says there what it is doing; the status line
      // keeps to the session's own agent.
      if (!taskActivity(who, workLabel(b))) setWork('Agent: ' + workLabel(b)); feedAdd(who, PAgent.toolItem(b, toolInfo(b.name, b.input), at, mid));
    }
  }
}
// Folders outside the session's own where it edited files or ran commands (a worktree it made, another checkout):
// the workspace (workspace.js) lists their repositories with the session's, and the folder button
// says where the edits went. Folders inside its own go to S.touched: the nested repositories it
// worked in are the ones the workspace puts in front.
function noteEdit(fp) {
  if (typeof fp !== 'string' || !S.cwd || !/^([\\/]|[A-Za-z]:[\\/])/.test(fp)) return;
  const n = p => String(p).replace(/\\/g, '/').replace(/\/+$/, ''), f = n(fp), c = n(S.cwd);
  const d = f.slice(0, f.lastIndexOf('/')) || '/';
  if (f.startsWith(c + '/')) { if (!S.touched.includes(d) && S.touched.length < 200) S.touched.push(d); return; }
  if (!S.edited.includes(d) && S.edited.length < 40) S.edited.push(d);
}
// A shell step that changes to another folder ("cd /abs/dir && ...") works there too.
function noteCd(cmd) {
  if (typeof cmd !== 'string' || !cmd.includes('cd ')) return;
  for (const m of cmd.matchAll(/(?:^|[;&|(]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g)) noteEdit((m[1] || m[2] || m[3]).replace(/[\\/]+$/, '') + '/.');
}
// Commits a session makes get a line in the reply with a link to the diff, and are listed under
// the message box's Git button. Only ids git prints for a commit it just made count ("[main 1a2b3c4]
// Summary", from commit, cherry-pick, revert): ids a "git log" or "git push" prints may be another
// chat's commits. Each is looked up in the session's repositories (/api/git/find-commits) and kept
// when it was created around the time the step ran, with the repository's own identity and the
// same summary. Lookups are batched: opening a long session asks once.
const COMMIT_Q = { items: [], t: 0 };
function noteCommits(el, td, out, rec) {
  const cmd = td?.input?.command;
  if (typeof cmd !== 'string' || !/git|commit/i.test(cmd) || !S.cwd) return;
  const at = rec?.ts ? Date.parse(rec.ts) : S.runId && !S.replaying ? Date.now() : NaN;
  if (!at) return;
  const made = new Map();
  for (const m of String(out).matchAll(/^\[[^\]\n]*?\b([0-9a-f]{7,40})\] (.*)$/gm)) made.set(m[1], m[2].trim());
  const ids = [...made.keys()].slice(0, 40);
  if (!ids.length) return;
  // Where the command ran: "cd <dir> && ..." or "git -C <dir>", else the session folder.
  const dirs = [];
  for (const m of cmd.matchAll(/(?:\bcd\s+|\bgit\s+-C\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
    const d = m[1] || m[2] || m[3];
    dirs.push(/^([\\/]|[A-Za-z]:[\\/])/.test(d) ? d : S.cwd + '/' + d);
  }
  COMMIT_Q.items.push({ el, ids, made, dirs, at, session: S.current });
  clearTimeout(COMMIT_Q.t); COMMIT_Q.t = setTimeout(flushCommits, 200);
}
async function flushCommits() {
  const items = COMMIT_Q.items.splice(0).filter(i => i.session === S.current);
  if (!items.length) return;
  const session = S.current;
  const nested = typeof GIT !== 'undefined' ? GIT.state.repos.map(r => r.path).filter(p => p.replace(/\\/g, '/').startsWith(String(S.cwd).replace(/\\/g, '/') + '/')) : [];
  const dirs = [...new Set([S.cwd, ...items.flatMap(i => i.dirs), ...nested])].slice(0, 40);
  const ids = [...new Set(items.flatMap(i => i.ids))];
  const found = new Map();
  try { for (let i = 0; i < ids.length; i += 400) for (const c of (await postJSON('/api/git/find-commits', { dirs, ids: ids.slice(i, i + 400) })).commits) found.set(c.id, c); } catch { return; }
  if (S.current !== session) return;
  for (const it of items) {
    if (!it.el.isConnected) continue;
    let at = it.el.closest('.steps') || it.el;
    while (at.nextElementSibling?.classList.contains('commitnote')) at = at.nextElementSibling;
    for (const id of it.ids) {
      const c = found.get(id);
      // Made while this step ran (or shortly before it reported): 30 minutes back, 2 forward.
      if (!c || !c.own || c.at < it.at - 30 * 60e3 || c.at > it.at + 2 * 60e3 || (c.summary || '').trim() !== it.made.get(id) || S.commits.some(x => x.sha === c.sha)) continue;
      S.commits.push({ sha: c.sha, summary: c.summary, dirs: [c.repo], at: c.at });
      const n = document.createElement('div'); n.className = 'sysnote inreply commitnote';
      n.innerHTML = `<span class="dot ok"></span><span class="st">Committed</span><span class="sm" title="${esc(c.summary)}\n${esc(tilde(c.repo))}">${esc(c.sha.slice(0, 7))} ${esc(c.summary)}</span><button class="linkbtn" data-commit="${esc(c.sha)}" title="Show this commit's diff in the Git view">View diff</button>`;
      at.after(n); at = n;
    }
  }
  S.commits.sort((a, b) => a.at - b.at);
}
// What the CLI reports about a tool result beyond its text (the event's `detail`, e.g. the Claude
// provider's stream.js): the patch an edit really made replaces the diff worked out from the
// tool's input (it has the file's line numbers, and for a rewritten file only what changed); the
// files a shell command changed show as a diff under its output, and the step leaves its group.
function showDetail(el, d) {
  const body = el.querySelector('.body'), sv = el.querySelector('.head .sv'); if (!body) return;
  if (d.files?.length) {
    const own = body.querySelector(':scope > .diff'), f = filesDiff(d.files, !own || d.files.length > 1);
    const more = d.moreFiles ? `<div class="gap">${GL.hdots} ${d.moreFiles} more file${d.moreFiles > 1 ? 's' : ''} changed</div>` : '';
    if (own) own.innerHTML = f.html + more; else body.insertAdjacentHTML('beforeend', `<div class="diff">${f.html}${more}</div>`);
    if (sv) sv.innerHTML = f.stat;
    if (!own) { el.classList.add('shows', 'open'); surface(el); }
  }
  const notes = [d.userModified && 'You changed this edit before accepting it', d.interrupted && 'Interrupted', d.exitNote, d.backgroundTaskId && `Runs in the background (${d.backgroundTaskId})`].filter(Boolean);
  if (notes.length) body.insertAdjacentHTML('beforeend', `<div class="tnote">${notes.map(esc).join(` ${GL.dot} `)}</div>`);
  const a = d.agent;
  if (a && sv) sv.textContent = [a.model && exactModel(a.model), a.tools != null && `${a.tools} tool use${a.tools === 1 ? '' : 's'}`, a.tokens != null && `${fmtK(a.tokens)} tokens`, a.durationMs != null && `${Math.round(a.durationMs / 1000)}s`].filter(Boolean).join(` ${GL.dot} `);
}
// What a shell command has printed so far, while it runs (the server follows the CLI's output
// file: src/server/taskOutput.js). It shows under the command, and its last line on the step's
// own line, so it can be followed with the step (or its group) folded. The result replaces it; a
// command in the background keeps it coming after its result (that only says it was started).
function showLiveOutput(ev) {
  const el = S.toolEls.get(ev.tool); if (!el) return;
  const bg = el.dataset.bg === '1';
  if (!bg && el.dataset.done) return; // ended: its result is in (a replayed step has no spinner, so that says nothing)
  const pre = el.querySelector('.body > .term'); if (!pre) return;
  let out = pre.querySelector(':scope > .out.live');
  if (!out) { out = document.createElement('span'); out.className = 'out live'; pre.appendChild(out); }
  const stick = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
  out.textContent = (ev.cut ? `${GL.hdots}\n` : '') + ev.text;
  if (bg && !out.previousElementSibling?.classList.contains('livelbl')) out.insertAdjacentHTML('beforebegin', '<span class="livelbl">Output so far</span>');
  if (stick) pre.scrollTop = pre.scrollHeight;
  const sv = el.querySelector(':scope > .head .sv');
  if (sv && !bg) {
    const last = String(ev.text).split('\n').map(l => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim()).filter(Boolean).pop() || '';
    sv.classList.add('liveline'); sv.textContent = last; sv.title = last;
  }
  const g = el.closest('.steps'); if (g) updateSteps(g);
}
function applyResult(b, rec) {
  const el = S.toolEls.get(b.tool_use_id); if (!el) return;
  el.querySelector('.pending')?.remove(); el.dataset.done = '1';
  if (b.is_error) el.classList.add('err');
  const name = el.dataset.name;
  // A running command's output so far (showLiveOutput) gives way to its result.
  if (rec?.detail?.backgroundTaskId) el.dataset.bg = '1';
  else { el.querySelector('.body > .term > .out.live')?.remove(); const sv = el.querySelector(':scope > .head .sv.liveline'); if (sv) { sv.classList.remove('liveline'); sv.textContent = ''; sv.title = ''; } }
  if (rec?.detail && !b.is_error) showDetail(el, rec.detail);
  if (!b.is_error) showToolMedia(el, b.content);
  if (name === 'Write' && !b.is_error) { const fp = TOOL.get(el)?.input?.file_path; if (fp && new RegExp(`\\.(${MEDIA_EXT})$`, 'i').test(fp)) showLocalMedia(el.closest('.steps') || el, fp); }
  if (['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'TodoWrite'].includes(name) && !b.is_error) { const td = TOOL.get(el); if (td) { td.output = resultText(b.content); noteEdit(td.input?.file_path || td.input?.notebook_path); } return; }
  let txt = resultText(b.content);
  const td = TOOL.get(el); if (td) { td.output = txt; td.isError = !!b.is_error; }
  if ((name === 'Agent' || name === 'Task') && !b.is_error) { const m = txt.match(/\bagentId: ([\w-]{1,64})/); if (m) S.agentIds.set(m[1], b.tool_use_id); }
  if (!b.is_error) { noteCommits(el, td, txt, rec); noteCd(td?.input?.command); }
  if (txt.length > 30000) txt = txt.slice(0, 30000) + '\n... (truncated)';
  const body = el.querySelector('.body');
  const act = el.querySelector('.as-act .as-body');
  if (act) {
    act.querySelector(':scope > .as-empty')?.remove();
    const r = document.createElement('div'); r.className = 'as-result' + (b.is_error ? ' err' : '');
    // An agent_run answer ends with the subchat's id: that becomes a link, and its steps fill the activity.
    const sub = isAgentRun(name) && txt.match(/\n*\[[^\[\]\n]*?(?:, sessionId (\S+?))?(?:, ended with an error)?\]\s*$/);
    if (sub) { txt = txt.slice(0, sub.index); if (sub[1]) { el.dataset.sub = sub[1]; fillSubchat(el, sub[1]); } }
    r.innerHTML = `<div class="as-lbl">${b.is_error ? 'Error' : 'Result'}${sub && sub[1] ? ` <button class="linkbtn" data-opensub="${esc(sub[1])}">Open subchat</button>` : ''}</div>`;
    r.appendChild(b.is_error ? Object.assign(document.createElement('pre'), { className: 'term err', textContent: txt }) : md(txt));
    act.appendChild(r);
    if (b.is_error) el.classList.add('open');
    const g = el.closest('.steps'); if (g) updateSteps(g);
    return;
  }
  if (name === 'Bash') {
    const pre = body.querySelector('.term'), out = Object.assign(document.createElement('span'), { className: 'out', textContent: txt || '(no output)' });
    const live = pre.querySelector(':scope > .livelbl, :scope > .out.live'); // a background command's output so far stays after its result
    if (live) live.before(out); else pre.appendChild(out);
    if (b.is_error) pre.classList.add('err');
  }
  else body.insertAdjacentHTML('beforeend', `<pre class="term ${b.is_error ? 'err' : ''}">${esc(txt)}</pre>`);
  if (b.is_error) el.classList.add('open');
  const g = el.closest('.steps'); if (g) updateSteps(g);
}
// ---------- subchats ----------
// What the agent of an agent_run step did, read from its own session: its messages and tool
// steps in the step's activity side, like a subagent's. While it runs, the step is matched to its
// session by the brief (GET /api/subchats) and read again every few seconds.
async function fillSubchat(el, id) {
  const body = el.querySelector('.as-act .as-body'); if (!body) return;
  const cur = S.current;
  let data; try { data = await getJSON('/api/session/' + id); } catch { return; }
  if (S.current !== cur) return;
  const msgs = data.messages || [], sig = id + ':' + msgs.length + ':' + JSON.stringify(msgs[msgs.length - 1] || '').length;
  if (el.dataset.subsig === sig) return;
  el.dataset.subsig = sig;
  // The agent is still at work while the pane is read: keep showing its latest step, unless the
  // reader scrolled up to look at an earlier one.
  const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
  body.querySelector(':scope > .as-empty')?.remove();
  let log = body.querySelector(':scope > .sublog');
  if (!log) { log = document.createElement('div'); log.className = 'sublog'; body.prepend(log); }
  log.innerHTML = '';
  let n = 0, lastUse = null;
  for (const m of msgs) for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
    if (b.type === 'tool_result') { applyResult(b, m); continue; }
    if (m.message.role === 'user') continue;
    if (b.type === 'text' && b.text?.trim()) log.appendChild(md(b.text));
    else if (b.type === 'thinking' && b.thinking?.trim()) { const t = document.createElement('div'); t.className = 'subthink'; t.textContent = b.thinking.trim(); log.appendChild(t); }
    else if (b.type === 'tool_use') { const t = makeTool(b); S.toolEls.set(b.id, t); log.appendChild(t); n++; lastUse = b; }
  }
  // The step's own line says how far the agent is and what it is doing now, so it can be followed
  // with the step folded.
  const sv = el.querySelector(':scope > .head .sv');
  if (sv) {
    const li = lastUse ? toolInfo(lastUse.name, lastUse.input) : null;
    const now = data.running ? (li ? `${li.verb} ${String(li.arg || '').split('\n')[0]}`.trim() : 'starting') : '';
    sv.classList.add('subnow');
    sv.textContent = [n ? `${n} step${n > 1 ? 's' : ''}` : '', now].filter(Boolean).join(` ${GL.dot} `);
    sv.title = now;
  }
  if (!data.running) { log.querySelectorAll('.pending').forEach(p => p.remove()); el.dataset.subdone = '1'; } else delete el.dataset.subdone;
  const cnt = el.querySelector('.as-count'); if (cnt) cnt.textContent = (n ? `${n} step${n > 1 ? 's' : ''}` : '') + (data.running ? `${n ? ` ${GL.dot} ` : ''}working` : '');
  if (atEnd) body.scrollTop = body.scrollHeight;
}
async function pollSubchats() {
  const sid = S.current; if (!sid) return;
  // Every agent_run step without an answer yet, whether or not it still shows as running: a step
  // drawn from the transcript, or while the window caught up with a turn already under way (after
  // switching chats and back, a reload, a restart), has no running mark, and its agent may well be
  // at work. One whose agent has ended and was read once is left alone.
  const els = [...$('#thread').querySelectorAll('.tool')].filter(el => isAgentRun(el.dataset.name) && !el.querySelector('.as-act .as-result') && !el.dataset.subdone);
  if (!els.length) return;
  let subs; try { subs = (await getJSON('/api/subchats?session=' + encodeURIComponent(sid))).subchats || []; } catch { return; }
  if (S.current !== sid) return;
  const taken = new Set([...$('#thread').querySelectorAll('.tool[data-sub]')].map(e => e.dataset.sub));
  for (const el of els) {
    let id = el.dataset.sub;
    if (!id) {
      const inp = TOOL.get(el)?.input || {}, brief = String(inp.prompt || '').slice(0, 200);
      const mine = subs.filter(x => !taken.has(x.id) && x.prompt === brief);
      const c = inp.sessionId ? { id: inp.sessionId } : mine.find(x => x.running) || (S.runId ? null : mine[mine.length - 1]);
      if (!c) continue;
      id = el.dataset.sub = c.id; taken.add(id);
    }
    fillSubchat(el, id);
  }
}
setInterval(pollSubchats, 3000);
// A chat an agent CLI is writing to on its own (started from another chat's shell, s.external):
// no turn of Prompter's to follow, so its transcript is read again every few seconds and what is
// new is added, until the process is gone. S.ext: the open chat's id, the messages drawn, and
// whether it was at work when last read.
function extKeys(msgs) { return msgs.map(m => m.uuid || m.k); } // k: the back end's key for a message without a uuid (sessionView.js)
async function pollExternal() {
  const id = S.current, x = S.ext;
  if (!id || S.runId || !x || x.id !== id || x.busy) return;
  const listed = S.sessions.find(s => s.id === id);
  if (!x.live && !(listed && listed.external)) return;
  x.busy = true;
  // The recent part is enough: what is new is at the end (and a long chat's whole record is tens of megabytes).
  let data; try { data = await getJSON('/api/session/' + id + '?tail=1'); } catch { x.busy = false; return; }
  x.busy = false;
  if (S.current !== id || S.runId || S.ext !== x) return;
  const msgs = data.messages || [], keys = extKeys(msgs), th = thread();
  const atEnd = th.scrollHeight - th.scrollTop - th.clientHeight < 80;
  let added = 0;
  S.cost = data.cost || S.cost; S.costMap = data.cost?.perReply || S.costMap;
  fallbackOf(data.older ? data.older.scan.concat(msgs) : msgs);
  msgs.forEach((m, i) => { if (x.keys.has(keys[i])) return; x.keys.add(keys[i]); addMessage(m); added++; });
  x.live = !!data.external;
  if (!x.live) { flushTurnCost(); closeAssistant(); $$('#thread .pending').forEach(p => p.remove()); S.meta = data.meta; if (data.provider) S.meta.provider = data.provider; renderCost(); updateCache(); loadSessions(); }
  setBusyExternal(x.live);
  if (added && atEnd) scrollDown(true);
}
// The working line under the thread, for a chat an outside process is writing to.
function setBusyExternal(on) {
  let el = $('#extWork');
  document.body.classList.toggle('extbusy', !!on);
  if (!on) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement('div'); el.id = 'extWork'; el.className = 'extwork'; el.innerHTML = `${spinHtml()}<span>An agent started from a shell command is working in this chat. It updates here as it goes; you can write once it has finished, or stop it (the Stop button, or Esc).</span>`; }
  if (el.parentNode !== thread() || el.nextSibling) thread().appendChild(el);
}
setInterval(pollExternal, 3000);
document.addEventListener('click', e => { const b = e.target.closest?.('[data-opensub]'); if (b) { e.stopPropagation(); openSession(b.dataset.opensub); } });
// ---------- permission prompts ----------
// The agent CLI asks before a tool call it may not run on its own (the turn's 'permission'
// event): a card in the reply with what the tool wants to do, and Allow once / Always allow /
// Deny. The answer goes to the back end, which passes it to the CLI; the 'permission_result'
// event (the user's answer, or a denial because the turn stopped) turns the card into one line.
// Everything from the tool's input is escaped or set as text.
// Where a prompt's card goes: right after the tool call it is about, so what the agent did after
// the answer comes below the card. The call is looked up among the run's events so far. A chat opened while its turn runs has the whole reply drawn before the
// run's events come through again; steps that followed the call get a group of their own below.
function noteStreamTools(ev) {
  if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) return;
  for (const b of ev.message.content) if (b && /tool_use$/.test(b.type || '') && b.id && !S.streamTools.some(t => t.id === b.id)) S.streamTools.push({ id: b.id, name: b.name, input: JSON.stringify(b.input ?? null), card: false });
}
// The `permission` event comes at once over MCP and nearly always before the `assistant` line with
// its tool_use (the CLI's output is a polled file). With no call of that name yet, the card waits at
// the end of the reply and moves beside its tool row once that is drawn (placeWaiting). In a replay
// the latest call of any name stood in for it, which put a question beside an older step far up
// the chat: a question never takes a stand-in (it always comes with its AskUserQuestion row).
function placeCard(ev, card) {
  // Calls of that name before it may have needed no prompt: the one with this input, else the latest.
  // Not one that has ended (its result is in): a second question of a turn took the first one's row.
  const same = S.streamTools.filter(x => !x.card && x.name === ev.tool && !S.toolEls.get(x.id)?.dataset.done), inp = JSON.stringify(ev.input ?? null);
  // The prompt names its call when the CLI says which (toolUseId). It often comes before the line
  // with that call, but a chat opened while the turn runs has the call drawn from the transcript.
  let own = ev.toolUseId ? S.streamTools.find(x => x.id === ev.toolUseId) : null;
  if (!own && ev.toolUseId && S.toolEls.has(ev.toolUseId)) S.streamTools.push(own = { id: ev.toolUseId, name: ev.tool, input: inp, card: false });
  const t = own || same.find(x => x.input === inp) || same[same.length - 1] || (S.replaying && ev.kind !== 'question' ? S.streamTools[S.streamTools.length - 1] : null);
  const el = t && S.toolEls.get(t.id);
  if (t) t.card = true; else S.cardWait.push(ev);
  if (!el || !el.isConnected || !el.closest('.msg.assistant')) { lastAssistant().appendChild(card); return; }
  const sb = el.parentElement, g = sb.classList.contains('sbody') ? sb.parentElement : null;
  const after = []; if (g) for (let n = el.nextElementSibling; n; n = n.nextElementSibling) after.push(n);
  let at = g || el; while (at.nextElementSibling?.matches('.permask, .qdone, .sysnote.inreply, .mediastrip')) at = at.nextElementSibling;
  at.after(card);
  if (after.length === 1) card.after(after[0]);
  else if (after.length) { const g2 = makeSteps(g.classList.contains('live')); g2.querySelector('.sbody').append(...after); card.after(g2); updateSteps(g2); }
  if (g) { const left = [...sb.children]; if (left.length === 1) g.replaceWith(left[0]); else updateSteps(g); }
}
// After a replay: a prompt still waiting for an answer must be where the chat ends. Placed by a
// guess (its call was not known yet) it can sit in an earlier reply, far above what is on screen.
function surfaceCards() {
  for (const p of S.perms.values()) {
    if (!p.el.classList.contains('permask') || !p.el.isConnected) continue;
    let n = p.el.closest('#thread > .msg')?.nextElementSibling;
    while (n && !n.classList.contains('msg')) n = n.nextElementSibling;
    if (n) lastAssistant().appendChild(p.el);
  }
}
// After an `assistant` event: the cards that waited for their tool row move beside it, and the
// status line, which that row set to the tool's own label, says again that the agent waits for you.
function placeWaiting() {
  if (!S.cardWait.length) return;
  const wait = S.cardWait; S.cardWait = [];
  for (const ev of wait) {
    const p = S.perms.get(ev.id);
    if (!p || !p.el.isConnected || !p.el.classList.contains('permask')) continue; // answered, or the chat was left
    if (!S.streamTools.some(x => !x.card && x.name === ev.tool && !S.toolEls.get(x.id)?.dataset.done)) { S.cardWait.push(ev); continue; }
    p.el.remove(); placeCard(ev, p.el);
    setWork('Waiting for your answer');
  }
}
const permArg = ev => { const inp = ev.input || {}; return String(typeof inp.command === 'string' ? inp.command : toolInfo(ev.tool, inp).arg || '').split('\n')[0]; };
// A question from the agent (AskUserQuestion; the event's kind is 'question'): the same event and
// answer route as a permission prompt, shown as what it is. A question lists its options to
// click and a field for an answer of your own; an option's preview shows under the list while it
// is picked or pointed at. A click picks an option and Send answer sends it (a double click picks
// and sends), so a slip of the pointer is not an answer. Several questions are shown one at a time,
// with Previous and Next, and Send on the last one. Skip tells the agent to carry on without an
// answer. Once answered, the card shows every question with its answer and stays in the chat.
// What you picked and typed in a question that is still open, by its id: the card is built again
// when you leave the chat and come back, and gets these back.
const QDRAFTS = new Map();
function addQuestion(ev, runId, questions) {
  const d = document.createElement('div'); d.className = 'permask qask';
  d.setAttribute('role', 'group'); d.setAttribute('aria-label', 'Question from the agent');
  const many = questions.length > 1;
  const optsOf = q => (Array.isArray(q.options) ? q.options : []).filter(o => o && typeof o.label === 'string' && o.label);
  d.innerHTML = questions.map((q, i) => {
    const opts = optsOf(q);
    // Previews sit beside the options in a box as tall as the tallest one, so showing another
    // preview never moves the options under the pointer.
    const pv = opts.map(o => (typeof o.preview === 'string' ? o.preview : '')), lines = Math.min(14, Math.max(0, ...pv.map(t => (t ? t.split('\n').length : 0)))); // 0: no option has a preview, so no box
    return `<div class="qq" data-q="${i}" ${i ? 'hidden' : ''}>
      <div class="qt">${q.header ? `<em>${esc(q.header)}</em>` : ''}<span>${esc(q.question)}</span></div>
      <div class="qbody ${lines ? 'haspv' : ''}"><div class="qopts" role="${q.multiSelect ? 'group' : 'radiogroup'}">${opts.map((o, j) => `<button class="qopt" data-o="${j}" role="${q.multiSelect ? 'checkbox' : 'radio'}" aria-checked="false"><span class="qmark ${q.multiSelect ? 'multi' : ''}"></span><span class="ql"><b>${esc(o.label)}</b>${o.description ? `<small>${esc(o.description)}</small>` : ''}</span></button>`).join('')}</div>${lines ? `<pre class="qprev" style="min-height:calc(${lines} * 1.45em + 18px)"></pre>` : ''}</div>
      ${q.multiSelect ? '<div class="note">Pick any that apply.</div>' : ''}
      <input class="fi qother" maxlength="2000" placeholder="${opts.length ? 'Or type your own answer' : 'Type your answer'}" aria-label="Your own answer">
    </div>`;
  }).join('') + `<div class="permacts">${many ? '<button class="pill" data-qa="prev">Previous</button>' : ''}<button class="pill primary" data-qa="next" disabled>Send answer</button><span class="note qhint"></span><span class="sp"></span><button class="pill" data-qa="skip" title="Tell the agent to carry on without an answer">Skip${many ? ' all' : ''}</button></div>`;
  const blocks = [...d.querySelectorAll('.qq')];
  const labels = questions.map(q => optsOf(q).map(o => o.label));
  let at = 0;
  const draft = QDRAFTS.get(ev.id);
  if (draft) {
    blocks.forEach((b, i) => {
      b.querySelector('.qother').value = String(draft.own[i] || '');
      (draft.on[i] || []).forEach(j => { const o = b.querySelector(`.qopt[data-o="${j}"]`); if (o) { o.classList.add('on'); o.setAttribute('aria-checked', 'true'); } });
    });
    at = Math.max(0, Math.min(questions.length - 1, draft.at | 0));
  }
  const keep = () => {
    QDRAFTS.delete(ev.id); // back in as the newest
    QDRAFTS.set(ev.id, { at, own: blocks.map(b => b.querySelector('.qother').value), on: blocks.map(b => [...b.querySelectorAll('.qopt.on')].map(o => +o.dataset.o)) });
    if (QDRAFTS.size > 50) QDRAFTS.delete(QDRAFTS.keys().next().value);
  };
  // One question's answer: your own text when there is some (added to the picks of a multi-select), else the picked label(s).
  const answerOf = i => {
    const picked = [...blocks[i].querySelectorAll('.qopt.on')].map(b => labels[i][+b.dataset.o]);
    const own = blocks[i].querySelector('.qother').value.trim();
    return (questions[i].multiSelect ? [...picked, ...(own ? [own] : [])] : own ? [own] : picked).join(', ');
  };
  const last = () => at === questions.length - 1;
  const sync = () => {
    const busy = d.classList.contains('sending'), next = d.querySelector('[data-qa="next"]'), prev = d.querySelector('[data-qa="prev"]');
    blocks.forEach((b, i) => { b.hidden = i !== at; });
    next.textContent = !last() ? 'Next' : many ? 'Send answers' : 'Send answer';
    // Next needs this question answered; Send needs them all (an earlier one may have been cleared).
    next.disabled = busy || !answerOf(at) || (last() && questions.some((q, i) => !answerOf(i)));
    if (prev) prev.disabled = busy || at === 0;
    d.querySelector('.qhint').textContent = many ? `Question ${at + 1} of ${questions.length}` : '';
    keep();
  };
  // The preview of the option pointed at, else of the one picked, else of the first one that has
  // one. The box is always there and keeps its size: only its text changes.
  const showPreview = (i, j) => {
    const pre = blocks[i].querySelector('.qprev'); if (!pre) return;
    const opts = optsOf(questions[i]), has = k => typeof opts[k]?.preview === 'string' && !!opts[k].preview;
    if (j == null) { const on = blocks[i].querySelector('.qopt.on'); j = on ? +on.dataset.o : opts.findIndex((o, k) => has(k)); }
    const text = has(j) ? opts[j].preview : '';
    if (pre.textContent !== text) pre.textContent = text;
    pre.classList.toggle('none', !text);
    blocks[i].querySelectorAll('.qopt').forEach(b => b.classList.toggle('pv', +b.dataset.o === j && !!text));
  };
  const go = n => { at = Math.max(0, Math.min(questions.length - 1, n)); sync(); (blocks[at].querySelector('.qopt.on') || blocks[at].querySelector('.qopt') || blocks[at].querySelector('.qother'))?.focus({ preventScroll: true }); };
  const post = async body => {
    d.classList.add('sending'); d.querySelectorAll('button, input').forEach(b => { b.disabled = true; });
    try { await postJSON(`/api/run/${runId}/permission`, { id: ev.id, ...body }); }
    catch (err) { d.classList.remove('sending'); d.querySelectorAll('button, input').forEach(b => { b.disabled = false; }); sync(); toast(err.message); }
  };
  const send = () => { const open = questions.findIndex((q, i) => !answerOf(i)); if (open >= 0) { go(open); return; } post({ allow: true, answers: Object.fromEntries(questions.map((q, i) => [q.question, answerOf(i)])) }); };
  const forward = () => { if (!answerOf(at)) return; if (last()) send(); else go(at + 1); };
  d.onclick = e => {
    const a = e.target.closest('[data-qa]');
    if (a) { if (a.dataset.qa === 'skip') post({ allow: false }); else if (a.dataset.qa === 'prev') go(at - 1); else forward(); return; }
    const o = e.target.closest('.qopt'); if (!o) return;
    const i = +o.closest('.qq').dataset.q, multi = !!questions[i].multiSelect;
    if (!multi) { blocks[i].querySelectorAll('.qopt').forEach(b => { if (b !== o) { b.classList.remove('on'); b.setAttribute('aria-checked', 'false'); } }); blocks[i].querySelector('.qother').value = ''; }
    const on = multi ? !o.classList.contains('on') : true;
    o.classList.toggle('on', on); o.setAttribute('aria-checked', String(on));
    showPreview(i); sync();
  };
  // A double click on an option of a single-choice question picks it and answers (moves on).
  d.ondblclick = e => { const o = e.target.closest('.qopt'); if (o && !questions[+o.closest('.qq').dataset.q].multiSelect) forward(); };
  d.oninput = e => {
    const inp = e.target.closest('.qother'); if (!inp) return;
    // Your own text replaces the pick of a single-choice question.
    const i = +inp.closest('.qq').dataset.q;
    if (!questions[i].multiSelect && inp.value.trim()) { blocks[i].querySelectorAll('.qopt.on').forEach(b => { b.classList.remove('on'); b.setAttribute('aria-checked', 'false'); }); showPreview(i); }
    sync();
  };
  d.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing && e.target.closest('.qother')) { e.preventDefault(); forward(); } };
  d.onmouseover = d.onfocusin = e => { const o = e.target.closest?.('.qopt'); if (o) showPreview(+o.closest('.qq').dataset.q, +o.dataset.o); };
  d.onmouseout = d.onfocusout = e => { const o = e.target.closest?.('.qopt'); if (o) showPreview(+o.closest('.qq').dataset.q); };
  blocks.forEach((b, i) => showPreview(i));
  sync();
  S.perms.set(ev.id, { el: d, tool: 'AskUserQuestion', question: true, questions, arg: '', rule: null, work: S.work });
  placeCard(ev, d);
  // As wide as its widest question needs and no wider, and the same for every question, so the
  // card does not change width while stepping through them.
  blocks.forEach(b => { b.hidden = false; });
  const w = Math.ceil(d.getBoundingClientRect().width);
  if (w) d.style.width = w + 'px';
  sync();
  setWork('Waiting for your answer');
  scrollDown();
}
function addPermission(ev, runId) {
  if (typeof ev.id !== 'string' || S.perms.get(ev.id)?.el.isConnected) return;
  const tool = String(ev.tool || 'tool'), inp = ev.input && typeof ev.input === 'object' ? ev.input : {};
  const qs = ev.kind === 'question' && Array.isArray(inp.questions) ? inp.questions.filter(q => q && typeof q.question === 'string' && q.question) : [];
  if (qs.length && qs.length === inp.questions.length) return addQuestion(ev, runId, qs);
  const d = document.createElement('div'); d.className = 'permask';
  d.setAttribute('role', 'group'); d.setAttribute('aria-label', `Permission request: ${tool}`);
  const body = tool !== 'Bash' && typeof inp.command === 'string' ? `<pre class="term"><span class="cmd">${esc(inp.command)}</span></pre>` : toolBody(tool, inp).html;
  d.innerHTML = `<div class="tool open"><div class="head" tabindex="0">${icon(toolInfo(tool, inp).ic, 'i ico')}<span class="verb">${tool === 'ExitPlanMode' ? 'Approve this plan?' : `Allow ${esc(tool)}?`}</span><span class="arg">${esc(permArg(ev))}</span>${icon('chev', 'i chev')}</div><div class="body">${body}</div></div>`
    + `<div class="permacts"><button class="pill primary" data-pa="once">Allow once</button><button class="pill" data-pa="turn" title="Allow this and every other tool call the agent asks about until this reply ends (questions still wait for you)">Allow all this turn</button>${!ev.rule ? '' : ev.scope === 'session' ? '<button class="pill" data-pa="always" title="Calls this rule matches are not asked about again in this session">Always allow in this session</button>' : ev.scope === 'folder' ? '<button class="pill" data-pa="always" title="Calls this rule matches are not asked about again in this folder">Always allow in this folder</button>' : `<button class="pill" data-pa="always" title="${ev.scope === 'folder' ? 'Calls this rule matches are not asked about again in this folder' : `Adds this rule${PROV().permissionRuleFile ? ' to ' + esc(PROV().permissionRuleFile) : ''} in the session folder, so the CLI stops asking for calls it matches`}">Always allow in this folder</button>`}<input class="fi" maxlength="500" placeholder="Reason for denying (optional)" aria-label="Reason for denying (optional)"><button class="pill danger" data-pa="deny">Deny</button></div>`
    + (!ev.rule ? '' : ev.scope === 'session' ? `<div class="note">Always allow stops asking about <code>${esc(ev.rule)}</code> for the rest of this session.</div>` : ev.scope === 'provider' ? `<div class="note">Always allow makes <code>${esc(ev.rule)}</code> a rule of ${esc(PROV().displayName || 'the agent')}: commands that start with it run without asking, in every folder.</div>` : ev.scope === 'folder' ? `<div class="note">Always allow stops asking about <code>${esc(ev.rule)}</code> in this folder.</div>` : ev.scope === 'folder' ? `<div class="note">Always allow stops asking about <code>${esc(ev.rule)}</code> in this folder.</div>` : `<div class="note">Always allow adds the rule <code>${esc(ev.rule)}</code> ${PROV().permissionRuleFile ? `to this folder's ${esc(PROV().permissionRuleFile)}` : 'for this folder'}.</div>`);
  const head = d.querySelector('.head'); head.onclick = () => head.parentElement.classList.toggle('open');
  const reason = d.querySelector('input');
  // Bypass permissions: the server allows it by itself at ev.autoAt unless you deny or hold it.
  let hold = () => {};
  if (ev.autoAt > Date.now()) {
    const bar = document.createElement('div'); bar.className = 'note permauto';
    bar.innerHTML = '<span></span><button class="linkbtn" type="button">Wait for me</button>';
    d.appendChild(bar);
    const tick = () => {
      if (!d.isConnected || !bar.isConnected) return clearInterval(timer);
      bar.firstChild.textContent = `Bypass permissions is on: this runs by itself in ${Math.max(0, Math.ceil((ev.autoAt - Date.now()) / 1000))}s unless you deny it.`;
    };
    const timer = setInterval(tick, 500); setTimeout(tick, 0);
    hold = () => { if (bar.isConnected) { bar.remove(); postJSON(`/api/run/${runId}/permission`, { id: ev.id, hold: true }).catch(() => {}); } };
    bar.querySelector('button').onclick = hold;
    reason.addEventListener('input', hold);
  }
  const send = async pa => {
    const btns = [...d.querySelectorAll('[data-pa]')];
    btns.forEach(b => { b.disabled = true; });
    try { await postJSON(`/api/run/${runId}/permission`, { id: ev.id, allow: pa !== 'deny', always: pa === 'always', turn: pa === 'turn', message: pa === 'deny' ? reason.value : '' }); }
    catch (err) { btns.forEach(b => { b.disabled = false; }); toast(err.message); }
  };
  d.onclick = e => { const b = e.target.closest('[data-pa]'); if (b) send(b.dataset.pa); };
  reason.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); send('deny'); } };
  S.perms.set(ev.id, { el: d, tool, arg: permArg(ev), rule: ev.rule || null, work: S.work });
  placeCard(ev, d);
  setWork('Waiting for your answer');
  scrollDown();
}
function settlePermission(ev) {
  QDRAFTS.delete(ev.id);
  const p = S.perms.get(ev.id); if (!p || !p.el.classList.contains('permask')) return;
  const allow = ev.behavior === 'allow';
  const n = document.createElement('div');
  if (p.question) {
    // The questions with what you answered, one line each; or that it was skipped or lost.
    const ans = allow && ev.answers && typeof ev.answers === 'object' ? ev.answers : null;
    n.className = 'qdone';
    n.innerHTML = ans ? p.questions.map(q => `<div class="qdq"><div class="qdt"><span class="dot ok"></span>${q.header ? `<em>${esc(q.header)}</em>` : ''}<span>${esc(q.question)}</span></div><div class="qda">${esc(String(ans[q.question] ?? '').slice(0, 2000))}</div></div>`).join('')
      : `<div class="sysnote inreply"><span class="dot"></span><span class="st">${ev.skipped ? 'Question skipped' : 'Question not answered'}</span><span class="sm">${ev.skipped ? '' : esc(String(ev.message || '').slice(0, 300))}</span></div>`;
  } else {
  const text = allow ? (ev.always && p.rule ? p.rule : p.arg) : String(ev.message || '');
  n.className = 'sysnote inreply';
  n.innerHTML = `<span class="dot ${allow ? 'ok' : 'bad'}"></span><span class="st">${allow ? (ev.always ? 'Always allowed' : ev.auto ? 'Allowed by itself (Bypass permissions)' : ev.turn ? 'Allowed (all this turn)' : 'Allowed') : 'Denied'} ${esc(p.tool)}</span><span class="sm" title="${esc(text)}">${esc(text.slice(0, 300))}</span>`;
  }
  p.el.replaceWith(n); p.el = n;
  // An approved plan ends the read-only part: the chat's mode moves on with the agent's, where the provider has that mode.
  if (allow && p.tool === 'ExitPlanMode' && !S.replaying && curPerm() === 'plan' && permModes().some(m => m.id === 'acceptEdits')) setPerm('acceptEdits');
  if (![...S.perms.values()].some(x => x.el.classList.contains('permask'))) setWork(p.work || 'Thinking');
}
const thread = () => S.renderTarget || $('#thread');
// Stick to the bottom: while you're at the bottom (within a few px), the thread stays there as it
// grows or the view shrinks: streamed text, image previews loading, the status line moving, the
// message box growing or the queue row appearing. Scrolling up releases it; reaching the bottom
// (or sending) sets it again. A ResizeObserver catches every size change, not just the ones the
// code knows about.
S.stick = true;
const atBottom = m => m.scrollHeight - m.scrollTop - m.clientHeight < 24;
const nearBottom = () => S.stick;
const scrollDown = force => { const m = $('#msgs'); if (force) S.stick = true; if (S.stick) m.scrollTop = m.scrollHeight; };
{
  const m = $('#msgs');
  let lastTop = 0;
  m.addEventListener('scroll', () => {
    // Only a move up by the user releases it; growth below never fires scroll events.
    if (m.scrollTop < lastTop - 2 && !atBottom(m)) S.stick = false;
    else if (atBottom(m)) S.stick = true;
    lastTop = m.scrollTop;
  }, { passive: true });
  const follow = () => { if (S.stick) m.scrollTop = m.scrollHeight; lastTop = m.scrollTop; };
  const ro = new ResizeObserver(follow);
  ro.observe(m); ro.observe($('#thread'));
}
// CLI-injected notices (background task finished, etc.) show as one quiet line, not a bubble:
// what ended ("Agent finished"), its name, and when (ts: the record's time, else now when live).
function sysNotice(text, ts) {
  const m = String(text).match(/^\s*<task-notification>([\s\S]*)<\/task-notification>/);
  if (!m) return null;
  const pick = tag => (m[1].match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1] || '';
  const status = pick('status'), summary = pick('summary').replace(/\s+/g, ' ').trim();
  // What happened, and to what: 'Agent "Survey the PRs" finished' -> "Agent finished" + the name;
  // 'Background command "Deploy" completed (exit code 0)' -> "Command completed" + the name;
  // 'Monitor event: "cloud box"' -> "Monitor event" + the name + the line the monitor wrote.
  let st = `Background task ${status || 'update'}`, sm = summary, more = '', bad = !!status && status !== 'completed';
  const ev = /^Monitor event: "(.+)"$/.exec(summary), s = /^([\w ]+?) "(.+)" (\w[^"]*)$/.exec(summary);
  if (ev) { st = 'Monitor event'; sm = ev[1]; more = pick('event').replace(/\s+/g, ' ').trim(); }
  else if (s) {
    const code = /\(exit code (-?\d+)\)\s*$/.exec(s[3]);
    const what = s[1].replace(/^Background /, ''), did = s[3].replace(/\s*\(exit code -?\d+\)\s*$/, '');
    st = `${what[0].toUpperCase()}${what.slice(1)} ${did}`; sm = s[2];
    if (code && code[1] !== '0') { more = `exit ${code[1]}`; bad = true; }
  }
  const at = Date.parse(ts || '') || (S.replaying ? 0 : Date.now());
  const d = document.createElement('div'); d.className = 'sysnote tasknote';
  d.dataset.nkey = `${st}\n${sm}`;
  d.innerHTML = `<span class="dot ${bad ? 'bad' : status ? 'ok' : ''}"></span><span class="st">${esc(st)}</span><span class="sm" title="${esc(sm)}">${esc(sm.slice(0, 160))}</span>${more ? `<span class="nmore" title="${esc(more.slice(0, 2000))}">${esc(more.slice(0, 240))}</span>` : ''}<span class="ncount"></span>${at ? replyTime(at) : ''}`;
  return d;
}
// The same notice again right after itself (a monitor that reports every few minutes) is one
// line with a count: the newest one's text and time, not a column of the same words.
function mergeNotice(prev, n) {
  if (!prev || !prev.classList.contains('tasknote') || prev.dataset.nkey !== n.dataset.nkey) return false;
  const count = (Number(prev.dataset.ncount) || 1) + 1;
  prev.innerHTML = n.innerHTML; prev.dataset.ncount = count;
  const c = prev.querySelector('.ncount'); c.textContent = `${GL.times}${count}`; c.title = `${count} in a row; this is the newest`;
  return true;
}
// The message a wake-up sends (src/server/wakes.js: wakeMessage, checkInMessage): one quiet line
// like a finished task (what happened, what it waited for, a short status, the time), not a
// message of yours; the command, its output and the agent's note to itself open below it.
const WAKE_RE = /^\[Prompter (wake-up|check-in)\]\nReason: ([^\n]*)\n([^\n]*)\n?([\s\S]*)$/;
const shortDelay = t => t.replace(/ seconds?\b/g, 's').replace(/ minutes?\b/g, ' min').replace(/ hours?\b/g, ' h');
function wakeStatus(kind, line) {
  let m;
  if (kind === 'check-in' && (m = /^Still running after (.+?); it gives up (.+?) from now/.exec(line))) return { cls: 'run', text: `running ${shortDelay(m[1])}, gives up in ${shortDelay(m[2])}` };
  if ((m = /ended with exit code (-?\d+)/.exec(line))) return m[1] === '0' ? { cls: 'ok', text: 'done, exit 0' } : { cls: 'bad', text: `failed, exit ${m[1]}` };
  if ((m = /did not end within (.+?) and was stopped/.exec(line))) return { cls: 'bad', text: `timed out after ${shortDelay(m[1])}` };
  if (/could not be run/.test(line)) return { cls: 'bad', text: 'could not be run' };
  if (/was stopped: Prompter quit/.test(line)) return { cls: 'bad', text: 'stopped when Prompter quit' };
  if ((m = /^The (.+?) you asked to wait (is over|ended while)/.exec(line))) return { cls: 'ok', text: `${shortDelay(m[1])} wait is over` };
  return { cls: '', text: line };
}
function wakeNote(text, ts) {
  const m = WAKE_RE.exec(String(text)); if (!m) return null;
  const rest = m[4].trim(), st = wakeStatus(m[1], m[3]);
  const at = Date.parse(ts || '') || (S.replaying ? 0 : Date.now());
  const d = document.createElement(rest ? 'details' : 'div'); d.className = `sysnote wakenote ${st.cls}`;
  d.innerHTML = `<${rest ? 'summary' : 'div'} class="wrow">${icon('clock')}<span class="st">${m[1] === 'check-in' ? 'Checked in' : 'Woke up'}</span><span class="sm" title="${esc(m[2])}">${esc(m[2])}</span><span class="ws" title="${esc(m[3])}">${esc(st.text)}</span>${at ? replyTime(at) : '<span class="btime"></span>'}${rest ? icon('chev', 'i chev') : ''}</${rest ? 'summary' : 'div'}>${rest ? `<pre class="term">${esc(rest)}</pre>` : ''}`;
  return d;
}
// The message "Run" on a command sends for you (runInTerminal): shown as the command and its
// output in a terminal block, not as the Markdown the agent gets.
const TERM_RUN_RE = /^I ran this in the terminal:\n```\n([\s\S]*?)\n```\nTerminal output( \(last 60 lines\))?:\n```\n([\s\S]*)\n```\s*$/;
function termRunHtml(text) {
  const m = TERM_RUN_RE.exec(String(text)); if (!m) return null;
  const out = m[3] === '(no output)' ? '' : m[3];
  return `<div class="bubble trun"><div class="trh">${icon('terminal')}<span>You ran this in the terminal</span>${m[2] ? '<small>last 60 lines of output</small>' : ''}</div><pre class="term"><span class="cmd">${esc(m[1].split('\n').map(l => '$ ' + l).join('\n'))}</span>${out ? `<span class="out">${esc(out)}</span>` : ''}</pre>${out ? '' : '<div class="trn">No output</div>'}</div>`;
}
// What Prompter told the agent about syncing the chat's repositories before the message
// (routes.js syncNote): one line above the message, not part of it.
const SYNC_RE = /^<prompter-sync>\n([\s\S]*?)\n<\/prompter-sync>\n\n/;
function syncLine(lines) {
  const y = PSync.summary(lines);
  const n = document.createElement('div'); n.className = 'sysnote';
  n.innerHTML = `<span class="dot ${y.bad ? 'bad' : 'ok'}"></span><span class="st">${y.bad ? 'Not in sync with upstream' : 'Synced with upstream'}</span><span class="sm" title="${esc(y.tip)}">${esc(y.text)}</span>`;
  return n;
}
function userBubble(text, rec) {
  const sm = SYNC_RE.exec(String(text || ''));
  if (sm) { const f = document.createDocumentFragment(); f.append(syncLine(sm[1].split('\n')), userBubble(text.slice(sm[0].length), rec)); return f; }
  const n = sysNotice(text, rec?.ts) || wakeNote(text, rec?.ts); if (n) return n;
  const d = document.createElement('div'); d.className = 'msg user';
  d.tabIndex = -1; d.setAttribute('role', 'article'); d.setAttribute('aria-label', 'Your message');
  const { body, files } = splitAttachments(text);
  const am = agentMsg(body);
  d.innerHTML = `${termRunHtml(body) || (am ? `<div class="bubble"><small class="toagent">To agent: ${esc(am.title)}</small>${esc(am.text)}</div>` : `<div class="bubble">${esc(body)}</div>`)}${files.length ? `<div class="uatt">${files.map(attChipHtml).join('')}</div>` : ''}`;
  if (files.length) { d.classList.add('hasatt'); hydrateAttChips(d); }
  META.set(d, { text, uuid: rec?.uuid || null, parentUuid: rec?.parentUuid || null, ts: rec?.ts || null });
  return d;
}
// The reply in progress. The "Working..." line sits below it while a turn runs (it is moved to
// the end after every event), so it is looked past: otherwise each tool step after it would
// start a bubble of its own.
// The thread's last element, not counting the "Working..." line.
function lastItem() { const l = thread().lastElementChild; return l && l.id === 'working' ? l.previousElementSibling : l; }
function lastAssistant() {
  const w = $('#working');
  const last = lastItem();
  if (last && last.classList.contains('assistant') && !last.dataset.closed) return last;
  const d = document.createElement('div'); d.className = 'msg assistant';
  d.tabIndex = -1; d.setAttribute('role', 'article'); d.setAttribute('aria-label', `${PROV().assistantName}'s reply`);
  META.set(d, { records: [], uuids: [] });
  if (w && w.parentElement === thread()) thread().insertBefore(d, w); else thread().appendChild(d);
  return d;
}
function thinkPreview(text) { return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140); }
function addThinking(c, text, live) {
  // Expanded unless the user chose collapsed (Settings, or the thinking card's context menu).
  const t = document.createElement('div'); t.className = 'thinking' + (live ? ' live' : '') + (CFG.thinkingOpen !== false ? ' open' : '');
  t.innerHTML = `<div class="head"><span class="tico">${icon('spark')}</span><span class="tlabel">${live ? 'Thinking' : 'Thought process'}</span><span class="prev"></span><span class="sp"></span>${icon('chev', 'i chev')}</div><div class="body"></div>`;
  t.querySelector('.head').onclick = () => t.classList.toggle('open');
  setThinking(t, text);
  c.appendChild(t); return t;
}
function setThinking(t, text) {
  t.querySelector('.body').textContent = String(text || '').trim();
  t.querySelector('.prev').textContent = thinkPreview(text);
}
// The CLI often streams thinking without its text (only a signature). An empty row would just
// say "Thinking" with nothing to open, so it is dropped once it settles empty.
/** Expanded or collapsed by default; applies to the cards already shown too. */
function setThinkingDefault(open) {
  CFG.thinkingOpen = !!open; saveCfg();
  for (const t of document.querySelectorAll('#thread .thinking')) t.classList.toggle('open', !!open);
}
function settleThinking(t) {
  if (!t) return;
  if (!t.querySelector('.body').textContent.trim()) { t.remove(); return; }
  t.classList.remove('live'); if (CFG.thinkingOpen === false) t.classList.remove('open');
  t.querySelector('.tlabel').textContent = 'Thought process';
}
const isNoise = t => !t || /^\s*<(system-reminder|local-command|command-|bash-)/.test(t) || t.startsWith('Caveat:');
const seen = k => { if (S.seen.has(k)) return true; S.seen.add(k); return false; };
function closeAssistant() {
  const last = lastItem();
  if (last && last.classList.contains('assistant') && !last.dataset.closed) {
    // A reply that never showed anything (only empty text or signature-only thinking): no bubble.
    for (const m of last.querySelectorAll(':scope > .md')) if (!m.textContent.trim() && !m.querySelector('img, video, audio, hr, table, pre')) m.remove();
    if (!last.children.length) { last.remove(); return false; }
    last.dataset.closed = '1';
    // Woken by a background task and nothing said: its notices are plain lines, not a bubble of them.
    if ([...last.children].every(c => c.classList.contains('tasknote'))) last.classList.add('notesonly');
    const text = [...last.querySelectorAll(':scope > .md')].map(m => m.innerText).join('\n\n');
    const f = document.createElement('div'); f.className = 'bfoot';
    // When the reply came through: its last message's time from the transcript, else now (live).
    const recs = META.get(last)?.records || [], ts = Date.parse(recs.length ? recs[recs.length - 1].ts : '') || (S.replaying ? 0 : Date.now());
    f.innerHTML = `<span class="bmeta"></span><span class="sp"></span>${text ? `<button class="copy">${icon('copy')}Copy</button>` : ''}${ts ? replyTime(ts) : ''}`;
    if (text) f.querySelector('button.copy').onclick = () => copyText(text);
    last.appendChild(f);
  }
}
// The time at the right of a reply's footer: the clock time (with the day when not today); the
// full date and how long ago in its tooltip, worked out when the pointer reaches it.
function replyTime(ms) {
  const d = new Date(ms), hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = d.toDateString() === new Date().toDateString() ? '' : d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) }) + ', ';
  return `<span class="btime" data-at="${ms}">${esc(day + hm)}</span>`;
}
document.addEventListener('mouseover', e => {
  const t = e.target.closest?.('.btime'); if (!t) return;
  const ms = Number(t.dataset.at), a = ago(ms);
  t.title = `${new Date(ms).toLocaleString()} (${a === 'now' ? 'just now' : a + ' ago'})`;
});
function setTurnMeta(html) {
  const bubbles = thread().querySelectorAll('.msg.assistant');
  const b = bubbles[bubbles.length - 1];
  const last = lastItem();
  // only if that bubble belongs to the turn that just ended (nothing but notices after it)
  let ok = !!b, el = b;
  while (ok && el && el !== last) { el = el.nextElementSibling; if (el && el.classList.contains('user')) ok = false; }
  const slot = ok && b.querySelector(':scope > .bfoot .bmeta');
  if (slot) slot.innerHTML = html;
  else thread().insertAdjacentHTML('beforeend', `<div class="turnmeta">${html}</div>`);
}
// A model ID read by the provider's own pattern (modelIdPattern: a regular expression with the
// named groups family, major, minor, long), or null when it has none or the ID is not of that form.
function modelIdParts(id) {
  const pat = PROV().modelIdPattern; if (!pat) return null;
  try { const m = new RegExp(pat, 'i').exec(String(id || '')); return m && m.groups && m.groups.family ? m.groups : null; } catch { return null; }
}
// The exact model a reply used: the version from its ID where the provider's IDs carry one
// ("Opus 5.5": the model list's label is often just the family), "1M" for the long-context
// variant; anything else as the model list names it.
function exactModel(id) {
  const v = String(id || ''), g = modelIdParts(v);
  if (!g || !g.major) return v ? prettyModel(v) : prettyModel('');
  return `${g.family[0].toUpperCase()}${g.family.slice(1)} ${g.major}${g.minor ? '.' + g.minor : ''}${g.long ? ' 1M' : ''}`;
}
// A reply's footer: its models, how long it took (live turns), and what this reply alone cost:
// % of the plan limit with $ in brackets (Settings > Conversation cost shows), priced per message
// from the transcript (S.costMap), never the CLI's session total.
function turnFootHtml(b) {
  const recs = (META.get(b)?.records || []).filter(r => r.model && r.model !== '<synthetic>');
  const models = [...new Set(recs.map(r => r.model))];
  const byModel = {};
  for (const r of recs) { const usd = S.costMap?.[r.id]; if (usd > 0) byModel[r.model] = (byModel[r.model] || 0) + usd; }
  const usd = Object.values(byModel).reduce((a, x) => a + x, 0);
  const mode = costMode() === 'off' ? 'off' : costMode();
  const chip = usd > 0 ? PLogic.costChip({ mode, usd, share: S.plan ? PLogic.planShare(S.plan.limits, byModel) : null, billing: S.plan?.billing }) : null;
  const parts = [esc((models.length ? models : [S.runModel]).filter(Boolean).map(exactModel).join(', '))];
  if (b.dataset.dur) parts.push(`${(Number(b.dataset.dur) / 1000).toFixed(1)}s`);
  if (chip) parts.push(`<span title="${esc(chip.title.replace('this conversation', 'this reply'))}">${esc(chip.text)}</span>`);
  return parts.filter(Boolean).join(` ${GL.dot} `);
}
function lastBubble() { const l = lastItem(); return l && l.classList.contains('assistant') ? l : null; }
// Loaded history: each reply's footer once its records are in.
function flushTurnCost() {
  const t = S.turnCost; S.turnCost = null;
  if (!t || !t.usd) return;
  const b = lastBubble(); if (!b) return;
  if (closeAssistant() === false) return;
  setTurnMeta(turnFootHtml(b));
}
// A live turn's footer again once the per-reply costs (fetched after every turn) are in.
function refreshTurnFoot() {
  const bubbles = thread().querySelectorAll('.msg.assistant');
  const b = bubbles[bubbles.length - 1];
  const slot = b && b.querySelector(':scope > .bfoot .bmeta');
  if (slot) slot.innerHTML = turnFootHtml(b);
}
// Text the CLI injects as a "user" message: a skill's instructions (and other meta text). Never
// shown as something you sent: skill text goes inside the Skill step that loaded it.
const SKILL_RE = /^\s*Base directory for this skill:/;
const userTextOf = rec => { const c = rec.message?.content; return typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b.type === 'text').map(b => b.text).join('\n') : ''; };
const STOPPED_RE = /^\s*\[Request interrupted by user[^\]]*\]\s*$/;
function isInjected(rec) {
  if (rec.meta) return true;
  if (STOPPED_RE.test(userTextOf(rec))) return true;
  const c = rec.message?.content;
  if (Array.isArray(c) && c.some(b => b.type === 'tool_result')) return false;
  return SKILL_RE.test(userTextOf(rec));
}
// The quiet line for a reply that was stopped. A stop is reported twice while it happens (the
// CLI's marker message and the turn's result): one line, the later words when they say more.
function stoppedLine(why) {
  const w = $('#working'), prev = w && w.parentElement === thread() ? w.previousElementSibling : thread().lastElementChild;
  if (prev && prev.classList.contains('stopnote')) { if (why !== 'Stopped') prev.querySelector('.st').textContent = why; return; }
  const d = document.createElement('div'); d.className = 'sysnote stopnote';
  d.innerHTML = `<span class="dot"></span><span class="st">${esc(why)}</span>`;
  if (w && w.parentElement === thread()) thread().insertBefore(d, w); else thread().appendChild(d);
}
function showInjected(rec) {
  const text = userTextOf(rec);
  if (!text.trim()) return;
  // The CLI's marker for a reply you stopped: the same quiet line as a live stop.
  if (STOPPED_RE.test(text)) { if (!seen('x:' + (rec.uuid || ''))) { closeAssistant(); stoppedLine('Stopped'); } return; }
  if (!SKILL_RE.test(text)) { addNotice(text, rec.ts); return; }
  // The Skill step this belongs to: by id, else the latest Skill step.
  let el = rec.source && S.toolEls.get(rec.source);
  if (!el) for (const t of [...S.toolEls.values()].reverse()) if (t.dataset.name === 'Skill') { el = t; break; }
  if (!el || seen('k:' + (rec.uuid || text.length + text.slice(0, 40)))) return;
  const body = el.querySelector('.body'); if (!body || body.querySelector(':scope > .skilltext')) return;
  const box = document.createElement('details'); box.className = 'skilltext';
  const dir = (text.match(/Base directory for this skill:\s*(.+)/) || [])[1];
  box.innerHTML = `<summary>Skill instructions${dir ? ` <small>${esc(tilde(dir.trim()))}</small>` : ''}</summary>`;
  box.appendChild(md(text.replace(/^\s*Base directory for this skill:[^\n]*\n+/, '')));
  body.appendChild(box);
}
// A CLI notice (a background task finished): not a message from you, so it doesn't end the
// reply. A reply in progress takes it as a line inside it; after a finished reply it is a line of
// its own below it, and that reply keeps its footer (models, cost, time).
function addNotice(text, ts) {
  const n = sysNotice(text, ts); if (!n) return false;
  const last = lastItem();
  if (last && last.classList.contains('assistant') && !last.dataset.closed) { if (!mergeNotice(last.lastElementChild, n)) { n.classList.add('inreply'); last.appendChild(n); } return true; }
  closeAssistant();
  const w = $('#working'), inThread = w && w.parentElement === thread();
  if (mergeNotice(inThread ? w.previousElementSibling : thread().lastElementChild, n)) return true;
  if (inThread) thread().insertBefore(n, w); else thread().appendChild(n);
  return true;
}
function addMessage(rec) {
  const content = rec.message?.content;
  if (rec.type === 'assistant' && S.costMap && !(S.runId && !S.replaying)) {
    const mid = rec.message?.id;
    if (mid && S.costMap[mid] != null && !S.costSeen.has(mid)) {
      S.costSeen.add(mid);
      S.turnCost = S.turnCost || { usd: 0, models: new Set() };
      S.turnCost.usd += S.costMap[mid]; if (rec.message.model) S.turnCost.models.add(rec.message.model);
    }
  }
  if (rec.type === 'sub') { addSubagentMessage(rec); return; }
  if (rec.type === 'note') { addNote(rec); return; }
  if (rec.type === 'divider') { closeAssistant(); thread().insertAdjacentHTML('beforeend', `<div class="divider">${esc(rec.text)}</div>`); return; }
  // What the agent carries on from after a compaction: the CLI's summary, not a message of the user's.
  if (rec.type === 'compact') {
    if (seen('c:' + (rec.uuid || rec.text.length + rec.text.slice(0, 40)))) return;
    closeAssistant();
    const box = document.createElement('details'); box.className = 'compactsum';
    box.innerHTML = '<summary>Summary the conversation continues from</summary>';
    box.appendChild(md(rec.text));
    thread().appendChild(box);
    return;
  }
  if (rec.type === 'user' && isInjected(rec)) { showInjected(rec); return; }
  if (rec.type === 'user') {
    // A message sent into a running turn is in the transcript and in the run's own events.
    if (rec.uuid && (typeof content === 'string' || (content || []).some(b => b.type === 'text')) && seen('m:' + rec.uuid)) return;
    if (typeof content === 'string') { if (!isNoise(content)) { if (!addNotice(content, rec.ts)) { flushTurnCost(); closeAssistant(); thread().appendChild(userBubble(content, rec)); } } return; }
    let isText = false;
    for (const b of content || []) {
      if (b.type === 'tool_result') { if (!seen('r:' + b.tool_use_id)) applyResult(b, rec); if (S.runId) { S.sleeps.delete(b.tool_use_id); endRunCall(b.tool_use_id); setWork('Thinking'); } }
      else if (b.type === 'text' && !isNoise(b.text)) { if (addNotice(b.text, rec.ts)) continue; isText = true; flushTurnCost(); closeAssistant(); thread().appendChild(userBubble(b.text, rec)); }
    }
    // Tool results belong to the reply in progress: its last uuid is where "Fork from here" cuts.
    const la = lastItem();
    if (!isText && rec.uuid && la && la.classList.contains('assistant')) META.get(la)?.uuids.push(rec.uuid);
    return;
  }
  if (rec.type === 'assistant') {
    const mid = rec.message?.id || '';
    // A message with nothing to show (empty text, signature-only thinking) starts no bubble.
    const shows = (content || []).some(b => b.type === 'tool_use' || (b.type === 'text' && b.text.trim()) || (b.type === 'thinking' && b.thinking?.trim()));
    const open = lastItem();
    const ma = shows ? META.get(lastAssistant()) : open && open.classList.contains('assistant') && !open.dataset.closed ? META.get(open) : null;
    if (ma) {
      if (rec.uuid) ma.uuids.push(rec.uuid);
      if (mid && !ma.records.some(r => r.id === mid)) ma.records.push({ id: mid, model: rec.message?.model, usage: rec.message?.usage, stop: rec.message?.stop_reason, ts: rec.ts || null, requestId: rec.requestId || null });
      else if (mid) { const r = ma.records.find(x => x.id === mid); if (rec.message?.usage) r.usage = rec.message.usage; if (rec.message?.stop_reason) r.stop = rec.message.stop_reason; }
    }
    for (let b of content || []) {
      // Tools the API runs itself (web search, code execution) have block types of their own.
      if (b.type === 'server_tool_use' || b.type === 'mcp_tool_use') b = { ...b, type: 'tool_use' };
      else if (b.tool_use_id && /_tool_result$/.test(b.type || '')) { if (!seen('r:' + b.tool_use_id)) applyResult({ tool_use_id: b.tool_use_id, content: b.content, is_error: b.is_error === true || /_error$/.test(b.content?.type || '') }, rec); continue; }
      else if (!['text', 'thinking', 'tool_use'].includes(b.type)) continue;
      const key = PLogic.blockKey(b, mid);
      // Also for a call the transcript already showed (a chat opened while it runs): the status
      // line is about the run, not about what was drawn.
      if (b.type === 'tool_use' && S.runId) { setWork(workLabel(b)); noteSleep(b, rec); }
      if (seen(key)) continue;
      if (b.type === 'text' && !b.text.trim()) { if (S.live?.textEl) { S.live.textEl.remove(); S.live.textEl = null; S.live.text = ''; } continue; }
      if (b.type === 'thinking' && !b.thinking?.trim() && !S.live?.thinkEl) continue;
      const c = lastAssistant();
      if (b.type === 'text' && b.text.trim()) {
        settleSteps(c);
        const m = md(b.text);
        if (S.live?.textEl) { S.live.textEl.replaceWith(m); S.live.textEl = null; S.live.text = ''; } else c.appendChild(m);
        if (mediaPaths(b.text).length) queueMedia(m, b.text);
      } else if (b.type === 'thinking' && !b.thinking?.trim()) {
        if (S.live?.thinkEl) { settleThinking(S.live.thinkEl); S.live.thinkEl = null; S.live.thinking = ''; }
      } else if (b.type === 'thinking') {
        if (S.live?.thinkEl) { setThinking(S.live.thinkEl, b.thinking); settleThinking(S.live.thinkEl); S.live.thinkEl = null; S.live.thinking = ''; } else addThinking(c, b.thinking);
      } else if (b.type === 'tool_use') { const el = makeTool(b); S.toolEls.set(b.id, el); addToolToTurn(c, el); }
    }
  }
}
// Something the CLI reports during a turn that is not a message: a hook that failed (a line in
// the reply, with what it printed) or a request being retried (the status line says so).
function addNote(ev) {
  if (ev.kind === 'retry') { setWork(`Retrying${ev.attempt ? ` (${ev.attempt}${ev.max ? '/' + ev.max : ''})` : ''}`); return; }
  if (ev.uuid && seen('n:' + ev.uuid)) return;
  const swap = (ev.kind === 'refusal' || ev.kind === 'model') && ev.to;
  const title = swap ? `Switched ${ev.from ? `from ${exactModel(ev.from)} ` : ''}to ${exactModel(ev.to)}${ev.kind === 'refusal' ? ': safeguards stopped the reply' : ''}` : ev.title || '';
  const n = document.createElement('div'); n.className = 'sysnote inreply' + (swap ? ' full' : '');
  // The note of the switch the chat is on now carries the choice of what the next message uses.
  let pick = '';
  if (swap && !S.renderTarget && S.fallback && sameModel(ev.to, S.fallback.to)) { $$('#thread .fbpick').forEach(x => x.closest('.sysnote.auto')?.remove() || x.remove()); pick = fallbackPickHtml(); if (ev.kind === 'model') n.classList.add('auto'); }
  n.innerHTML = `<span class="dot ${ev.bad ? 'bad' : ''}"></span><span class="st">${esc(title)}</span>${pick}<span class="sm" title="${esc(ev.text || '')}">${esc(String(ev.text || '').replace(/\s+/g, ' ').slice(0, 200))}</span>`;
  lastAssistant().appendChild(n);
  if (S.renderTarget || !S.runId || S.replaying) return; // history: nothing is at work below it
  const w = $('#working'); if (w) thread().appendChild(w);
  scrollDown();
}
// The model a chat was moved to when its own model's safeguards stopped a reply (a 'refusal' note
// with the two models): S.fallback, until a reply comes from another model again. The picker
// shows it while its pick is still the model that was left.
const sameModel = (a, b) => { const x = String(a || '').replace(/\[1m\]$/, ''), y = String(b || '').replace(/\[1m\]$/, ''); return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x) || (!!findModel(x) && findModel(x) === findModel(y))); };
function trackFallback(ev) {
  if (ev.type === 'note') {
    if (ev.kind !== 'refusal' || !ev.to) return;
    S.fbCount = (S.fbCount || 0) + 1;
    // The switch may already be known from the first reply of the other model: same switch, now with its reason.
    S.fallback = { from: ev.from || '', to: ev.to, ...(S.fallback && sameModel(S.fallback.to, ev.to) && S.fallback.next ? { next: S.fallback.next } : {}) };
    return;
  }
  const m = ev.type === 'assistant' && ev.message?.model;
  if (S.fallback && m && m !== '<synthetic>' && !sameModel(m, S.fallback.to)) S.fallback = null;
}
// A chat's history: the switch still in force, unless the user already chose to go back from it.
function fallbackOf(msgs) {
  S.fallback = null; S.fbCount = 0;
  for (const m of msgs || []) trackFallback(m);
  if (S.fallback && CFG.fbBack && CFG.fbBack[S.current] === S.fbCount) S.fallback = null;
}
// A running reply's message: a reply that comes from another model than the one before it (or
// than the one the reply started on) is a switch nobody picked: shown at once, with the choice.
function trackReplyModel(ev) {
  const m = ev.message?.model;
  if (!m || m === '<synthetic>' || ev.pushed) return;
  const was = S.replyModel || S.runModel, had = S.fallback; S.replyModel = m;
  if (S.fallback && !sameModel(m, S.fallback.to)) S.fallback = null;
  if (!S.replaying && was && !sameModel(m, was) && !(S.fallback && sameModel(m, S.fallback.to))) {
    S.fallback = { from: was, to: m };
    if (CFG.fbBack) { delete CFG.fbBack[S.current]; saveCfg(); }
    addNote({ type: 'note', kind: 'model', bad: true, from: was, to: m });
    toast(`This chat runs on ${exactModel(m)} now, not ${exactModel(was)}`);
  }
  if (S.fallback !== had) { if (!S.fallback) $$('#thread .fbpick').forEach(x => x.remove()); syncPills(); if (menuOpen('modelMenu')) RENDER.modelMenu(true); }
}
// The choice after a switch: what the next message uses. Both models have to be in the list.
function fallbackPickHtml() {
  const f = S.fallback;
  if (!f || !f.from || !findModel(f.from) || !findModel(f.to) || findModel(f.from) === findModel(f.to)) return '';
  const back = f.next === 'from';
  return `<span class="fbpick">Next message:<button class="pill ${back ? '' : 'on'}" data-fbnext="to">${esc(exactModel(f.to))}</button><button class="pill ${back ? 'on' : ''}" data-fbnext="from">${esc(exactModel(f.from))}</button></span>`;
}
function setPickedModel(v) { const m = findModel(v); if (!m) return; CFG.model = m.id; CFG.customModel = ''; fitOptsToModel(); CFG.sentModel = pickedModelId(); saveCfg(); }
function chooseAfterFallback(which) {
  const f = S.fallback; if (!f || !S.current) return;
  f.next = which;
  CFG.fbBack = CFG.fbBack || {};
  if (which === 'from') {
    for (const k of Object.keys(CFG.fbBack).slice(0, -50)) delete CFG.fbBack[k];
    CFG.fbBack[S.current] = S.fbCount || 0;
    setPickedModel(f.from);
  } else { delete CFG.fbBack[S.current]; if (!S.runId) setPickedModel(f.to); else saveCfg(); }
  $$('[data-fbnext]').forEach(x => x.classList.toggle('on', x.dataset.fbnext === which));
  toast(`Next message uses ${exactModel(which === 'from' ? f.from : f.to)}`);
  if (!S.runId) settleFallback();
  syncPills(); updateCache(); if (menuOpen('modelMenu')) RENDER.modelMenu(true);
}
// The reply has ended (or none runs): going back was chosen, so the switch is over for the picker.
function settleFallback() {
  if (S.fallback?.next !== 'from') return false;
  S.fallback = null; $$('#thread .fbpick').forEach(x => x.remove());
  return true;
}
document.addEventListener('click', e => { const b = e.target.closest?.('[data-fbnext]'); if (!b) return; e.preventDefault(); e.stopPropagation(); chooseAfterFallback(b.dataset.fbnext); }, true);
// The fallback in force for what the picker shows: the pick is the model the chat was moved off.
function shownFallback() {
  const f = S.current && S.fallback;
  if (!f || CFG.customModel.trim()) return null;
  const pick = pickedModelId();
  return (f.from ? sameModel(pick, f.from) : !sameModel(pick, f.to)) ? f : null;
}
let rafPending = false;
// Output tokens of the running reply, shown next to the timer. Exact where the provider reports
// them (kind 'usage', per model message); in between, estimated from what has streamed so far
// (about four characters per token), so the number moves while the model writes.
const TOK = { done: 0, cur: 0, chars: 0, exact: false };
function resetTokens() { TOK.done = 0; TOK.cur = 0; TOK.chars = 0; TOK.exact = false; }
const liveTokens = () => TOK.done + Math.max(TOK.cur, Math.round(TOK.chars / 4));
function countTokens(ev) {
  if (ev.kind === 'start') { TOK.done += Math.max(TOK.cur, Math.round(TOK.chars / 4)); TOK.cur = 0; TOK.chars = 0; }
  else if (ev.kind === 'usage') { if (ev.output > 0) { TOK.cur = ev.output; TOK.exact = true; } }
  else if (ev.kind === 'tick') TOK.chars += ev.chars || 0;
  else TOK.chars += (ev.text || '').length;
}
function onDelta(ev) {
  // S.mainDone: the session's own agent ended its message with nothing more to do (its agents
  // may still run, and the turn's result only comes when the CLI reports it).
  if (ev.kind === 'stop') { S.mainDone = ev.reason === 'end_turn'; if (!S.replaying) renderWork(); return; }
  if (ev.kind === 'start') { S.mainDone = false; S.sleeps.clear(); endRunCall(); } // a new model message: every tool call before it is over
  countTokens(ev);
  if (ev.kind === 'usage' || ev.kind === 'tick') { if (!S.replaying) renderWork(); return; }
  if (S.replaying) { S.work = ev.kind === 'text' ? 'Writing' : 'Thinking'; return; }
  if (ev.kind === 'start' || !S.live) S.live = { text: '', thinking: '', textEl: null, thinkEl: null };
  if (ev.kind === 'start') { setWork('Thinking'); return; }
  setWork(ev.kind === 'text' ? 'Writing' : 'Thinking');
  if (ev.kind === 'text') S.live.text += ev.text; else if (ev.kind === 'thinking') S.live.thinking += ev.text || '';
  if (!(ev.kind === 'text' ? S.live.textEl || S.live.text.trim() : S.live.thinkEl || S.live.thinking.trim())) return;
  const c = lastAssistant();
  if (ev.kind === 'text') { if (!S.live.textEl) { settleSteps(c); settleThinking(S.live.thinkEl); S.live.textEl = document.createElement('div'); S.live.textEl.className = 'md caret'; c.appendChild(S.live.textEl); } }
  else if (ev.kind === 'thinking') { if (!S.live.thinkEl) S.live.thinkEl = addThinking(c, '', true); }
  if (!rafPending) {
    rafPending = true;
    const wait = Math.max(LIVE_MS, 4 * flushCost) - (performance.now() - flushedAt);
    if (wait > 4) setTimeout(() => requestAnimationFrame(flushLive), wait); else requestAnimationFrame(flushLive);
  }
}
// The text of the reply being written is drawn again as a whole each time (its markdown can change
// anywhere), so not on every frame: at most every LIVE_MS, and no more than a quarter of the time
// when one drawing takes long (a long reply), or the window spends a whole processor core on it.
const LIVE_MS = 50;
let flushedAt = 0, flushCost = 0;
function flushLive() {
  rafPending = false; if (!S.live) return;
  const t0 = performance.now();
  try { drawLive(); } finally { flushedAt = performance.now(); flushCost = flushedAt - t0; }
}
function drawLive() {
  const stick = nearBottom();
  if (S.live.textEl) { S.live.textEl.innerHTML = md(S.live.text).innerHTML; MDSRC.set(S.live.textEl, S.live.text); }
  if (S.live.thinkEl) setThinking(S.live.thinkEl, S.live.thinking);
  keepWorkingLast();
  if (stick) scrollDown(true);
}
// The status line under the reply while a turn runs, like the terminal's spinner line: what is
// happening now (Thinking, Writing, Running <tool>) and for how long. It stays below the latest
// output until the turn ends, so there is always a sign the agent is still working.
function showWorking() { hideWorking(); S.work = S.work || 'Thinking'; const w = document.createElement('div'); w.className = 'working'; w.id = 'working'; w.innerHTML = `${icon('spark')}<span id="workText"></span><span id="workRuns"></span>`; thread().appendChild(w); renderWork(); scrollDown(); }
function workLabel(b) {
  const i = toolInfo(b.name, b.input), arg = String(i.arg || '').split('\n')[0];
  const ing = PAgent.ing(i.verb);
  return `${ing}${arg ? ' ' + (arg.length > 60 ? arg.slice(0, 59) + GL.hdots : arg) : ''}`;
}
// The words shown while a reply runs (one per turn). A provider may add its own or the user's to
// them, or replace them: its catalog's spinnerVerbs { mode: 'append' | 'replace', verbs: [...] }.
const SPINNER_VERBS = ['Accomplishing', 'Actioning', 'Actualizing', 'Architecting', 'Baking', 'Beaming', "Beboppin'", 'Befuddling', 'Billowing', 'Blanching', 'Bloviating', 'Boogieing', 'Boondoggling', 'Booping', 'Bootstrapping', 'Brewing', 'Bunning', 'Burrowing', 'Calculating', 'Caramelizing', 'Cascading', 'Catapulting', 'Cerebrating', 'Channeling', 'Choreographing', 'Churning', 'Coalescing', 'Cogitating', 'Combobulating', 'Composing', 'Computing', 'Concocting', 'Considering', 'Contemplating', 'Cooking', 'Crafting', 'Creating', 'Crunching', 'Crystallizing', 'Cultivating', 'Deciphering', 'Deliberating', 'Determining', 'Dilly-dallying', 'Discombobulating', 'Doing', 'Doodling', 'Drizzling', 'Ebbing', 'Effecting', 'Elucidating', 'Embellishing', 'Enchanting', 'Envisioning', 'Fermenting', 'Fiddle-faddling', 'Finagling', 'Flibbertigibbeting', 'Flowing', 'Flummoxing', 'Fluttering', 'Forging', 'Forming', 'Frolicking', 'Frosting', 'Gallivanting', 'Galloping', 'Garnishing', 'Generating', 'Gesticulating', 'Germinating', 'Gitifying', 'Grooving', 'Gusting', 'Harmonizing', 'Hashing', 'Hatching', 'Herding', 'Honking', 'Hullaballooing', 'Hyperspacing', 'Ideating', 'Imagining', 'Improvising', 'Incubating', 'Inferring', 'Infusing', 'Ionizing', 'Jitterbugging', 'Julienning', 'Kerfuffling', 'Kneading', 'Leavening', 'Levitating', 'Lollygagging', 'Manifesting', 'Marinating', 'Meandering', 'Metamorphosing', 'Misting', 'Moonwalking', 'Moseying', 'Mulling', 'Mustering', 'Nebulizing', 'Nesting', 'Newspapering', 'Noodling', 'Nucleating', 'Onioning', 'Orbiting', 'Orchestrating', 'Osmosing', 'Perambulating', 'Percolating', 'Perusing', 'Philosophizing', 'Photosynthesizing', 'Polishing', 'Pollinating', 'Pondering', 'Pontificating', 'Pouncing', 'Precipitating', 'Prestidigitating', 'Processing', 'Proofing', 'Propagating', 'Puttering', 'Puzzling', 'Quantumizing', 'Razzle-dazzling', 'Razzmatazzing', 'Recombobulating', 'Reticulating', 'Roosting', 'Ruminating', 'Scampering', 'Schlepping', 'Scurrying', 'Seasoning', 'Shenaniganing', 'Shimmying', 'Simmering', 'Skedaddling', 'Sketching', 'Slithering', 'Smooshing', 'Sock-hopping', 'Spelunking', 'Spinning', 'Sprouting', 'Stewing', 'Sublimating', 'Swirling', 'Swooping', 'Symbioting', 'Synthesizing', 'Tempering', 'Thinking', 'Thundering', 'Tinkering', 'Tomfoolering', 'Topsy-turvying', 'Transfiguring', 'Transmogrifying', 'Transmuting', 'Twisting', 'Undulating', 'Unfurling', 'Unraveling', 'Vibing', 'Waddling', 'Wandering', 'Warping', 'Whatchamacalliting', 'Whirlpooling', 'Whirring', 'Whisking', 'Wibbling', 'Working', 'Wrangling', 'Zesting', 'Zigzagging'];
// One word per run, picked by the run's id: the same again when the session is opened again.
function spinnerVerb(runId) {
  const sv = S.catalog?.spinnerVerbs;
  const own = sv && Array.isArray(sv.verbs) ? sv.verbs.filter(v => typeof v === 'string' && v.trim()) : [];
  const list = own.length && sv.mode === 'replace' ? own : [...SPINNER_VERBS, ...own];
  let h = 0; for (const ch of String(runId || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return list[runId ? h % list.length : Math.floor(Math.random() * list.length)];
}
// While a run's earlier events are replayed (a session opened again) the label is only kept:
// the line shows where the replay ended up.
function setWork(label) { if (S.work === label) return; S.work = label; if (!S.replaying) renderWork(); }
// A command that sleeps first ("sleep 580; ssh ...") is the agent waiting, and the command says
// for how long: the status line counts that down. S.sleeps: tool call id -> when its sleep is over.
// A tool call about a workflow run (a command that watches or reads one, a GitHub MCP tool, a
// fetch of its page: PWait.ghRunInput) puts the run's chip on the status line. It stays there for
// the rest of the turn while the run goes on, so a wait done as one check after another (`sleep
// 60; gh run view 123`, again and again) keeps its chip between the checks. A run that has ended
// is shown only while a call about it runs. S.turnRuns: run key -> { ref, calls: ids still running }.
S.sleeps = new Map(); S.turnRuns = new Map();
function endRunCall(id) { for (const t of S.turnRuns.values()) { if (id) t.calls.delete(id); else t.calls.clear(); } }
function turnRunRefs() {
  const out = [];
  for (const [k, t] of S.turnRuns) {
    const e = runEntry(t.ref, t.since, t.calls.size ? t.callAt || 1 : 0);
    if (t.calls.size || (e && runGoing(e))) out.push(t.ref); else S.turnRuns.delete(k);
  }
  return out;
}
function noteSleep(b, rec) {
  const inp = b.input || {};
  const run = PWait.ghRunInput(inp);
  // since: about when this reply began (its first tool call). A run found as "the newest" has to be newer.
  const at = rec.at || (rec.ts && Date.parse(rec.ts)) || Date.now();
  if (!S.turnAt || at < S.turnAt) S.turnAt = at;
  if (run) { const k = JSON.stringify(run), t = S.turnRuns.get(k) || { ref: run, calls: new Set(), since: S.turnAt - 60000 }; t.calls.add(b.id); t.callAt = at; S.turnRuns.set(k, t); }
  const secs = typeof inp.command === 'string' && inp.run_in_background !== true ? PWait.sleepSeconds(inp.command) : 0;
  if (secs >= 3 && !S.sleeps.has(b.id)) S.sleeps.set(b.id, (rec.at || (rec.ts && Date.parse(rec.ts)) || Date.now()) + secs * 1000);
}
// Seconds until the last of the running sleeps is over; 0 when none is (left).
function sleepLeft() {
  if (!S.sleeps.size) return 0;
  return Math.max(0, Math.ceil((Math.max(...S.sleeps.values()) - Date.now()) / 1000));
}
// ---------- waiting on background work ----------
// A reply can end while the agent's process stays alive: it started something in the background
// (a command with run_in_background, a background agent) and is woken when that finishes. The
// status line then says what it is waiting for and for how long, instead of disappearing.
// S.bg: tool call id -> { label, at } for background calls of this run that have not reported back.
S.bg = new Map(); S.waiting = null;
function trackBackground(ev) {
  const c = ev.message && ev.message.content;
  if (ev.type === 'assistant' && Array.isArray(c)) {
    for (const b of c) if (b.type === 'tool_use' && b.input && b.input.run_in_background === true) {
      const label = String(b.input.description || toolInfo(b.name, b.input).arg || b.name || 'background task').split('\n')[0].slice(0, 120);
      S.bg.set(b.id, { label, at: ev.ts ? Date.parse(ev.ts) || Date.now() : Date.now(), secs: typeof b.input.command === 'string' ? PWait.sleepSeconds(b.input.command) : 0, run: PWait.ghRunInput(b.input) });
    }
  } else if (ev.type === 'user') {
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (b.type === 'text' ? b.text : '')).join('\n') : '';
    for (const m of text.matchAll(/<task-notification>[\s\S]*?<tool-use-id>([^<]+)<\/tool-use-id>/g)) S.bg.delete(m[1].trim());
    // The call itself failed: nothing was started.
    if (Array.isArray(c)) for (const b of c) if (b.type === 'tool_result' && b.is_error) S.bg.delete(b.tool_use_id);
  }
}
function waitingText() {
  const list = [...S.bg.values()], since = list.length ? Math.min(...list.map(x => x.at)) : S.waiting;
  const dur = PWait.duration((Date.now() - since) / 1000);
  if (!list.length) return `Still running in the background ${GL.dot} ${dur}`;
  // A task that sleeps first says how long it takes at least: count that down.
  const left = Math.ceil(Math.max(...list.map(x => (x.secs ? x.at + x.secs * 1000 - Date.now() : 0))) / 1000);
  return `Waiting for ${list.length === 1 ? 'a background task' : list.length + ' background tasks'}: ${list.map(x => x.label).join(', ')} ${GL.dot} ${dur}${left > 0 ? ` ${GL.dot} ${PWait.duration(left)} left` : ''}`;
}
// The reply's text is done but the run goes on: show what it waits for.
function showWaiting() {
  // Only when something does run: the CLI's own count of its background tasks (bgtasks), or a
  // background call that has not reported back. A CLI that is merely still exiting after its
  // reply (or, before 0.1.12, one that never saw its input close) waits for nothing to show.
  if (!S.runId || !(S.bgCount > 0 || S.bg.size)) return;
  S.waiting = S.waiting || Date.now();
  hideWorking();
  const w = document.createElement('div'); w.className = 'working waiting'; w.id = 'working';
  w.innerHTML = `${icon('clock')}<span id="workText"></span><span id="workRuns"></span><small>The reply continues by itself when it finishes. Stop ends the wait.</small>`;
  thread().appendChild(w); renderWork(); scrollDown();
}
// Something arrived after the wait (the background task reported back): a normal reply again.
function endWaiting(ev) {
  if (!S.afterResult) return;
  unsettle();
  S.afterResult = false; S.waiting = null; clearTimeout(S.waitTimer);
  S.startedAt = ev?.at || (S.replaying && S.lastAt) || Date.now(); S.phased = true; S.work = 'Thinking'; resetTokens(); showWorking();
}
// ---------- the GitHub run a wait is for ----------
// A background command or a wake-up that watches a workflow run (`gh run watch ...`, PWait.ghRun)
// gets a chip beside it: the run's state and name. A click opens the run on GitHub, the pointer on
// it lists the jobs. Asked from /api/git/session-run, again every 15 s while the run goes on.
// S.ghRuns: key -> { cwd, slug, id, d: { run, jobs, guessed }, at, busy }.
S.ghRuns = new Map();
const RUN_IC = { success: ['okcircle', 'gs-ok'], failure: ['xcircle', 'gs-err'], cancelled: ['skip', 'gs-dim'], skipped: ['skip', 'gs-dim'], running: ['sync', 'gs-run'], queued: ['clock', 'gs-warn'], neutral: ['dot', 'gs-dim'] };
const runIcon = s => { const [ic, cls] = RUN_IC[s] || RUN_IC.neutral; return `<span class="gstate ${cls}">${icon(ic)}</span>`; };
const runActive = r => r.state === 'running' || r.state === 'queued';
const runSlug = url => (String(url || '').match(/github\.com\/([\w.-]+\/[\w.-]+)\/actions\//) || [])[1] || null;
const chipHtml = (key, r) => (r && r.url ? `<button type="button" class="runchip" data-ghrun="${esc(key)}">${runIcon(r.state)}<span>${esc(r.workflow || r.title || 'Workflow run')}${r.number ? ` #${r.number}` : ''}</span>${icon('open')}</button>` : '');
// A wait for several runs at once (PWait.ghRun: a commit's, a pull request's, a branch's or a
// workflow's) gets a chip for each run.
// Whether what an entry shows can still change: a run going on, a set with none yet, or "the
// newest run" that has ended (the run the command waits for may not have started yet: looked for
// again for three minutes).
// A run that has ended is asked about for three more minutes: what it starts when it ends (a
// `workflow_run` trigger) shows up a little later.
const runGoing = e => (!e.d ? (e.fail || 0) < 3 : e.set ? !e.d.runs.length || e.d.runs.some(runActive) : runActive(e.d.run) || (e.d.started || []).some(runActive) || Date.now() - (e.d.run.endedAt || 0) < 180000 || (e.d.guessed && Date.now() - e.first < 180000));
// since: a run found as "the newest" (no id in the command) must have been made after it.
// live: when the tool call about it that runs now began (0: none), so it is asked again even when
// what it showed has ended (the same workflow run again: its new run is found).
function runEntry(ref, since, live = 0) {
  if (!ref || !S.cwd) return null;
  const cwd = ref.dir ? joinDir(S.cwd, ref.dir) : S.cwd;
  const set = ref.commit || ref.branch || ref.workflow || ref.pr != null ? { commit: ref.commit, branch: ref.branch, workflow: ref.workflow, pr: ref.pr } : null;
  const key = `${cwd}|${ref.slug || ''}|${ref.id || ''}|${ref.job || ''}${set ? '|' + JSON.stringify(set) : ''}`;
  let e = S.ghRuns.get(key);
  if (!e) { if (S.ghRuns.size > 200) S.ghRuns.clear(); S.ghRuns.set(key, e = { key, cwd, slug: ref.slug, id: ref.id, job: ref.job || null, set, d: null, at: 0, first: Date.now(), since: since || Date.now() - 600000, busy: false }); }
  // A call about "the newest run" made after the one shown ended (the same workflow started
  // again): looked for afresh, at once.
  if (live && e.pin && e.d && !e.set && !runActive(e.d.run) && (e.d.run.endedAt || 0) < live) { e.pin = null; e.at = 0; }
  if (!e.busy && Date.now() - e.at > 15000 && (runGoing(e) || live) && !document.hidden) loadRunChip(key, e);
  return e;
}
// "plugins" or "../x" from the chat's folder, or a path of its own.
function joinDir(base, dir) {
  if (/^([\\/]|[A-Za-z]:[\\/])/.test(dir)) return dir;
  if (dir.startsWith('~')) return base;
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/', parts = base.split(/[\\/]/);
  for (const p of dir.split(/[\\/]/)) { if (p === '..') { if (parts.length > 1) parts.pop(); } else if (p && p !== '.') parts.push(p); }
  return parts.join(sep);
}
function runChip(ref, since) {
  const e = runEntry(ref, since); if (!e) return '';
  if (e.set) return (e.d?.runs || []).map(r => chipHtml(setRunKey(e, r), r)).join('');
  // The run, then the runs it started (a deploy that sets off other workflows): a chip each.
  return chipHtml(e.key, e.d?.run) + (e.d?.started || []).map(r => chipHtml(setRunKey(e, r), r)).join('');
}
// The runs that came with an entry (a set's, or the ones a run started) are kept as entries too.
function keepRuns(e, runs, by) {
  for (const r of runs || []) {
    const k = setRunKey(e, r), c = S.ghRuns.get(k);
    if (c) { c.d = { ...c.d, run: r, jobs: c.d?.jobs || [], guessed: false }; if (by) c.by = by; }
    else S.ghRuns.set(k, { cwd: e.cwd, slug: runSlug(r.url) || e.slug, id: String(r.id), job: null, set: null, lazy: true, by: by || null, d: { run: r, jobs: [], guessed: false }, at: 0, busy: false });
  }
}
// One run of a set, kept like a run asked for by itself: its jobs are read when the pointer is on it.
const setRunKey = (e, r) => `${e.cwd}|${runSlug(r.url) || e.slug || ''}|${r.id}|`;
async function loadRunChip(key, e) {
  e.busy = true; e.at = Date.now();
  try {
    const q = Object.entries(e.set ? { cwd: e.cwd, slug: e.slug, ...e.set } : { cwd: e.cwd, slug: e.slug, job: e.id ? null : e.job, id: e.id || e.pin, since: e.id || e.pin || e.job ? null : Math.round(e.since) }).filter(([k, v]) => v || (k === 'pr' && v === '')).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    if (e.set) {
      e.d = await getJSON('/api/git/session-runs?' + q);
      keepRuns(e, e.d.runs);
    } else {
      e.d = await getJSON('/api/git/session-run?' + q);
      // A run found as "the newest" stays the one shown once it is going (runEntry lets go of it
      // when a new call about it comes after it ended).
      if (!e.id && runActive(e.d.run)) e.pin = e.d.run.id;
      keepRuns(e, e.d.started, e.d.run.workflow || e.d.run.title);
    }
    e.fail = 0;
  } catch { e.fail = (e.fail || 0) + 1; /* no gh, not signed in, no such run: no chip, and after three tries no more asking */ }
  e.busy = false;
  if (S.replaying) return;
  renderWork(); if (S.wakes.length) renderWakes();
  if (runPop.dataset.key === key && runPop.classList.contains('on')) fillRunPop(key);
}
const runPop = document.createElement('div'); runPop.id = 'runPop'; document.body.appendChild(runPop);
function fillRunPop(key) {
  const by = S.ghRuns.get(key)?.by, d = S.ghRuns.get(key)?.d; if (!d) return false;
  const r = d.run, ms = v => PWait.duration(v / 1000);
  runPop.innerHTML = `<b>${runIcon(r.state)}<span>${esc(r.title || r.workflow)}</span></b>
    <small>${esc([r.workflow + (r.number ? ` #${r.number}` : ''), r.branch, r.event, r.conclusion || r.status.replace(/_/g, ' '), r.duration != null ? ms(r.duration) : ''].filter(Boolean).join(` ${GL.dot} `))}</small>
    ${d.jobs.map(j => { const step = j.state === 'running' && j.steps.find(x => x.state === 'running'); return `<div class="rj">${runIcon(j.state)}<span>${esc(j.name)}${step ? `<i>${esc(step.name)}</i>` : ''}</span><em>${j.duration != null ? ms(j.duration) : ''}</em></div>`; }).join('')}
    <small>${d.guessed ? `The newest run in this repository ${GL.dot} ` : ''}${by ? `Started by ${esc(by)} ${GL.dot} ` : ''}Click to open on GitHub</small>`;
  return true;
}
document.addEventListener('mouseover', e => {
  const c = e.target.closest?.('[data-ghrun]');
  if (!c || !fillRunPop(c.dataset.ghrun)) { runPop.classList.remove('on'); return; }
  runPop.dataset.key = c.dataset.ghrun; runPop.classList.add('on');
  const le = S.ghRuns.get(c.dataset.ghrun);
  if (le.lazy && !le.busy && Date.now() - le.at > 15000 && (!le.at || runActive(le.d.run))) loadRunChip(c.dataset.ghrun, le);
  const r = c.getBoundingClientRect(), w = runPop.offsetWidth, h = runPop.offsetHeight, pad = 8;
  runPop.style.left = Math.round(Math.max(pad, Math.min(r.left, innerWidth - w - pad))) + 'px';
  runPop.style.top = Math.round(Math.max(pad, Math.min(r.top - h - 6 < pad ? r.bottom + 6 : r.top - h - 6, innerHeight - h - pad))) + 'px';
});
document.addEventListener('mouseleave', () => runPop.classList.remove('on'));
document.addEventListener('click', e => {
  const c = e.target.closest?.('[data-ghrun]'); if (!c) return;
  const url = S.ghRuns.get(c.dataset.ghrun)?.d?.run.url;
  if (url) CMA.openUrl(url, { external: true });
});
// ---------- running agents ----------
// The subagents (and other tasks the CLI reports) running in this session, above the message
// box: what each was asked, what it is doing now, its tool uses, tokens and time. The status line
// under the reply only has room for the last thing one of them did. A click on a row opens it:
// what the agent wrote and did so far, carried on as it works, and a field to send it a message.
// S.tasks: task id -> { title, agent, activity, tools, tokens, at, tool, done }.
// S.feeds: Agent tool call id -> what that agent wrote and did, in order (see addSubagentMessage).
// S.feedStats: the same key -> what that agent has done in all (PAgent.newStats; the feed keeps only its newest items).
S.tasks = new Map(); S.feeds = new Map(); S.feedStats = new Map(); S.taskOpen = new Set();
// Who runs each agent, by its Agent tool call id: the model its replies came from (S.agentModel),
// and the agents of other providers it handed work to with agent_run (S.agentRuns: call id -> { provider, model }).
S.agentModel = new Map(); S.agentRuns = new Map();
// An agent continued with SendMessage (Claude) is the same agent: its task and its messages may
// name the SendMessage call instead of the Agent call that started it, which left its row with no
// feed and no model. S.agentIds: agent id (its task id, SendMessage's `to`) -> its Agent call id,
// read from the Agent call's result ("agentId: ..."). agentKey maps either call to the Agent call.
S.agentIds = new Map();
// Ended agents whose row was closed ("task id:when it ended"): a replay of the run does not list them again.
S.taskGone = new Set();
function agentKey(toolId) {
  const el = toolId && S.toolEls.get(toolId), to = el?.dataset.name === 'SendMessage' ? TOOL.get(el)?.input?.to : null;
  return (to && S.agentIds.get(String(to))) || toolId;
}
// "Claude Opus 5.5", then "-> Codex CLI gpt-6.3-astra" per agent it started. A subagent runs in the
// CLI of the chat that started it, so its provider is this chat's; its model is the one its replies
// name, else the one the Agent call asked for ("sonnet"), else unknown until its first reply.
function agentWho(t) {
  if (t.wf || !t.tool) return null;
  const pv = PROV(), who = pv.assistantName || pv.displayName || 'Agent';
  const asked = TOOL.get(S.toolEls.get(t.tool))?.input?.model, got = S.agentModel.get(t.tool);
  const model = got ? prettyModel(got) : asked ? String(asked).replace(/^./, c => c.toUpperCase()) : '';
  const runs = [...(S.agentRuns.get(t.tool) || new Map()).values()];
  const uniq = [...new Set(runs.map(r => `${provName(r.provider)}${r.model ? ' ' + r.model : ''}`))];
  return { own: model ? `${who} ${model}` : who, runs: uniq, title: `Runs on ${model ? `${who}, ${got || asked}` : `${who} (model not reported yet)`}${uniq.length ? `\nHanded work to ${uniq.join(', ')} (agent_run)` : ''}` };
}
// A workflow (the Workflow tool: a script that runs many agents, in phases) is one task. S.wf:
// its tool call id -> { phases, agents: index -> what that agent is at, done }. Shown in its
// step in the reply and in its open row above the message box.
S.wf = new Map();
function noteWorkflow(ev, ended) {
  if (!ev.tool || !(ev.wf || ev.calls || ev.kind === 'local_workflow' || S.wf.has(ev.tool))) return;
  let w = S.wf.get(ev.tool); if (!w) S.wf.set(ev.tool, w = { phases: [], agents: new Map(), done: null, drawn: null });
  if (ev.wf) { if (ev.wf.phases.length) w.phases = ev.wf.phases; for (const a of ev.wf.agents) w.agents.set(a.index, { ...w.agents.get(a.index), ...a }); }
  for (const c of ev.calls || []) { const a = w.agents.get(c.index); if (a) a.tools = c.tools; }
  w.done = ended ? ev.status : null;
}
const wfState = (a, w) => a.state === 'done' ? 'ok' : /fail|error|cancel|stop/.test(a.state) ? 'err' : w.done ? 'off' : 'run';
// "Write contract (2 of 4): 1 agent running, 7 done"
function wfSummary(w) {
  const all = [...w.agents.values()], run = all.filter(a => wfState(a, w) === 'run'), done = all.filter(a => a.state === 'done').length;
  const at = Math.max(0, ...(run.length ? run : all).map(a => a.phase || 0)), ph = w.phases.find(p => p.index === at);
  const where = ph ? `${ph.title}${w.phases.length > 1 ? ` (${w.phases.indexOf(ph) + 1} of ${w.phases.length})` : ''}: ` : '';
  if (!all.length) return w.done ? '' : 'Starting';
  if (w.done) { const bad = all.length - done; return `${done} of ${all.length} agents done${bad ? `, ${bad} not` : ''}${w.done === 'completed' ? '' : ` ${GL.dot} ${w.done}`}`; }
  return where + [run.length && `${run.length} agent${run.length === 1 ? '' : 's'} running`, `${done} done`].filter(Boolean).join(', ');
}
function wfHtml(w) {
  const all = [...w.agents.values()].sort((a, b) => a.index - b.index);
  const agent = a => {
    const st = wfState(a, w), nums = [a.tools ? `${a.tools} tool use${a.tools === 1 ? '' : 's'}` : '', a.tokens ? `${fmtK(a.tokens)} tokens` : '', st !== 'run' && a.ms ? span(a.ms) : ''].filter(Boolean).join(` ${GL.dot} `);
    return `<div class="wfagent ${st}"><span class="afmark">${st === 'run' ? spinHtml() : ''}</span><span class="wl">${esc(a.label || `Agent ${a.index}`)}</span><span class="wx">${st === 'run' ? esc(a.last || '') : ''}</span><span class="wm">${esc(nums)}</span></div>`;
  };
  let html = '';
  for (const p of w.phases) {
    const mine = all.filter(a => a.phase === p.index), done = mine.filter(a => a.state === 'done').length;
    html += `<div class="wfphase${mine.length ? '' : ' todo'}"><b>${esc(p.title)}</b><small>${mine.length ? `${done} of ${mine.length} done` : w.done ? 'not run' : 'not started'}</small></div>${mine.map(agent).join('')}`;
  }
  return html + all.filter(a => !w.phases.some(p => p.index === a.phase)).map(agent).join('');
}
// Into the workflow's step and its open row, only when something changed (this runs with renderTasks).
function wfDraw() {
  for (const [tool, w] of S.wf) {
    const sig = JSON.stringify([w.done, w.phases.length, [...w.agents.values()].map(a => [a.index, a.state, a.tools, a.tokens, a.last])]);
    const el = S.toolEls.get(tool), box = el?.querySelector('.wfprog'), pbox = feedBox(tool);
    if (pbox && pbox.dataset.sig !== sig) { pbox.dataset.sig = sig; pbox.innerHTML = wfHtml(w) || '<div class="afempty">No agent has started yet.</div>'; }
    if (!box || w.drawn === sig || !(w.phases.length || w.agents.size)) continue;
    w.drawn = sig; box.hidden = false; box.innerHTML = wfHtml(w);
    el.querySelector('.wfplan')?.remove();
    const sv = el.querySelector('.head .sv'); if (sv) sv.textContent = wfSummary(w);
  }
}
function onTask(ev) {
  noteWorkflow(ev, /^(completed|failed|stopped|killed|cancell?ed|error|timed_?out)$/.test(ev.status));
  if (/^(completed|failed|stopped|killed|cancell?ed|error|timed_?out)$/.test(ev.status)) {
    // A background call that has ended is no longer waited for. The CLI says so here; the notice
    // in the conversation (see trackBackground) is not always part of the stream.
    const was = S.bg.size;
    if (ev.tool) S.bg.delete(ev.tool);
    for (const [id, x] of S.bg) if (x.task === ev.id) S.bg.delete(id);
    if (was !== S.bg.size && !S.replaying) renderWork();
    const t = S.tasks.get(ev.id); if (!t) return;
    t.last = t.endAt = ev.at || Date.now();
    // Its calls still marked running got no result: how they ended is not known.
    for (const it of PAgent.cutOpen(S.feeds.get(t.tool))) feedRowSync(feedBox(t.tool), it);
    // One that is open stays until it is closed, so what it did can still be read. So does one
    // that failed or that a usage limit stopped (gone from the list at once, nobody would learn
    // of it), until its row is opened and closed (S.taskGone).
    const how = t.wf ? '' : PAgent.state({ ...t, done: ev.status }, S.feeds.get(t.tool), S.feedStats.get(t.tool), t.endAt).key;
    if (S.taskOpen.has(ev.id) || ((how === 'failed' || how === 'limit') && !S.taskGone.has(`${ev.id}:${t.endAt}`))) { t.done = ev.status; t.activity = ev.status === 'completed' ? 'Finished' : `Ended: ${ev.status}`; } else S.tasks.delete(ev.id);
    if (!S.replaying) { renderTasks(); if (S.queueItems.length) renderQueue(); }
    return;
  }
  if (ev.status !== 'started' && ev.status !== 'progress') return;
  if (ev.tool && S.bg.has(ev.tool)) S.bg.get(ev.tool).task = ev.id; // its end may name only the task
  let t = S.tasks.get(ev.id);
  if (!t) {
    // Shell commands in the background are tasks too: the waiting line names those.
    const wf = ev.kind === 'local_workflow';
    if (ev.kind ? !/agent/i.test(ev.kind) && !wf : !ev.agent) return;
    t = { title: '', agent: wf ? 'Workflow' : ev.agent || '', wf, activity: '', tools: 0, tokens: 0, at: ev.at || Date.now(), tool: S.agentIds.get(String(ev.id)) || agentKey(ev.tool) || null, done: null };
    S.tasks.set(ev.id, t);
    if (!S.replaying && S.queueItems.length) renderQueue();
  }
  // An agent that had ended and is continued (a message sent to it) is at work again, from now.
  if (ev.status === 'started' && t.done) { t.done = null; t.endAt = 0; t.at = ev.at || Date.now(); }
  t.last = ev.at || Date.now();
  if (ev.status === 'started') t.title = String(ev.description || ev.agent || 'Agent').split('\n')[0];
  else if (ev.description) t.activity = String(ev.description).split('\n')[0];
  if (t.wf && S.wf.has(t.tool)) t.activity = wfSummary(S.wf.get(t.tool)) || t.activity;
  if (ev.tools != null) t.tools = ev.tools;
  if (ev.tokens != null) t.tokens = ev.tokens;
  if (!S.replaying) renderTasks();
}
function taskActivity(toolId, label) { for (const t of S.tasks.values()) if (t.tool === toolId && !t.done) { t.activity = label; if (!S.replaying) renderTasks(); return true; } return false; }
// The status line would only repeat the agents' rows: the session's own agent is doing nothing
// but run them, or wait for them.
function workIsAgents() {
  const rows = [...S.tasks.values()].filter(t => !t.done); if (!rows.length) return false;
  if (S.waiting && $('#working')?.classList.contains('waiting')) return [...S.bg.keys()].every(id => rows.some(t => t.tool === id));
  return S.mainDone || /^(Agent: |Running agent\b)/.test(S.work || '');
}
// The open row's log: what the agent wrote (as text) and each tool call (a row: what it was, how
// long it took, how it ended; a click shows the whole command). Four or more like calls in a row
// fold into one line that says how many and how long; a failed or running one stays in sight, and
// so do the last two of the newest run. A long pause between two steps gets a line of its own.
const FEED_MAX = 400;
const feedBox = toolId => { for (const [id, t] of S.tasks) if (t.tool === toolId && S.taskOpen.has(id)) return $(`#agentRow .arun[data-task="${CSS.escape(id)}"] .afeed`); return null; };
const KIND_IC = { cmd: 'terminal', read: 'file', edit: 'edit', search: 'search', web: 'globe', agent: 'bot', other: 'tool' };
// A tool row's text: what the agent called its command (the call's description), else the command; a file by its path.
function feedLabel(it) {
  if (it.kind === 'cmd' && it.cmd) return it.desc || it.cmd.replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/, '').split('\n')[0];
  return `${it.state === 'run' ? PAgent.ing(it.verb) : it.verb} ${it.file ? rel(it.file) : it.arg}`.trim();
}
function feedRowDraw(d, it) {
  d.className = `afstep ${it.state}${it.kind === 'cmd' && it.cmd && !it.desc ? ' mono' : ''}${d.classList.contains('open') ? ' open' : ''}`;
  const mk = d.querySelector('.afmark'), m = it.state === 'run' ? 'run' : it.kind;
  if (mk.dataset.m !== m) { mk.dataset.m = m; mk.innerHTML = it.state === 'run' ? spinHtml() : icon(KIND_IC[it.kind] || 'tool'); }
  const set = (sel, text) => { const n = d.querySelector(sel); if (n.textContent !== text) n.textContent = text; };
  set('.aflabel', feedLabel(it));
  set('.afout', it.state === 'run' ? (it.at ? PAgent.elapsed(Date.now() - it.at) : '') : PAgent.outcome(it));
  d.dataset.ms = it.end && it.at ? it.end - it.at : 0;
  if (it.state === 'run' && it.at) d.dataset.at = it.at; else delete d.dataset.at;
}
function feedItemEl(it) {
  if (it.k === 'text') { const m = md(it.text); m.classList.add('aftext'); if (it.limit) m.classList.add('aflimit'); if (it.at) m.title = `Written at ${clockTime(it.at)}`; return m; }
  const d = document.createElement('div');
  if (it.k === 'think') { d.className = 'subthink'; d.textContent = it.text; return d; }
  d.dataset.use = it.id; d.dataset.kind = it.kind;
  d.innerHTML = `<button type="button" class="afrow" aria-expanded="false" title="Show it in full${it.at ? `\nStarted at ${clockTime(it.at)}` : ''}"><span class="afmark"></span><span class="aflabel"></span><span class="afout"></span>${icon('chev', 'i afchev')}</button><pre class="afcmd" hidden></pre>`;
  d.lastElementChild.textContent = it.cmd || (it.file ? `${it.verb} ${it.file}` : `${it.verb} ${it.arg}`.trim());
  feedRowDraw(d, it);
  return d;
}
function feedRowSync(box, it) {
  const el = box?.querySelector(`.afstep[data-use="${CSS.escape(it.id)}"]`); if (!el) return;
  feedRowDraw(el, it);
  const g = el.closest('.afgroup'); if (g) groupSync(g);
}
function groupSync(g) {
  const rows = [...g.lastElementChild.children]; let ms = 0, failed = 0;
  for (const r of rows) { ms += Number(r.dataset.ms) || 0; if (r.classList.contains('err')) failed++; }
  const n = g.querySelector('.afglabel'), text = PAgent.groupLabel(g.dataset.kind, rows.length, failed, ms);
  if (n.textContent !== text) n.textContent = text;
}
function feedAppend(box, it, prev) {
  const gap = PAgent.gap(prev, it);
  if (gap) { const d = document.createElement('div'); d.className = 'afgap'; d.textContent = `${PAgent.elapsed(gap)} with no output`; box.appendChild(d); }
  const el = feedItemEl(it);
  if (it.k === 'tool') {
    const last = box.lastElementChild;
    if (last?.classList.contains('afgroup') && last.dataset.kind === it.kind) { last.lastElementChild.appendChild(el); groupSync(last); return; }
    const run = []; for (let n = last; n && n.classList.contains('afstep') && n.dataset.kind === it.kind; n = n.previousElementSibling) run.unshift(n);
    if (run.length >= PAgent.T.GROUP - 1) {
      const g = document.createElement('div'); g.className = 'afgroup'; g.dataset.kind = it.kind;
      g.innerHTML = `<button type="button" class="afghead" aria-expanded="false" title="Show every step of this run">${icon('chev', 'i afchev')}<span class="afglabel"></span></button><div class="afgbody"></div>`;
      box.insertBefore(g, run[0]); g.lastElementChild.append(...run, el); groupSync(g); return;
    }
  }
  box.appendChild(el);
}
function feedFill(box, items) {
  box.textContent = '';
  if (!items.length) { box.innerHTML = '<div class="afempty">Nothing from this agent yet.</div>'; return; }
  let prev = null; for (const it of items) { feedAppend(box, it, prev); prev = it; }
}
function feedAdd(toolId, it) {
  if (!toolId) return;
  let f = S.feeds.get(toolId); if (!f) S.feeds.set(toolId, f = []);
  let st = S.feedStats.get(toolId); if (!st) S.feedStats.set(toolId, st = PAgent.newStats());
  PAgent.note(st, it);
  // A chat opens from its end and the history above is drawn afterwards: an item older than the
  // newest one goes to its place by time.
  const last = f[f.length - 1], late = !!(it.at && last && last.at > it.at);
  let cut = [];
  if (late) { let i = f.length; while (i > 0 && f[i - 1].at > it.at) i--; f.splice(i, 0, it); }
  else { if (it.mid) cut = PAgent.cutOpen(f, it.mid); f.push(it); }
  if (f.length > FEED_MAX) f.shift();
  const box = feedBox(toolId); if (!box) return;
  // The newest stays in sight only for a reader who is at the end: one who scrolled up is left where they are.
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  if (late) feedFill(box, f);
  else {
    for (const c of cut) feedRowSync(box, c);
    box.querySelector('.afempty')?.remove();
    feedAppend(box, it, last);
    while (box.children.length > FEED_MAX) box.firstElementChild.remove();
  }
  if (stick) box.scrollTop = box.scrollHeight;
}
function feedResult(toolId, useId, isError, text, at) {
  const f = S.feeds.get(toolId) || []; let it = null;
  for (let i = f.length - 1; i >= 0 && !it; i--) if (f[i].id === useId) it = f[i];
  if (!it) return;
  PAgent.result(S.feedStats.get(toolId) || PAgent.newStats(), it, isError, text, at);
  feedRowSync(feedBox(toolId), it);
}
// The mark before an agent's name: a spinner while it works, else an icon for how it is.
const TASK_MARK = { waiting: 'clock', quiet: 'sleep', done: 'check', failed: 'x', stopped: 'dot', limit: 'pause' };
const TASK_TIP = { working: 'Working', waiting: 'Waiting on a step that takes long', quiet: 'Nothing heard from it for a while', done: 'Finished', failed: 'Failed', stopped: 'Stopped', limit: 'Stopped by a usage limit' };
// The open row's head: how the agent is, the step it is in (in full), what it last said, and what it has done in all.
function panelSync(el, t, s, feed, st, now) {
  const p = el.querySelector('.astat'); if (!p) return;
  const set = (sel, text) => { const n = p.querySelector(sel); if (n.textContent !== text) n.textContent = text; return n; };
  const show = (sel, on) => { const n = p.querySelector(sel); if (n.hidden === on) n.hidden = !on; };
  set('.asnow', !feed.length && !t.done ? t.activity || 'Starting' : PAgent.nowLine(s));
  const live = !t.done && s.key !== 'limit';
  set('.asmeta', [live ? `Last activity ${PAgent.ago(s.idleMs)}` : t.endAt ? `Ended ${PAgent.ago(now - t.endAt)}, at ${clockTime(t.endAt)}` : '', `Started at ${clockTime(t.at)}`].filter(Boolean).join(` ${GL.dot} `));
  const quiet = s.key === 'limit' ? "Its last message is the CLI's notice that the plan's usage limit was reached."
    : !live || !s.quiet ? ''
    : s.step ? `This step has run for ${PAgent.elapsed(s.stepMs)}. The agent does nothing else until it ends.`
    : `Nothing from it for ${PAgent.elapsed(s.idleMs)}: no message, tool call or result. It is still listed as running.`;
  set('.asquiet', quiet).hidden = !quiet;
  const it = live ? s.step : null, full = it ? it.cmd || (it.file ? rel(it.file) : '') : '';
  set('.ascmd', full).hidden = !full;
  let said = ''; for (let i = feed.length - 1; i >= 0 && !said; i--) if (feed[i].k === 'text') said = feed[i].text.replace(/\s+/g, ' ').trim().slice(0, 600);
  set('.assaid .asval', said); show('.assaid', !!said);
  const sum = PAgent.summary(st || PAgent.newStats(), feed, now);
  set('.asdone', sum.parts.length ? sum.parts.join(` ${GL.dot} `) + (sum.failed ? ` ${GL.dot} ${sum.failed} call${sum.failed === 1 ? '' : 's'} failed` : '') : 'Nothing yet');
  set('.askept', sum.kept ? '' : `The log below keeps the newest ${FEED_MAX} steps. These figures count them all.`).hidden = sum.kept;
  set('.astime', `${PAgent.elapsed((t.done ? t.endAt || now : now) - t.at)}${sum.cmdMs >= 1000 ? `, ${PAgent.elapsed(sum.cmdMs)} of it inside commands` : ''}`);
  const files = sum.files.slice(0, 30).map(f => `<span title="${esc(f.path)}">${esc(rel(f.path))}${f.n > 1 ? `<small>${f.n} edits</small>` : ''}</span>`).join('') + (sum.files.length > 30 ? `<span>and ${sum.files.length - 30} more</span>` : '');
  const commits = sum.commits.slice(-12).map(c => `<span><code>${esc(c.hash)}</code> ${esc(c.title)}</span>`).join('');
  for (const [sel, html] of [['.asfiles', files], ['.ascommits', commits]]) {
    const n = p.querySelector(sel + ' .asval');
    if (n.dataset.sig !== html) { n.dataset.sig = html; n.innerHTML = html; }
    show(sel, !!html);
  }
  // The times on the steps still running, counted on with the rest (one timer: renderWork's).
  for (const r of el.querySelectorAll('.afstep.run[data-at]')) { const o = r.querySelector('.afout'), text = PAgent.elapsed(now - Number(r.dataset.at)); if (o.textContent !== text) o.textContent = text; }
}
// Rows are kept and their text updated (this runs every second for the times): a row replaced
// under the pointer would lose the click, and an open one what is typed in it.
function renderTasks() {
  wfDraw();
  const row = $('#agentRow'); if (!row) return;
  row.classList.toggle('on', S.tasks.size > 0);
  for (const el of [...row.children]) if (!S.tasks.has(el.dataset.task)) { S.taskOpen.delete(el.dataset.task); el.remove(); }
  const now = Date.now();
  for (const [id, t] of S.tasks) {
    let el = [...row.children].find(x => x.dataset.task === id);
    if (!el) {
      el = document.createElement('div'); el.className = 'arun'; el.dataset.task = id;
      el.innerHTML = `<button class="witem" aria-expanded="false" title="Show what this agent has done and is doing">${icon('chev', 'i chev')}<span class="wmark"></span><span class="wt"><b></b> <span></span></span><span class="wwho" hidden></span><span class="wn"><span class="wq"></span><span class="wc"></span><span class="wk"></span><span class="we"></span></span><span class="wbr"></span><span class="wd"></span><span class="wl"></span></button>`;
      row.appendChild(el);
    }
    const set = (sel, text) => { const n = el.querySelector(sel); if (n.textContent !== text) n.textContent = text; };
    // How it is (PAgent.state): from its feed and from when the CLI last reported on it. A
    // workflow has no feed of its own and counts as at work until the CLI says it ended.
    const feed = (!t.wf && S.feeds.get(t.tool)) || [], st = t.wf ? null : S.feedStats.get(t.tool);
    const s = PAgent.state(t.wf ? { ...t, last: now } : t, feed, st, now);
    const mark = `${s.key}${s.quiet ? ' q' : ''}`, mel = el.querySelector('.wmark');
    if (mel.dataset.k !== mark) { mel.dataset.k = mark; mel.className = `wmark s-${mark}`; mel.innerHTML = TASK_MARK[s.key] ? icon(TASK_MARK[s.key]) : spinHtml(); mel.title = s.quiet && s.key !== 'quiet' ? `${TASK_TIP[s.key]}, for a long time` : TASK_TIP[s.key]; }
    set('.wt b', `${t.agent || 'Agent'}:`); set('.wt span', t.title || 'Agent');
    set('.wd', t.wf || (!feed.length && !t.done) ? t.activity || 'Starting' : PAgent.nowLine(s));
    const who = agentWho(t), wel = el.querySelector('.wwho');
    const whoHtml = who ? `<span>${esc(who.own)}</span>${who.runs.map(r => `<span class="x">${GL.right} ${esc(r)}</span>`).join('')}` : '';
    if (wel.dataset.sig !== whoHtml) { wel.dataset.sig = whoHtml; wel.innerHTML = whoHtml; wel.hidden = !who; wel.title = who ? who.title : ''; }
    const queued = [...S.pushing.map((p, i) => ({ id: 'p' + i, text: p.text, pushing: p.now ? 'now' : 'faster' })), ...S.queueItems].filter(q => agentMsg(q.text)?.id === id);
    // The counts (each part after the first leads with the dot), and under them when it was last heard from.
    const live = !t.done && s.key !== 'limit';
    const nums = [['.wq', queued.length ? `${queued.length} queued` : ''], ['.wc', t.tools ? `${t.tools} tool use${t.tools === 1 ? '' : 's'}` : ''], ['.wk', t.tokens ? `${fmtK(t.tokens)} tokens` : ''], ['.we', span((t.done ? t.endAt || now : now) - t.at)]];
    let lead = false; for (const [sel, text] of nums) { set(sel, text ? (lead ? ` ${GL.dot} ` : '') + text : ''); lead = lead || !!text; }
    set('.wl', t.wf ? '' : live ? `active ${PAgent.ago(s.idleMs)}` : t.endAt ? `ended ${PAgent.ago(now - t.endAt)}` : '');
    el.querySelector('.wn').title = `Started at ${clockTime(t.at)}`;
    el.querySelector('.wl').title = t.wf || !s.last ? '' : `Last heard from at ${clockTime(s.last)}: a message, a tool call, a result or a progress report`;
    el.classList.toggle('done', !!t.done);
    if (!t.wf && S.taskOpen.has(id)) panelSync(el, t, s, feed, st, now);
    // Its queued messages, in the open row (drawn again only when they change).
    const qbox = el.querySelector('.aqueue');
    if (qbox) {
      const sig = queued.map(q => q.id + (q.pushing || '')).join(',') + (S.runId ? 'r' : '');
      if (qbox.dataset.sig !== sig) { qbox.dataset.sig = sig; qbox.innerHTML = queued.map(q => queueItemHtml(q, esc(agentMsg(q.text).text))).join(''); }
    }
  }
}
function toggleTask(id) {
  const el = $(`#agentRow .arun[data-task="${CSS.escape(id)}"]`), t = S.tasks.get(id); if (!el || !t) return;
  if (S.taskOpen.has(id)) {
    S.taskOpen.delete(id); el.classList.remove('open', 'full'); el.querySelector('.apanel')?.remove(); el.querySelector('.witem').setAttribute('aria-expanded', 'false');
    // An agent that has ended leaves the list when its row is closed, and stays out of it when the chat is opened again.
    if (t.done) { S.taskGone.add(`${id}:${t.endAt || 0}`); S.tasks.delete(id); renderTasks(); renderQueue(); }
    return;
  }
  S.taskOpen.add(id); el.classList.add('open'); el.querySelector('.witem').setAttribute('aria-expanded', 'true');
  const p = document.createElement('div'); p.className = 'apanel';
  // A workflow: its phases and agents (wfDraw). There is no one agent to message.
  if (t.wf) { p.innerHTML = `<div class="afeed wfprog" tabindex="0" aria-label="The workflow's phases and agents"></div><div class="amsg"><button type="button" class="linkbtn" data-afull aria-pressed="false" title="Show every agent without scrolling the list">Show all</button><button type="button" class="linkbtn" data-ashow title="Show this workflow's step in the reply, with its plan and script">Show in reply</button></div>`; el.appendChild(p); renderTasks(); return; }
  // Messaging a running agent needs the provider's main agent to be able to pass a message on (capability agentMessages).
  const canMsg = !!PROV().capabilities?.agentMessages;
  const btns = `<button type="button" class="linkbtn" data-alatest title="Scroll the log to its newest step">Latest</button><button type="button" class="linkbtn" data-ashow title="Show this agent's step in the reply, with its tool results and diffs">Show in reply</button>`;
  const line = (cls, key, val) => `<div class="asrow${cls ? ' ' + cls : ''}"><span class="askey">${key}</span><span class="asval">${val}</span></div>`;
  const stat = `<div class="astat">${line('', 'Status', '<span class="asnow"></span><span class="asmeta"></span><span class="asquiet" hidden></span><pre class="ascmd" hidden></pre>')}${line('assaid', 'It said', '')}${line('', 'Done', '<span class="asdone"></span><span class="askept" hidden></span>')}${line('', 'Time', '<span class="astime"></span>')}${line('asfiles', 'Files changed', '')}${line('ascommits', 'Commits', '')}</div>`;
  p.innerHTML = `${stat}<div class="afeed" tabindex="0" aria-label="What this agent wrote and did"></div><div class="aqueue" aria-label="Messages queued for this agent"></div>${canMsg ? `<form class="amsg"><input type="text" maxlength="4000" placeholder="Message this agent" aria-label="Message this agent"><button type="submit" class="pill primary">Send</button>${btns}</form><div class="ahint">Queued like a message to the session, which passes it on to the agent: out when the session's reply ends, or sooner with Send faster or Send now. Neither stops the agents.</div>` : `<div class="amsg">${btns}</div>`}`;
  const box = p.querySelector('.afeed');
  feedFill(box, S.feeds.get(t.tool) || []);
  el.appendChild(p);
  renderTasks();
  box.scrollTop = box.scrollHeight;
}
// A message for one agent goes through the session: the main agent is the only one that can
// reach it, where the provider's agent has a tool for that (capability agentMessages: Claude
// Code's SendMessage, which also continues an agent that has finished). It is sent
// like any message typed while a reply runs: queued, and out when the turn ends.
// The message is wrapped in a note for the main agent; the queue, the agent's row and the chat
// show only who it is for and what you wrote (agentMsg reads the wrapping back).
const AGENT_MSG_RE = /^Message from me for the agent "([^\n]*)" \(agent id ([^)\n]+)\):\n\n([\s\S]*)\n\nPass this on to that agent now with SendMessage \(to: "[^"\n]*"\), word for word\.[^\n]*$/;
function agentMsg(text) { const m = AGENT_MSG_RE.exec(String(text || '').trim()); return m ? { title: m[1], id: m[2], text: m[3] } : null; }
function messageTask(id, text) {
  const t = S.tasks.get(id); if (!t || !text.trim() || !PROV().capabilities?.agentMessages) return false;
  const msg = `Message from me for the agent "${t.title.replace(/"/g, "'")}" (agent id ${id}):\n\n${text.trim()}\n\nPass this on to that agent now with SendMessage (to: "${id}"), word for word. If it has already finished, that continues it. Then carry on with what you were doing.`;
  if (S.runId) enqueue(msg); else dispatch(msg);
  return true;
}
// How a message typed while a reply runs goes out. Queued (the default): when the session's
// agent has ended its reply, also while its background agents and commands still run (the back
// end sends it into the waiting turn; typed during that wait it goes at once). Send faster: into
// the running reply, taken up at the agent's next step, the way the CLI itself picks up a
// message typed meanwhile. Send now: the same, and what the agent is writing is cut short.
// Neither stops a tool call in progress, which ends first, or a background agent. Only Stop and
// send ('stop') ends the reply and all it has running. A reply that cannot take messages while
// it runs (another provider, a slash command) keeps a Send now or Send faster message queued.
const SEND_TIPS = {
  now: 'Send now: interrupts the agent. It leaves off what it is writing and reads this; a tool call in progress ends first, background agents carry on. (Ctrl+X)',
  faster: 'Send faster: the agent reads it as soon as it can, at its next step, after the tool call or message in progress. Nothing is interrupted. (Ctrl+X, then F)',
  stop: 'Stop and send: ends the reply now, with its running tool and its background agents, and sends this as the next message.',
};
// A queued message's row: what it says and Send now, Send faster, take back, remove. The same in the queue
// above the message box and in an agent's row (queueAct handles both).
function queueItemHtml(q, body, extra = '') {
  // On its way into the running reply (S.pushing): the agent takes it up by itself. Until it
  // does, the message can still be taken back to edit or removed (unpush), or the reply stopped for it.
  if (q.pushing) return `<div class="qitem pushing" data-p="${esc(q.id)}"><div class="qbubble">${body}${extra}</div><div class="qacts"><span class="qn" title="A tool call in progress ends first">${q.pushing === 'now' ? 'Sending now' : 'Sending at the next step'}</span><button class="qb qnow" data-qa="stop" title="${esc(SEND_TIPS.stop)}">Stop and send</button><button class="qb" data-qa="edit" title="Take back to edit">${icon('edit')}</button><button class="qb" data-qa="del" title="Cancel sending">${icon('x')}</button></div></div>`;
  const acts = q.early ? '' : `<button class="qb qnow" data-qa="now" title="${esc(SEND_TIPS.now)}">Send now</button><button class="qb qnow" data-qa="faster" title="${esc(SEND_TIPS.faster)}">Send faster</button><button class="qb" data-qa="edit" title="Take back to edit">${icon('edit')}</button><button class="qb" data-qa="del" title="Remove from queue">${icon('x')}</button>`;
  return `<div class="qitem" data-q="${q.id}"><div class="qbubble" title="Queued: sends when the agent's reply ends, also while its background agents still run">${body}${extra}</div><div class="qacts"><span class="qn">Queued</span>${acts}</div></div>`;
}
document.addEventListener('click', e => {
  const show = e.target.closest?.('#agentRow [data-ashow]');
  if (show) {
    const el = S.toolEls.get(S.tasks.get(show.closest('.arun').dataset.task)?.tool); if (!el) return;
    for (let p = el; p; p = p.parentElement?.closest('.steps, .tool')) p.classList.add('open');
    el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  // A workflow's list at its full height (the row then scrolls only when the window is too short for it).
  const latest = e.target.closest?.('#agentRow [data-alatest]');
  if (latest) { const box = latest.closest('.apanel').querySelector('.afeed'); box.scrollTop = box.scrollHeight; return; }
  // A step in an agent's log: its command in full, under it. A folded run of steps: all of them.
  const step = e.target.closest?.('#agentRow .afrow, #agentRow .afghead');
  if (step) {
    const on = step.parentElement.classList.toggle('open'); step.setAttribute('aria-expanded', on);
    if (step.classList.contains('afrow')) step.nextElementSibling.hidden = !on;
    return;
  }
  const full = e.target.closest?.('#agentRow [data-afull]');
  if (full) { const on = full.closest('.arun').classList.toggle('full'); full.textContent = on ? 'Show less' : 'Show all'; full.setAttribute('aria-pressed', on); return; }
  const b = e.target.closest?.('#agentRow .arun > .witem'); if (b) toggleTask(b.parentElement.dataset.task);
});
document.addEventListener('submit', e => {
  const f = e.target.closest?.('#agentRow .amsg'); if (!f) return;
  e.preventDefault();
  const inp = f.querySelector('input');
  if (messageTask(f.closest('.arun').dataset.task, inp.value)) inp.value = '';
});
$('#agentRow').addEventListener('click', e => queueAct(e));
function renderWork() {
  if (S.tasks.size) renderTasks();
  const t = $('#workText'); if (!t) return;
  $('#working').hidden = workIsAgents();
  if (S.waiting && $('#working')?.classList.contains('waiting')) { t.textContent = waitingText(); t.title = [...S.bg.values()].map(x => x.label).join('\n'); workRuns([...[...S.bg.values()].map(x => x.run), ...turnRunRefs()]); return; }
  workRuns(turnRunRefs());
  const secs = S.startedAt ? Math.round((Date.now() - S.startedAt) / 1000) : 0;
  const left = sleepLeft();
  const w = left ? `Waiting (${PWait.duration(left)} left)` : !S.work || S.work === 'Thinking' ? (S.verb || 'Thinking') : S.work;
  const n = liveTokens();
  const tok = n ? ` ${GL.dot} ${GL.down} ${TOK.exact && !TOK.chars ? '' : '~'}${n < 1000 ? n : (n / 1000).toFixed(n < 10000 ? 1 : 0) + 'k'} tokens` : '';
  t.textContent = `${w}...` + (secs ? `  ${PWait.duration(secs)}` : '') + tok;
  t.title = n ? 'Output tokens of this reply so far' + (TOK.exact ? '' : ' (estimated until the provider reports them)') : '';
}
// The chips of the runs a status line is about: each run once, at most eight.
function workRuns(refs) {
  const box = $('#workRuns'); if (!box) return;
  // The same run can be found two ways (by its id and as "the newest"): one chip.
  const seen = new Set(), chips = refs.map(runChip).join('').split(/(?=<button type="button" class="runchip")/).filter(c => { const k = S.ghRuns.get((c.match(/data-ghrun="([^"]*)"/) || [])[1]?.replace(/&amp;/g, '&'))?.d?.run.url || c; return c && !seen.has(k) && seen.add(k); });
  const h = chips.slice(0, 8).join('') + (chips.length > 8 ? `<span class="runmore">+${chips.length - 8}</span>` : '');
  if (box._h !== h) { box._h = h; box.innerHTML = h; }
}
function keepWorkingLast() { const w = $('#working'); if (w && w !== thread().lastElementChild) thread().appendChild(w); }
function hideWorking() { $('#working')?.remove(); }

// ============================================================ open / new session
async function openSession(id) {
  // A chat of the split view's pair: go to the pair instead of showing it twice.
  if (!SPLIT && window.Split && Split.intercept(id)) return;
  saveDraft(); stashRunOpts();
  closeStream();
  S.gen = (S.gen || 0) + 1; // what is still being built for the chat left behind (renderOlder) stops
  S.tailAt = 0;
  S.pendingProv = null; S.current = id; S.suggest = null; browserScope(id); restoreDraft(); loadRunOpts(); syncProvider(); S.toolEls.clear(); S.feeds.clear(); S.feedStats.clear(); S.wf.clear(); S.agentModel.clear(); S.agentRuns.clear(); S.agentIds.clear(); S.commits = []; S.edited = []; S.touched = []; S.seen.clear(); S.live = null; S.ctx = null; S.coldArmed = 0; S.fallback = null;
  S.cost = null; S.costMap = null; renderCost(); // never show the previous session's figure while this one loads
  S.wakes = []; renderWakes(); // nor what the previous session waits for (loadQueue loads this one's)
  document.body.classList.remove('home');
  markSeen(id); CFG.lastSession = id; saveCfg();
  renderList(); splitNotify();
  thread().innerHTML = '';
  let data;
  // Long chats open at once: the back end gives the last few exchanges only (?tail=1), drawn now.
  // The history above them is fetched and built off-screen afterwards (renderOlder).
  try { data = await getJSON('/api/session/' + id + '?tail=1'); } catch { if (S.current === id) thread().innerHTML = '<div class="errbox">Session not found.</div>'; return false; }
  if (S.current !== id) return;
  S.cwd = data.meta.cwd; S.meta = data.meta; if (data.provider) S.meta.provider = data.provider;
  window.dispatchEvent(new Event('prompter-session')); // the session's own view (Code, Git) comes back: workspace.js
  if (!syncProvider()) sanitizeRunOpts();
  renderSetup(); // clears the new-session "choose a folder" highlight
  S.cost = data.cost || null; S.costMap = data.cost?.perReply || null; S.costSeen = new Set(); S.turnCost = null;
  document.title = `${data.meta.title} ${GL.dot} Prompter`;
  bootMark('sessionData');
  const msgs = data.messages, old = data.older || null;
  fallbackOf(old ? old.scan.concat(msgs) : msgs);
  S.ext = { id, keys: new Set(extKeys(msgs)), live: !!data.external };
  for (const m of msgs) addMessage(m);
  // When the part drawn here begins. A running reply's earlier events that are older belong to the
  // history above it, which renderOlder draws: the replay leaves them out (attachRun).
  S.tailAt = old ? Date.parse((msgs.find(m => m.ts) || {}).ts || '') || 0 : 0;
  bootMark('sessionDrawn');
  // A reply still running is the last turn here: leave it open (no footer) so the live stream
  // continues the same bubble instead of starting a second one.
  const chatRunning = data.running && !String(data.running).startsWith('term:');
  if (chatRunning) S.turnCost = null; else { flushTurnCost(); closeAssistant(); }
  renderCost();
  setBusyExternal(!!data.external);
  // At the end before the first frame is drawn (the chat left behind may have been scrolled up),
  // and again once the layout has settled.
  scrollDown(true); requestAnimationFrame(() => scrollDown(true));
  if (old) renderOlder(id, old);
  if (data.running && !String(data.running).startsWith('term:')) attachRun(data.running, true); else setBusy(false);
  S.queueItems = []; S.earlyQueue = []; loadQueue();
  if (!data.running) adoptSessionModel(true); // quietly: the picker shows the chat's model, as for any chat opened
  syncPills(); updateCache();
  setCtx(data.meta.contextTokens ? { tokens: data.meta.contextTokens, max: data.meta.contextWindow || undefined } : null);
  if (!data.running) loadContext(id);
  if (S.view === 'term' && !(S.term && !S.term.done && S.term.sessionId === id)) setView('chat');
  // Left in its terminal: back there, unless that would end another session's running terminal.
  if (S.view === 'chat' && S.current === id && (!data.running || String(data.running).startsWith('term:')) && CFG.viewBy && CFG.viewBy[id] === 'term' && PROV().capabilities.terminal !== false) {
    if (S.term && !S.term.done) { if (S.term.sessionId === id) setView('term'); } else openTerminal();
  }
  if (S.view === 'chat') $('#input').focus();
  // An idle chat: the on-device model's suggested next message (ondevice.js).
  if (!data.running && S.current === id && window.OnDeviceUI) OnDeviceUI.afterReply(id);
}
// ---------- run choices per chat ----------
// Model, 1M context, effort, fast mode and permission mode belong to the chat they were picked
// in: switching chats saves the current ones with the chat you leave and loads the other's. A
// chat with nothing saved continues with the model it last used (settings defaults for the
// rest). The new-session screen ("__new") keeps its own, the starting point for new chats.
// provider: the one picked for a new session. optsFor: the provider the choices below were made under.
const OPT_KEYS = ['model', 'customModel', 'ctx1m', 'effort', 'fast', 'perm'];
const RUN_KEYS = ['provider', 'optsFor', 'sentModel', ...OPT_KEYS]; // sentModel: what the chat's last message was sent with
const runKey = () => S.current || '__new';
function stashRunOpts() {
  if (S.noStash) return;
  CFG.runOpts = CFG.runOpts || {};
  CFG.runOpts[runKey()] = Object.fromEntries(RUN_KEYS.map(k => [k, CFG[k]]));
  // Keep the newest 400 chats' choices.
  const keys = Object.keys(CFG.runOpts).filter(k => k !== '__new');
  if (keys.length > 400) for (const k of keys.slice(0, keys.length - 400)) delete CFG.runOpts[k];
  saveCfg();
}
function loadRunOpts() {
  CFG.runOpts = CFG.runOpts || {};
  let o = CFG.runOpts[runKey()];
  if (!o && S.current) {
    // Never set here: the model this chat last used, everything else from your defaults.
    // Your new-session defaults carry over only when they are for the same provider.
    const sess = (S.sessions || []).find(x => x.id === S.current);
    const used = sess?.model || '';
    const nb = CFG.runOpts.__new || {};
    const base = sess?.provider && sess.provider !== (nb.provider || APP?.defaultProvider) ? {} : nb;
    o = { ...Object.fromEntries(RUN_KEYS.map(k => [k, base[k] ?? DEFAULT_CFG[k]])), model: used ? String(used).replace(/\[1m\]$/, '') : (base.model ?? ''), customModel: '', sentModel: '', ctx1m: /\[1m\]$/.test(String(used || '')), optsFor: sess?.provider || base.optsFor || '' };
  }
  if (!o) return;
  for (const k of RUN_KEYS) CFG[k] = o[k] ?? DEFAULT_CFG[k];
  saveCfg(); syncPills(); updateCache();
}
// The history above the recent part of a long chat: fetched a piece at a time (the back end kept
// it: old.token), built off-screen in short idle-time chunks and then put above what is drawn
// (you start at the bottom anyway).
function renderOlder(id, old) {
  const holder = document.createElement('div'), gen = S.gen;
  let list = [], i = 0, from = 0;
  const idle = cb => (window.requestIdleCallback ? requestIdleCallback(cb, { timeout: 200 }) : setTimeout(cb, 16));
  const gone = () => S.current !== id || S.gen !== gen; // switched away (and maybe back: that open builds its own)
  const more = async () => {
    let part = null;
    try { part = await getJSON(`/api/session/${id}/older?token=${encodeURIComponent(old.token)}&from=${from}`); } catch {}
    if (gone()) return;
    // The back end no longer has the view (it restarted, or many chats were opened since): the whole record, once.
    if (!part) { try { part = { messages: (await getJSON('/api/session/' + id)).messages.slice(from, old.count), next: null }; } catch { part = { messages: [], next: null }; } }
    if (gone()) return;
    list = part.messages || []; i = 0; from = part.next;
    idle(step);
  };
  const step = () => {
    if (gone()) return;
    const last = from == null;
    S.renderTarget = holder;
    try {
      const until = performance.now() + 10;
      while (i < list.length && performance.now() < until) addMessage(list[i++]);
      if (i >= list.length && last) { flushTurnCost(); closeAssistant(); }
    } finally { S.renderTarget = null; }
    if (i < list.length) { idle(step); return; }
    if (!last) { more(); return; }
    const m = $('#msgs'), fromBottom = m.scrollHeight - m.scrollTop;
    const frag = document.createDocumentFragment();
    while (holder.firstChild) frag.appendChild(holder.firstChild);
    $('#thread').prepend(frag);
    // Keep what is on screen in place, in the same frame: the end of the chat, or what you're reading.
    m.scrollTop = S.stick ? m.scrollHeight : m.scrollHeight - fromBottom;
  };
  more();
}
function newSession(cwd) {
  saveDraft(); stashRunOpts();
  closeStream();
  S.current = null; S.tailAt = 0; browserScope(''); S.pendingProv = null; restoreDraft(); loadRunOpts(); S.cwd = null; S.meta = null; S.fallback = null; if (!syncProvider()) sanitizeRunOpts(); startOnDefaultModel(); S.cost = null; S.costMap = null; S.toolEls.clear(); S.feeds.clear(); S.feedStats.clear(); S.wf.clear(); S.agentModel.clear(); S.agentRuns.clear(); S.agentIds.clear(); S.commits = []; S.edited = []; S.touched = []; S.seen.clear(); S.live = null; S.ctx = null;
  if (cwd) { CFG.newCwd = cwd; saveCfg(); }
  window.dispatchEvent(new Event('prompter-session'));
  document.body.classList.add('home');
  document.title = 'Prompter';
  thread().innerHTML = '';
  renderList(); splitNotify(); setBusy(false); setCtx(null); renderCost(); syncPills(); updateCache(); S.queueItems = []; S.earlyQueue = []; renderQueue(); S.wakes = []; renderWakes();
  if (S.view === 'term') setView('chat');
  $('#input').focus();
  renderSetup();
}

// The new-session screen prompts for a folder and instructions (chosen with the dropdowns below).
function renderSetup() {
  const el = $('#setup'); if (!el) return;
  const need = !S.current && !CFG.newCwd;
  $('#folderBtn').classList.toggle('need', need);
  const multi = APP && APP.providers.length > 1;
  el.innerHTML = S.current ? '' : need ? `Choose a folder (or <b>No folder</b>)${multi ? ', provider' : ''} and instructions below.` : `Folder${multi ? ', provider' : ''} and instructions are set below; change them any time before your first message.`;
}


$('#newBtn').onclick = () => newChat();

// ============================================================ menus (dropups)
const MENUS = ['folderMenu', 'costMenu', 'ctxMenu', 'modelMenu', 'limitsPop'];
const RENDER = { limitsPop: renderLimitsPop };
function menuOpen(id) { return $('#' + id).classList.contains('on'); }
function closeMenus(except) {
  for (const id of MENUS) if (id !== except) { $('#' + id).classList.remove('on'); $('#' + id).previousElementSibling?.classList.remove('open'); }
  $('#slash').classList.remove('on');
  if (window.CM) CM.close({ refocus: false });
}
function toggleMenu(id, force) {
  const m = $('#' + id), open = force ?? !m.classList.contains('on');
  closeMenus(id);
  m.classList.toggle('on', open);
  m.previousElementSibling?.classList.toggle('open', open);
  if (open) { placeMenu(m); const r = RENDER[id] && RENDER[id](); if (r && r.then) r.then(() => placeMenu(m)); else placeMenu(m); }
}
// Open up or down, whichever has more room, and scroll inside the window instead of overflowing it.
function placeMenu(m) {
  const btn = m.previousElementSibling; if (!btn) return;
  const r = btn.getBoundingClientRect(), gap = 8, pad = 10;
  const above = r.top - gap - pad, below = innerHeight - r.bottom - gap - pad;
  const up = above >= below || above >= m.scrollHeight;
  m.style.top = up ? 'auto' : `calc(100% + ${gap}px)`;
  m.style.bottom = up ? `calc(100% + ${gap}px)` : 'auto';
  m.style.maxHeight = Math.max(160, up ? above : below) + 'px';
}
for (const id of MENUS) {
  const btn = $('#' + id).previousElementSibling;
  btn.addEventListener('click', e => { e.stopPropagation(); toggleMenu(id); });
  $('#' + id).addEventListener('click', e => e.stopPropagation());
}
document.addEventListener('click', e => { if (!e.target.closest('.menu') && !e.target.closest('.pill') && !e.target.closest('#limits')) closeMenus(); });

// ---------- folder ----------
function syncFolder() {
  const f = S.current ? S.cwd : CFG.newCwd;
  // A session that edits in a worktree of its folder's repository (or another checkout) says so:
  // its folder is not where the changes are.
  const away = S.current && typeof WS !== 'undefined' && WS ? WS.repos().filter(r => r.edited && r.worktreeOf) : [];
  const wt = away.slice(0, 2).map(r => `<span class="fwt">worktree ${esc(r.name)}${r.branch ? ` ${GL.dot} ${esc(r.branch)}` : ''}</span>`).join('');
  $('#folderLabel').innerHTML = f === NOFOLDER ? 'No folder' : f ? (isScratch(f) ? 'No folder <small>(scratch)</small>' : `${esc(base(f))} <small>(${esc(tilde(f))})</small>${wt}`) : 'Choose folder';
  $('#folderBtn').title = (f || 'Choose a folder') + away.map(r => `\nWorking in a worktree of ${base(r.worktreeOf)} (a separate checkout): ${tilde(r.path)}${r.branch ? `, branch ${r.branch}` : ''}`).join('');
}
RENDER.folderMenu = () => {
  const m = $('#folderMenu');
  const row = (act, ic, label, sub = '') => `<button class="mi" data-act="${act}">${icon(ic)}<span class="mt"><b>${label}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</span></button>`;
  if (S.current) {
    m.innerHTML = `<div class="mh">Session folder</div><div class="mrow"><code style="font-size:12px;word-break:break-all">${esc(S.cwd || 'unknown')}</code></div>`
      + row('copy', 'copy', 'Copy path') + row('openfolder', 'folder', 'Open folder')
      + '<div class="msep"></div>' + (PROV().capabilities.terminal !== false ? row('terminal', 'terminal', 'Resume in terminal', 'Interactive CLI in the Terminal view') : '') + (PROV().resumeCommand ? row('copyresume', 'copy', 'Copy CLI resume command', `cd ... && ${PROV().resumeCommand.replace('{id}', '...')}`) : '')
      + '<div class="msep"></div>' + row('newhere', 'plus', 'New session in this folder')
      + '<div class="mrow note">A session stays in the folder it started in. Start a new session to use another folder.</div>';
  } else {
    const known = S.sessions.map(s => s.cwd).filter(c => c && !isScratch(c));
    m.innerHTML = `<div class="mh">Folder for the new session</div>
      <button class="mi ${CFG.newCwd === NOFOLDER ? 'cur' : ''}" data-cwd="${NOFOLDER}">${icon('check', 'i check')}<span class="mt"><b>No folder</b><small>A fresh scratch folder in ${esc(APP ? tilde(APP.paths.scratchRoot) : 'Prompter\'s data folder')}</small></span></button>
      <div class="mrow folderrow"><input class="fi" id="folderIn" aria-label="Search folders or enter a full path" placeholder="Search folders or enter a full path">${BRIDGE?.dialog?.openFolder ? `<button class="pill" data-act="browse" title="Pick the folder in your system's folder dialog">${icon('folder')}Browse...</button>` : ''}</div>
      <div id="folderList"></div>`;
    const input = $('#folderIn'), list = $('#folderList');
    const fullPath = q => /^(?:[a-z]:)?[\\/]/i.test(q);
    let matches, index;
    const draw = () => {
      const q = input.value.trim();
      matches = PLogic.folderMatches(known, CFG.hiddenFolders, q);
      // Enter still accepts an absolute path, even if it prefixes a known folder.
      index = q && !fullPath(q) && matches.length ? 0 : -1;
      list.innerHTML = matches.map((c, i) =>
        `<div class="folderitem"><button class="mi${c === CFG.newCwd ? ' cur' : ''}${i === index ? ' sel' : ''}" data-cwd="${esc(c)}" title="${esc(c)}">${icon('folder')}<span class="mt"><b>${esc(base(c))}</b><small>${esc(tilde(c))}</small></span>${icon('check', 'i check')}</button>
        <button class="eye" data-forget="${esc(c)}" aria-label="Remove ${esc(c)} from list" title="Remove from list">${icon('x')}</button></div>`).join('') ||
        `<div class="mrow note">${q ? 'No matching folders. ' : ''}Enter a full path and press Enter.</div>`;
    };
    draw();
    input.oninput = () => { draw(); list.scrollTop = 0; };
    input.onkeydown = e => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        const q = input.value.trim();
        pickFolder(matches[index] || (fullPath(q) ? q : ''));
      } else if (matches.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        index = e.key === 'ArrowDown' ? (index + 1) % matches.length : index <= 0 ? matches.length - 1 : index - 1;
        list.querySelector('.sel')?.classList.remove('sel');
        const row = list.children[index].querySelector('.mi');
        row.classList.add('sel'); row.scrollIntoView({ block: 'nearest' });
      }
    };
    list.onclick = e => {
      const path = e.target.closest('[data-forget]')?.dataset.forget;
      if (!path) return;
      CFG.hiddenFolders.push(path);
      if (CFG.newCwd === path) { CFG.newCwd = ''; syncFolder(); validateSend(); renderSetup(); }
      saveCfg(); draw(); input.focus();
    };
    input.focus();
  }
};
function pickFolder(c) {
  c = String(c || '').trim(); if (!c) return;
  CFG.hiddenFolders = CFG.hiddenFolders.filter(path => path !== c);
  CFG.newCwd = c; saveCfg(); closeMenus(); syncFolder(); validateSend(); renderSetup(); $('#input').focus();
}
$('#folderMenu').addEventListener('click', async e => {
  const c = e.target.closest('[data-cwd]'); if (c) { pickFolder(c.dataset.cwd); return; }
  const a = e.target.closest('[data-act]'); if (!a) return;
  // A folder picked in the system's dialog, starting at the one chosen last (else home).
  if (a.dataset.act === 'browse') {
    const from = CFG.newCwd && CFG.newCwd !== NOFOLDER && !isScratch(CFG.newCwd) ? CFG.newCwd : APP?.paths?.home;
    let r = [];
    try { r = await BRIDGE.dialog.openFolder({ defaultPath: from }); } catch (err) { toast(err.message); return; }
    if (r && r[0]) pickFolder(r[0]); else $('#folderIn')?.focus();
    return;
  }
  closeMenus();
  try {
    if (a.dataset.act === 'copy') copyText(S.cwd, 'path');
    if (a.dataset.act === 'openfolder') await postJSON(`/api/session/${S.current}/open-folder`);
    if (a.dataset.act === 'terminal') openTerminal();
    if (a.dataset.act === 'copyresume') copyText(resumeCommand(S.cwd, S.current), 'resume command');
    if (a.dataset.act === 'newhere') newSession(S.cwd && !isScratch(S.cwd) ? S.cwd : null);
  } catch (err) { toast(err.message); }
});

// ---------- instructions ----------
// Where a session or a captured prompt came from, as its provider names it (promptSources).
const promptSource = ep => PROV().promptSources?.[ep] || null;
// New sessions without a choice: the provider's own prompt, nothing added. The built-in agent
// (API and local models) has no prompt of its own, so its plain one is the Prompter set.
const instrBase = () => (PROV().kind === 'api' && PROV().capabilities?.instructionSets ? 'set:prompter' : '__default');
// A choice for new sessions belongs to the model it was made for ('' = the provider's default model).
const instrKey = () => `${provId()}/${CFG.customModel.trim() || CFG.model || ''}`;
// The choice in force: the session's own (kept as it is unless changed), or the model's for new
// sessions. One this provider no longer offers (a captured prompt that is gone) falls back.
function curInstr() {
  if (S.current) return CFG.instrSess[S.current] || '__recorded';
  const v = (CFG.instrModel || {})[instrKey()] || instrBase(), opts = instrOptions();
  if (v.startsWith('set:') && !S.instrSets && PROV().capabilities?.instructionSets) return v; // the list is still loading
  return !opts.length || opts.some(o => o.v === v) ? v : (opts.find(o => o.v === instrBase()) || opts[0]).v;
}
function setInstr(v) {
  if (S.current) { if (v === '__recorded') delete CFG.instrSess[S.current]; else CFG.instrSess[S.current] = v; }
  else { CFG.instrModel = CFG.instrModel || {}; if (v === instrBase()) delete CFG.instrModel[instrKey()]; else CFG.instrModel[instrKey()] = v; }
  saveCfg(); syncPills(); updateCache(); renderSetup();
}
// Values: '__recorded' (the session as it is), 'set:<id>' (one of Prompter's sets), '__default'
// (the provider's own prompt), a captured prompt's entrypoint, 'custom'.
function instrOptions() {
  const caps = new Set((S.prompts || []).map(p => p.entrypoint));
  const out = [];
  const pv = PROV(), pc = pv.capabilities || {};
  if (!pc.instructions && !pc.customInstructions && !pc.instructionSets) return [];
  const api = pv.kind === 'api', base = instrBase();
  if (S.current) out.push({ v: '__recorded', t: 'Session default', d: pc.instructions ? `As this session started (${promptSource(S.meta?.entrypoint)?.origin || 'unknown'})` : 'As this session is set up', view: pc.capturedPrompts ? 'session' : null });
  // The provider's own prompt first. The built-in agent has none of its own: its plain one is the Prompter set.
  const own = [...caps].find(ep => promptSource(ep)?.own) || null; // the captured prompt that is the provider's own, to view it
  if (!api) out.push({ v: '__default', t: `${pv.displayName}'s own`, d: pv.ownPromptNote || `${pv.displayName}'s own prompt, unchanged`, view: own, def: base === '__default' });
  else if (!pc.instructionSets || !(S.instrSets || []).length) out.push({ v: '__default', t: 'Built-in', d: "Prompter's coding-agent prompt", def: base === '__default' });
  if (pc.instructionSets) for (const s of S.instrSets || []) out.push({ v: 'set:' + s.id, t: s.name, d: s.description, view: 'set:' + s.id, def: base === 'set:' + s.id });
  // Prompts captured from the provider's other apps, the ones it offers as a choice.
  for (const ep of caps) { const src = promptSource(ep); if (src?.pick) out.push({ v: ep, t: src.name, d: src.note || `Prompt captured from ${src.name}`, view: ep }); }
  out.push({ v: 'custom', t: 'Custom', d: 'Write your own' });
  return out;
}
function instrBody() {
  const v = curInstr();
  if (v === '__recorded' || (v === '__default' && !S.current)) return null;
  if (v === '__default') return { mode: 'fresh' };
  if (v === 'custom') return { mode: 'custom', text: CFG.customText };
  if (v.startsWith('set:')) return { mode: 'set', id: v.slice(4) };
  return { mode: 'captured', source: v };
}
function syncInstr() {
  const v = curInstr(), o = instrOptions().find(x => x.v === v);
  S.instrName = o ? o.t : v.startsWith('set:') ? v.slice(4).replace(/^./, c => c.toUpperCase()) : v;
  $('#instrLabel').textContent = 'Instructions: ' + S.instrName;
}
// Worth a place in the pill: a choice other than the plain one (a session's own is as it started).
const instrShown = () => { const v = curInstr(); return v !== '__recorded' && v !== instrBase(); };
// The Instructions section of the model menu (the system prompt the session runs with).
function instrSectionHtml(m) {
  const v = curInstr();
  if (!instrOptions().length) return '';
  // Folded to the choice in force; a click on the heading shows the list.
  const open = !!m.dataset.instr || v === 'custom' || !!m.dataset.append;
  const whose = S.current ? 'this session' : `new sessions with ${CFG.customModel.trim() || CFG.model ? prettyModel(selModel()) : 'the default model'}`;
  let html = `<div class="msep"></div><button class="msec ${open ? 'open' : ''}" data-instrfold="1" aria-expanded="${open}" title="The system prompt, for ${esc(whose)} (chat and terminal)">${icon('chev', 'i chev')}<span>Instructions</span><small>${esc(S.instrName || '')} ${GL.dot} ${esc(whose)}</small></button>`;
  if (!open) return html;
  html += `<div class="mlist instrlist">${instrOptions().map(o => `<div class="mi ${v === o.v ? 'cur' : ''}" data-instr="${esc(o.v)}">${icon('check', 'i check')}<span class="mt"><b>${esc(o.t)}${o.def ? ' <em class="idef">default</em>' : ''}</b><small>${esc(o.d)}</small></span>${o.view ? `<button class="eye" data-view="${esc(o.view)}" title="View" aria-label="View ${esc(o.t)}">${icon('eye')}</button>` : ''}</div>`).join('')}</div>`;
  if (v === 'custom') html += `<div class="mrow"><textarea class="fi" id="customText" rows="6" placeholder="Your system prompt (replaces ${esc(PROV().displayName)}'s)">${esc(CFG.customText)}</textarea></div>`;
  // Where the provider puts the text, when it is not simply its system prompt.
  if (PROV().instructionsNote && v !== '__default' && v !== '__recorded') html += `<div class="mrow note">${esc(PROV().instructionsNote)}</div>`;
  const showAppend = CFG.append || m.dataset.append;
  html += showAppend ? `<div class="mrow"><div class="lbl"><span>Extra instructions (added at the end)</span></div><textarea class="fi" id="appendText" rows="3">${esc(CFG.append)}</textarea></div>`
    : `<button class="mi" data-addappend="1">${icon('plus')}<span class="mt"><b>Add extra instructions</b></span></button>`;
  if (S.current && v !== '__recorded') html += `<div class="mrow note warn">Used from your next reply. Switching re-writes the prompt cache once.</div>`;
  return html;
}
// Clicks in the Instructions section; true when handled.
function instrClick(e) {
  const m = $('#modelMenu');
  const eye = e.target.closest('[data-view]'); if (eye) { closeMenus(); openViewer(eye.dataset.view); return true; }
  if (e.target.closest('[data-addappend]')) { m.dataset.append = '1'; RENDER.modelMenu(true); $('#appendText')?.focus(); return true; }
  if (e.target.closest('[data-instrfold]')) { if (m.dataset.instr) { delete m.dataset.instr; delete m.dataset.append; } else m.dataset.instr = '1'; RENDER.modelMenu(true); return true; }
  const o = e.target.closest('[data-instr]'); if (!o) return false;
  setInstr(o.dataset.instr);
  RENDER.modelMenu(true);
  if (o.dataset.instr === 'custom') $('#customText')?.focus();
  return true;
}
$('#modelMenu').addEventListener('input', e => {
  if (e.target.id === 'modelSearch') { $('#modelMenu').dataset.q = e.target.value; RENDER.modelMenu(true); return; }
  if (e.target.id === 'customText') { CFG.customText = e.target.value; saveCfg(); }
  if (e.target.id === 'customModelInput') { CFG.customModel = e.target.value.trim(); saveCfg(); syncPills(); }
  if (e.target.id === 'appendText') { CFG.append = e.target.value; saveCfg(); }
});

// ---------- permission mode ----------
// Every provider lists its own modes (permissionModes). Rows are [id, label, description, short label, danger].
// A mode with id '' and `settings` leaves the mode to the CLI's own settings (the catalog's
// permissionMode says what that is). `modelFlag`: only for models whose catalog entry has that
// flag; `preferred`: with nothing picked and the settings at Ask, such a model starts in it.
const permModes = () => PROV().permissionModes || [];
function permList() { return permModes().map(m => [m.id, m.label, m.description || '', m.tiny || m.label, !!m.danger]); }
const permName = id => permModes().find(m => m.id === id)?.label || id;
// The mode in effect when nothing is picked: the provider's default; or, where the CLI's settings
// decide, a preferred mode the picked model supports while the settings leave it at Ask.
function defaultPerm() {
  const p = PROV();
  if (p.defaultPermissionMode) return p.defaultPermissionMode;
  if (!permModes().some(m => m.settings)) return '';
  const d = S.catalog?.permissionMode;
  if (d && d !== 'default') return '';
  const pref = permModes().find(m => m.preferred && (!m.modelFlag || findModel(pickedModelId())?.catalog?.[m.modelFlag] === true));
  return pref ? pref.id : '';
}
// The mode in effect: the pick, else the default ('' = the CLI's own settings).
const curPerm = () => CFG.perm || defaultPerm();
function permLabel() {
  if (curPerm()) return permName(curPerm());
  const d = S.catalog?.permissionMode;
  return d ? permName(d) : permModes().find(m => m.id === '')?.tiny || 'Mode';
}
// Modes the selected model can't use (from the CLI's model catalog): value -> reason.
function permUnavailable(sel) {
  const cat = sel?.catalog, out = {};
  for (const m of permModes()) if (m.modelFlag && cat && cat[m.modelFlag] === false) out[m.id] = `${sel.label} doesn't support ${m.label} mode`;
  return out;
}
function permSectionHtml(sel) {
  const d = S.catalog?.permissionMode, off = permUnavailable(sel);
  const list = permList(), cur = curPerm();
  if (!list.length) return '';
  return `<div class="mrow"><div class="lbl"><span>Permission mode</span><span>${esc(list.find(p => p[0] === cur)?.[2] || '')}${!cur && d ? ` (${esc(permName(d))})` : ''}</span></div><div class="seg wrap perms">${list.map(([v, , desc, tiny, danger]) => `<button data-perm="${v}" class="${cur === v ? 'on' : ''} ${danger ? 'danger' : ''}" ${off[v] ? 'disabled' : ''} title="${esc(off[v] || desc)}">${esc(tiny)}</button>`).join('')}</div></div>` + folderRulesHtml();
}
// "Always allow in this folder" answers, for a provider whose agent keeps them itself (folderRules):
// listed under the permission mode, each with a button that takes it back.
const rulesCwd = () => (S.current ? S.cwd : CFG.newCwd) || '';
function folderRulesHtml() {
  const cwd = rulesCwd(); if (!PROV().folderRules || !cwd || cwd === '__nofolder') return '';
  const key = provId() + '\n' + cwd;
  // Asked again when the list is a few seconds old: a reply may have added a rule meanwhile.
  if (S.rules?.key !== key || Date.now() - S.rules.at > 5000) {
    S.rules = { key, list: S.rules?.key === key ? S.rules.list : [], at: Date.now() };
    getJSON(pq('/api/rules?cwd=' + encodeURIComponent(cwd))).then(r => { if (S.rules?.key !== key) return; const was = JSON.stringify(S.rules.list); S.rules.list = r.rules || []; S.rules.at = Date.now(); if (was !== JSON.stringify(S.rules.list) && menuOpen('modelMenu')) RENDER.modelMenu(true); }).catch(() => {});
  }
  if (!S.rules.list.length) return '';
  return `<div class="mrow"><div class="lbl"><span>Always allowed in this folder</span></div>${S.rules.list.map((r, i) => `<div class="lbl"><code>${esc(r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)}</code><button class="linkbtn" data-rmrule="${i}" title="Ask again for this">Remove</button></div>`).join('')}</div>`;
}
async function removeFolderRule(i) {
  const rule = S.rules?.list[i]; if (!rule) return;
  try { const r = await postJSON(pq('/api/rules'), { cwd: rulesCwd(), rule }); S.rules.list = r.rules || []; } catch (e) { toast(e.message); }
  if (menuOpen('modelMenu')) RENDER.modelMenu(true);
}
// Bypass runs every tool unasked: confirm once per session (and once for a new session).
async function setPerm(v) {
  const row = permList().find(x => x[0] === v);
  if (row && row[4] && curPerm() !== v && !(S.bypassOk || new Set()).has(S.current || '__new')) {
    const name = row[1];
    const ok = await confirmDialog({ title: `Switch to ${name}?`, body: `${name} runs every tool without asking, including shell commands and file deletion.`, ok: `Use ${name}`, danger: true });
    if (!ok) return false;
    (S.bypassOk = S.bypassOk || new Set()).add(S.current || '__new');
  }
  CFG.perm = v; saveCfg(); syncPills(); rememberNewChoices();
  // A turn that is running takes the new mode for its prompts too (the next turn starts in it).
  if (S.runId) postJSON(`/api/run/${S.runId}/mode`, { mode: v || curPerm() }).catch(() => {});
  else if (S.current) postJSON(`/api/session/${S.current}/mode`, { mode: curPerm() }).catch(() => {}); // for turns Prompter starts (queue, wake-ups)
  return true;
}

// ---------- model ----------
// S.models = { models: [{ id, label, aliases, catalog, pricing, has1m, sessions, usedAt, status, checking }], settingsModel, defaultModel }
const allModels = () => S.models?.models || [];
function findModel(v) {
  if (!v) return null;
  const id = String(v).replace(/\[1m\]$/, '');
  return allModels().find(m => m.id === id || m.aliases.includes(id) || m.catalog?.value === v) || null;
}
function migrateModelCfg() {
  // Older configs stored aliases ("opus") or "[1m]" values; normalise to a full id + ctx1m.
  if (!CFG.model || !S.models) return;
  const m = findModel(CFG.model);
  if (/\[1m\]$/.test(CFG.model)) CFG.ctx1m = true;
  if (m && m.id !== CFG.model) { CFG.model = m.id; saveCfg(); }
}
function prettyModel(v) {
  if (!v) {
    if (S.models?.settingsModel) return prettyModel(S.models.settingsModel);
    const d = S.models?.defaultModel?.resolvedModel;
    return d ? prettyModel(d) : 'Default model';
  }
  const m = findModel(v);
  return (m ? m.label : String(v)) + (/\[1m\]$/.test(v) ? ' 1M' : '');
}
// A preferred model (Prompter's pick, else settings.json) is usable when the account offers it and
// it hasn't failed an access check or a reply. If not, use the newest usable model of the same
// family, else the CLI's recommended default, else the newest usable model.
function isUsable(v) {
  if (!S.models) return true; // not loaded yet: don't second-guess
  const m = findModel(v);
  // Only a list checked against the account (modelProbe) says what it offers; elsewhere an unlisted ID may well work.
  if (!m) return !PROV().capabilities.modelProbe;
  return !(m.status && m.status.ok === false);
}
function latestUsable(pref) {
  const ok = allModels().filter(m => !(m.status && m.status.ok === false));
  const fam = findModel(pref)?.family || modelIdParts(pref)?.family;
  const same = ok.filter(m => m.family === fam).sort((a, b) => b.version - a.version)[0];
  if (same) return same.id;
  const def = S.models?.defaultModel?.resolvedModel;
  if (def && ok.some(m => m.id === def)) return def;
  return (ok.find(m => m.latest) || ok[0])?.id || '';
}
// The default for new chats: the one picked with "Make default" (CFG.defaultModel, per provider),
// else the CLI's own (settings.json, or its recommended model). A pick on the new-chat screen
// lasts for that chat only: the next new chat starts on the default again.
function defaultModelId() {
  const d = CFG.defaultModel;
  if (d && d.provider === provId() && findModel(d.model) && isUsable(d.model)) return findModel(d.model).id;
  const sm = S.models?.settingsModel;
  return findModel(sm && isUsable(sm) ? sm : (sm ? latestUsable(sm) : S.models?.defaultModel?.resolvedModel))?.id || '';
}
// A choice made on the new-chat screen is kept for the next new chats too: the run options as the
// screen's own (runOpts.__new), and the model as the one new chats start on (CFG.defaultModel).
function rememberNewChoices() {
  if (S.current) return;
  stashRunOpts();
  if (CFG.customModel.trim()) return;
  CFG.defaultModel = CFG.model ? { provider: provId(), model: CFG.model } : (CFG.defaultModel?.provider === provId() ? null : CFG.defaultModel);
  saveCfg();
}
function startOnDefaultModel() {
  const d = CFG.defaultModel;
  CFG.model = d && d.provider === provId() ? d.model : ''; CFG.customModel = '';
  if (S.models) fitOptsToModel();
  saveCfg(); syncPills(); updateCache();
}
function effectiveModel() {
  const pref = CFG.model || S.models?.settingsModel || '';
  if (!pref || isUsable(pref)) return { pref, use: CFG.model, fellBack: false };
  return { pref, use: latestUsable(pref), fellBack: true };
}
function selModel() {
  if (CFG.customModel.trim()) return CFG.customModel.trim();
  const e = effectiveModel();
  if (!e.use) return ''; // let the CLI use settings.json
  const m = findModel(e.use);
  return e.use + (CFG.ctx1m && m?.window1m ? '[1m]' : '');
}
// The full ID the picker stands for right now ("" = the CLI's default, when that is not known).
const pickedModelId = () => { const sel = selModel(); return String(modelMeta(sel)?.resolvedModel || sel || S.models?.defaultModel?.resolvedModel || '').replace(/\[1m\]$/, ''); };
// Effort, permission mode and 1M context that the picked model does not have go back to default.
function fitOptsToModel() {
  const lv = modelMeta(CFG.model)?.supportedEffortLevels;
  if (CFG.effort && lv && !lv.includes(CFG.effort)) CFG.effort = '';
  const offNow = permUnavailable(findModel(CFG.model));
  if (CFG.perm && offNow[CFG.perm]) { toast(`${offNow[CFG.perm]}; permission mode reset to your default`); CFG.perm = ''; }
  if (!findModel(CFG.model)?.window1m) CFG.ctx1m = false;
}
// A chat whose last reply came from another model than the one it was sent with (a fallback
// model took over, or the CLI moved the session) continues on that model: the picker follows it,
// so the next message reuses the cache instead of switching back. A model you picked since the
// message was sent stands.
function adoptSessionModel(quiet) {
  if (settleFallback() || (CFG.fbBack && CFG.fbBack[S.current] != null)) return; // the user chose to go back
  const used = S.meta?.model, sent = CFG.sentModel;
  if (!S.current || !used || !sent || used === sent || pickedModelId() !== sent) return;
  const m = findModel(used);
  if (!m || (m.status && m.status.ok === false)) return;
  CFG.model = m.id; CFG.customModel = ''; fitOptsToModel();
  CFG.sentModel = pickedModelId();
  saveCfg(); syncPills(); updateCache();
  if (menuOpen('modelMenu')) RENDER.modelMenu(true);
  if (!quiet) toast(`The last reply came from ${m.label}, not ${prettyModel(sent)}: this chat continues with ${m.label}`);
}
const modelMeta = v => { const m = findModel(v || S.models?.settingsModel); return m?.catalog || null; };
const price = p => p == null ? '' : '$' + (p < 1 ? String(p) : p % 1 ? p.toFixed(2) : p);
function statusIcon(m) {
  if (m.checking) return spinHtml(' title="Checking access..."');
  if (!m.status) return '';
  return m.status.ok ? `<span class="mstat ok" title="Access checked: works">${GL.check}</span>` : `<span class="mstat bad" title="${esc(m.status.error || 'Not available')}">${GL.cross}</span>`;
}
const fmtWindow = n => n >= 1e6 ? `${+(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M` : `${Math.round(n / 1000)}K`;
function modelRow(m, cur, isDefault) {
  const fav = CFG.favModels.includes(m.id);
  const pr = m.pricing ? `${price(m.pricing.inputTokens)} / ${price(m.pricing.outputTokens)} per M` : '';
  const tip = [m.id, m.blurb, m.cutoff ? 'Knowledge cutoff ' + m.cutoff : '', m.pricing ? `${price(m.pricing.inputTokens)} in / ${price(m.pricing.outputTokens)} out per million tokens` : '', m.aliases.length ? 'Alias ' + m.aliases.join(', ') : ''].filter(Boolean).join('\n');
  const bad = m.status && !m.status.ok;
  return `<div class="mi mrowm ${cur ? 'cur' : ''} ${bad ? 'bad' : ''}" data-model="${esc(m.id)}" title="${esc(tip)}">${icon('check', 'i check')}<span class="mt"><b>${esc(m.label)}${isDefault ? ' <em class="def" title="New chats start on this model">default</em>' : ''}${m.catalog && !m.catalog.description ? ' <em class="al" title="Your account offers this model in the CLI, but the desktop app does not list it">unlisted</em>' : ''}</b><small>${esc([m.contextWindow ? fmtWindow(m.contextWindow) + ' context' + (m.window1m ? `, ${fmtWindow(m.window1m)} available` : '') : m.window1m ? fmtWindow(m.window1m) + ' context' : '', m.maxOutputTokens ? fmtWindow(m.maxOutputTokens) + ' out' : '', pr].filter(Boolean).join(` ${GL.dot} `))}</small></span>${statusIcon(m)}<button class="star ${fav ? 'on' : ''}" data-fav="${esc(m.id)}" title="${fav ? 'Remove from favourites' : 'Add to favourites'}">${fav ? GL.starOn : GL.starOff}</button></div>`;
}
let modelPoll = null;
async function loadModels(opts = {}) {
  const q = opts.recheck ? '?recheck' : opts.probe ? '?probe' : '';
  const pid = provId();
  try { const got = await getJSON(pq('/api/models' + q)); if (provId() !== pid) return; S.models = got; store.set(provCache('modelsCache'), S.models); } catch { return; }
  migrateModelCfg(); syncPills();
  if (menuOpen('modelMenu')) RENDER.modelMenu(true);
  if ($('#advModal').classList.contains('on')) renderAdvanced();
  clearTimeout(modelPoll);
  if (allModels().some(m => m.checking)) modelPoll = setTimeout(() => loadModels(), 2000);
}
// The other providers' models, so the menu lists every model there is: { providerId: { models, at } }.
// Shown from the last copy this window kept, and fetched again when the menu opens.
const otherModelsKey = id => `prompter.modelsCache.${id}`;
function loadOtherModels() {
  S.otherModels = S.otherModels || {};
  for (const p of APP?.providers || []) {
    if (p.id === provId()) continue;
    const o = S.otherModels[p.id] || (S.otherModels[p.id] = { models: store.get(otherModelsKey(p.id), null)?.models || [], at: 0, busy: false });
    if (o.busy || Date.now() - o.at < 5 * 60e3) continue;
    o.busy = true;
    getJSON('/api/models?provider=' + encodeURIComponent(p.id)).then(got => { o.models = got.models || []; store.set(otherModelsKey(p.id), got); }).catch(() => {})
      .finally(() => { o.busy = false; o.at = Date.now(); if (menuOpen('modelMenu')) RENDER.modelMenu(true); });
  }
}
// A model of another provider. A new session simply starts with it. A chat keeps the provider it
// started with (its conversation lives there), so from a chat it is a new session in the same folder.
async function pickOtherModel(pid, id) {
  const p = APP?.providers.find(x => x.id === pid); if (!p) return;
  if (S.current) {
    const label = (S.otherModels?.[pid]?.models || []).find(m => m.id === id)?.label || id;
    const ok = await confirmDialog({ title: `Start a new session with ${label}?`, body: `This chat runs on ${PROV().displayName} and stays there. ${label} is a ${p.displayName} model: it starts a new session in the same folder, without this conversation.`, ok: 'New session' });
    if (!ok) return;
    const cwd = S.cwd && !isScratch(S.cwd) ? S.cwd : null;
    closeMenus(); newSession(cwd);
  }
  pickProvider(pid);
  CFG.model = id; CFG.customModel = ''; CFG.ctx1m = false;
  saveCfg(); syncPills(); updateCache();
  if (menuOpen('modelMenu')) RENDER.modelMenu(true);
}
RENDER.modelMenu = (fromPoll) => {
  const menu = $('#modelMenu');
  if (!fromPoll && !S.models) loadModels();
  if (!fromPoll) loadOtherModels();
  const list = allModels(), cur = CFG.customModel.trim() ? '__custom' : CFG.model;
  const keepScroll = menu.querySelector('.mlist')?.scrollTop;
  const sm = S.models?.settingsModel;
  const pv = PROV(), pcap = pv.capabilities || {}, provs = APP?.providers || [];
  let html = '';
  // Every provider's models are in the one list, under the provider's name: the one in use first.
  const others = provs.filter(p => p.id !== pv.id).map(p => ({ p, models: S.otherModels?.[p.id]?.models || [] }));
  const total = list.length + others.reduce((n, o) => n + o.models.length, 0);
  html += `<div class="mh">Model <span>${total ? `${total} available` : S.models ? 'none listed' : 'loading...'}${provs.length > 1 && S.current ? ` ${GL.dot} this chat runs on ${esc(pv.displayName)}` : ''}</span></div>`;
  if (S.models && !list.length) html += `<div class="mrow note warn">${esc(S.models.error ? `Could not read ${pv.displayName}'s model list: ${S.models.error}.` : `${pv.displayName} lists no models.`)} Check it in Settings ${GL.dot} Providers, or type a model ID below.</div>`;
  if (total > 6) html += `<div class="mrow msearch"><input class="fi" id="modelSearch" placeholder="Search models" value="${esc(menu.dataset.q || '')}" autocomplete="off" spellcheck="false"></div>`;
  html += `<div class="mlist">`;
  const q = (menu.dataset.q || '').trim().toLowerCase();
  const hit = m => !q || `${m.label} ${m.id} ${m.aliases.join(' ')} ${m.blurb || ''}`.toLowerCase().includes(q);
  const favs = list.filter(m => CFG.favModels.includes(m.id) && hit(m));
  // The model in use: the explicit pick, else the default (settings.json, or its fallback).
  const inUse = cur && cur !== '__custom' ? cur : (findModel(effectiveModel().use || sm || S.models?.defaultModel?.resolvedModel)?.id || '');
  const defId = defaultModelId();
  // Sections fold: a click on the heading. Folded state is kept; the in-use model's family and
  // Favourites start open, others folded. Searching opens everything.
  CFG.modelFold = CFG.modelFold || {};
  const inUseFam = findModel(inUse)?.family;
  const isOpen = key => q || (key in CFG.modelFold ? !CFG.modelFold[key] : key === 'fav' || key === inUseFam);
  const sec = (title, arr, key = title.toLowerCase()) => {
    if (!arr.length) return '';
    const open = isOpen(key), curIn = arr.some(m => m.id === inUse);
    return `<button class="msec ${open ? 'open' : ''}" data-fold="${esc(key)}" aria-expanded="${open}">${icon('chev', 'i chev')}<span>${title}</span><small>${arr.length}${!open && curIn ? ` ${GL.dot} in use` : ''}</small></button>` + (open ? arr.map(m => modelRow(m, inUse === m.id, defId === m.id)).join('') : '');
  };
  html += sec('Favourites', favs, 'fav');
  // Then every model by family, newest first (the list comes sorted that way).
  const fams = [];
  for (const m of list) { if (CFG.favModels.includes(m.id) || !hit(m)) continue; const f = m.family || 'other'; let g = fams.find(x => x.f === f); if (!g) fams.push(g = { f, items: [] }); g.items.push(m); }
  // Every provider's heading folds, the chat's own like the others: it starts open, they start folded.
  const ownKey = 'prov:' + pv.id, ownOpen = q || CFG.modelFold[ownKey] !== true, ownCount = fams.reduce((n, g) => n + g.items.length, 0);
  if (provs.length > 1 && ownCount) html += `<button class="msec mprov ${ownOpen ? 'open' : ''}" data-fold="${esc(ownKey)}" aria-expanded="${!!ownOpen}">${icon('chev', 'i chev')}<span>${esc(pv.displayName)}</span><small>${ownCount}${!ownOpen && fams.some(g => g.items.some(m => m.id === inUse)) ? ` ${GL.dot} in use` : ''}</small></button>`;
  else if (provs.length > 1 && !q) html += `<div class="mprov">${esc(pv.displayName)} <small>${S.models ? 'no models listed' : 'loading...'}</small></div>`;
  if (ownOpen || provs.length < 2) for (const g of fams) html += sec(g.f === 'other' ? 'Other' : g.f[0].toUpperCase() + g.f.slice(1), g.items, g.f);
  // The other providers, folded until opened or searched.
  let otherHits = 0;
  for (const o of others) {
    const arr = o.models.filter(hit); otherHits += arr.length;
    if (!arr.length) { if (!q) html += `<div class="mprov">${esc(o.p.displayName)} <small>${S.otherModels?.[o.p.id]?.busy ? 'loading...' : 'no models listed'}</small></div>`; continue; }
    const key = 'prov:' + o.p.id, open = q || CFG.modelFold[key] === false;
    html += `<button class="msec mprov ${open ? 'open' : ''}" data-fold="${esc(key)}" aria-expanded="${!!open}">${icon('chev', 'i chev')}<span>${esc(o.p.displayName)}</span><small>${arr.length}</small></button>`;
    if (open) html += arr.map(m => `<div class="mi mrowm" data-xprov="${esc(o.p.id)}" data-xmodel="${esc(m.id)}" title="${esc(m.id)}">${icon('check', 'i check')}<span class="mt"><b>${esc(m.label)}</b><small>${esc([o.p.displayName, m.contextWindow ? fmtWindow(m.contextWindow) + ' context' : ''].filter(Boolean).join(` ${GL.dot} `))}</small></span></div>`).join('');
  }
  if (q && !favs.length && !fams.length && !otherHits) html += `<div class="mrow note">No model matches "${esc(q)}".</div>`;
  if (CFG.customModel.trim()) html += `<button class="mi mrowm cur" data-model="__custom">${icon('check', 'i check')}<span class="mt"><b>${esc(CFG.customModel)}</b><small>Custom ID</small></span></button>`;
  html += `</div>`;
  // options for the selected model
  const sel = cur === '__custom' ? null : findModel(effectiveModel().use || cur || sm || S.models?.defaultModel?.resolvedModel);
  const cat = sel?.catalog;
  const levels = cat?.supportedEffortLevels || pv.efforts || S.catalog?.efforts || ['low', 'medium', 'high', 'xhigh', 'max'];
  html += `<div class="mopts"><div class="mh">${esc(sel ? sel.label : cur === '__custom' ? CFG.customModel : 'Model')} options${sel && !cat && pcap.modelProbe ? ' <span>not in the CLI\'s menu; options may be ignored</span>' : ''}</div>`;
  if (pcap.effort) html += `<div class="mrow"><div class="lbl"><span>Effort</span></div><div class="seg" data-seg="effort">${[['', 'Auto'], ...levels.map(l => [l, l === 'medium' ? 'Med' : l === 'xhigh' ? 'XHigh' : l[0].toUpperCase() + l.slice(1)])].map(([v, t]) => `<button data-v="${v}" class="${CFG.effort === v ? 'on' : ''}" ${cat && cat.supportsEffort === false ? 'disabled' : ''}>${t}</button>`).join('')}</div></div>`;
  const fastOk = cat ? !!cat.supportsFastMode : !!sel?.pricing?.fast;
  if (fastOk) {
    const fp = sel?.pricing?.fast;
    html += `<div class="mrow"><div class="lbl"><span>Fast mode</span><span>${fp ? `${price(fp.inputTokens)} / ${price(fp.outputTokens)} per M` : ''}${S.catalog?.fastModeDisabledReason ? ` ${GL.dot} may be unavailable` : ''}</span></div><div class="seg" data-seg="fast">${[['', 'Auto'], ['on', 'On'], ['off', 'Off']].map(([v, t]) => `<button data-v="${v}" class="${CFG.fast === v ? 'on' : ''}">${t}</button>`).join('')}</div></div>`;
  }
  if (sel?.window1m) html += `<div class="mrow"><div class="lbl"><span>Context window</span></div><div class="seg" data-seg="ctx1m">${[['', `Standard (${fmtWindow(sel.contextWindow || 200000)})`], ['1', `${fmtWindow(sel.window1m)} tokens`]].map(([v, t]) => `<button data-v="${v}" class="${(CFG.ctx1m ? '1' : '') === v ? 'on' : ''}">${t}</button>`).join('')}</div></div>`;
  if (sel && findModel(sel.id)) {
    const isDef = sel.id === defId;
    html += `<div class="mrow"><div class="lbl"><span>New chats</span><span>${isDef ? `start on ${esc(sel.label)}` : `start on ${esc(prettyModel(defId) || 'the CLI default')}`}</span></div>${isDef ? '' : `<button class="pill" data-mkdef="${esc(sel.id)}">Make default</button>`}</div>`;
  }
  const eff = effectiveModel();
  if (eff.fellBack) html += `<div class="mrow note warn">${esc(prettyModel(eff.pref))} isn't available right now${findModel(eff.pref)?.status?.error ? ` (${esc(findModel(eff.pref).status.error)})` : ''}. Replies use ${esc(prettyModel(eff.use))} instead.</div>`;
  const fb = shownFallback();
  if (fb) html += `<div class="mrow note warn">Safeguards stopped a ${esc(prettyModel(selModel()))} reply. This chat runs on ${esc(exactModel(fb.to))} now.</div>${fallbackPickHtml() ? `<div class="mrow">${fallbackPickHtml()}</div>` : ''}`;
  html += permSectionHtml(sel);
  html += `</div><div class="msep"></div>`;
  html += `<button class="mi" data-adv="1">${icon('sliders')}<span class="mt"><b>Advanced options...</b><small>${esc([CFG.customModel.trim() ? 'model ' + CFG.customModel.trim() : '', advSummary()].filter(Boolean).join(` ${GL.dot} `) || advSections())}</small></span></button>`;
  html += instrSectionHtml(menu);
  if (!S.promptsLoaded) { S.promptsLoaded = true; loadPrompts().then(() => { if (menuOpen('modelMenu')) RENDER.modelMenu(true); }).catch(() => {}); }
  const hadFocus = document.activeElement?.id === 'modelSearch', caret = hadFocus ? document.activeElement.selectionStart : 0;
  menu.innerHTML = html;
  if (hadFocus) { const i = $('#modelSearch'); i.focus(); i.setSelectionRange(caret, caret); }
  if (keepScroll != null && !hadFocus) menu.querySelector('.mlist').scrollTop = keepScroll;
  else menu.querySelector('.mlist .cur')?.scrollIntoView({ block: 'nearest' });
};
$('#modelMenu').addEventListener('click', e => {
  if (e.target.closest('#customModelInput')) return;
  if (instrClick(e)) return;
  const rr = e.target.closest('[data-rmrule]');
  if (rr) { removeFolderRule(+rr.dataset.rmrule); return; }
  const pb = e.target.closest('[data-perm]');
  if (pb) { if (!pb.disabled) setPerm(pb.dataset.perm).then(() => { syncPills(); if (menuOpen('modelMenu')) RENDER.modelMenu(true); }); return; }
  const xm = e.target.closest('[data-xmodel]');
  if (xm) { pickOtherModel(xm.dataset.xprov, xm.dataset.xmodel); return; }
  const fold = e.target.closest('[data-fold]');
  if (fold) { const k = fold.dataset.fold; CFG.modelFold = CFG.modelFold || {}; CFG.modelFold[k] = fold.classList.contains('open'); saveCfg(); RENDER.modelMenu(true); return; }
  const star = e.target.closest('[data-fav]');
  if (star) { const id = star.dataset.fav; CFG.favModels = CFG.favModels.includes(id) ? CFG.favModels.filter(x => x !== id) : [...CFG.favModels, id]; saveCfg(); RENDER.modelMenu(true); return; }
  const mk = e.target.closest('[data-mkdef]');
  if (mk) { CFG.defaultModel = { provider: provId(), model: mk.dataset.mkdef }; saveCfg(); toast(`New chats start on ${prettyModel(mk.dataset.mkdef)}`); RENDER.modelMenu(true); return; }
  const b = e.target.closest('[data-model]');
  if (b) {
    if (b.dataset.model !== '__custom') {
      const sm = S.models?.settingsModel, smId = sm && findModel(sm)?.id;
      CFG.model = smId && b.dataset.model === smId && isUsable(sm) ? '' : b.dataset.model; CFG.customModel = '';
    }
    fitOptsToModel();
    saveCfg(); rememberNewChoices(); syncPills(); updateCache(); RENDER.modelMenu(true); return;
  }
  const sb = e.target.closest('[data-seg] button');
  if (sb && !sb.disabled) { const k = sb.parentElement.dataset.seg; CFG[k] = k === 'ctx1m' ? !!sb.dataset.v : sb.dataset.v; saveCfg(); rememberNewChoices(); syncPills(); updateCache(); RENDER.modelMenu(true); return; }
  if (e.target.closest('[data-adv]')) { closeMenus(); openAdvanced(); return; }
  if (e.target.closest('[data-recheck]')) loadModels({ recheck: true });
});
// The Advanced options, kept per provider (CFG.advBy[provider id]): one provider's flags and
// environment are never sent to another. Before they were kept per provider there was one set,
// made in the one provider that had the window then. It goes to the provider that takes every
// kind of option that set held (agent and output style among them), never to one that would
// refuse them: several providers have a flag list now.
const ADV_DEFAULTS = () => ({ outputStyle: '', agent: '', fallback: [], budget: '', steps: '', fields: '', env: '', flags: {}, flagText: '' });
function ADV() {
  const id = provId();
  if (!APP || !id) return ADV_DEFAULTS();
  if (!CFG.advBy) {
    CFG.advBy = {};
    const owner = APP.providers.find(p => p.capabilities?.advancedFlags && ['agent', 'outputStyle', 'fallbackModel', 'maxBudgetUsd', 'extraFlags', 'env'].every(o => (p.runOptions || []).includes(o)));
    if (owner) CFG.advBy[owner.id] = { ...ADV_DEFAULTS(), ...Object.fromEntries(Object.keys(ADV_DEFAULTS()).filter(k => CFG[k] != null).map(k => [k, CFG[k]])) };
  }
  const a = CFG.advBy[id] || (CFG.advBy[id] = ADV_DEFAULTS());
  for (const [k, v] of Object.entries(ADV_DEFAULTS())) if (a[k] == null || typeof a[k] !== typeof v) a[k] = v;
  return a;
}
// Whether the provider's turns take one of the Advanced options (its runOptions).
const advOpt = k => (PROV().runOptions || []).includes(k);
// Extra flags as typed, one per line ("--flag value"), for a CLI whose flags are not listed.
function flagLines(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const m = /^(--?[A-Za-z][A-Za-z0-9-]*)(?:(?:=|\s+)([\s\S]*))?$/.exec(raw.trim());
    if (m) out.push({ flag: m[1], value: (m[2] || '').trim() });
  }
  return out;
}
function advSummary() {
  const p = [];
  if (!PROV().flagList) { const n = advOpt('extraFlags') ? flagLines(ADV().flagText).length : 0; if (n) p.push(n + ' flag' + (n > 1 ? 's' : '')); }
  if (ADV().fallback.length) p.push(`${ADV().fallback.length} fallback`);
  if (ADV().agent) p.push('agent ' + ADV().agent.split(':').pop());
  if (ADV().outputStyle) p.push(ADV().outputStyle + ' style');
  if (ADV().budget) p.push('$' + ADV().budget + ' cap');
  if (advOpt('maxSteps') && ADV().steps) p.push(ADV().steps + ' steps');
  if (advOpt('requestFields') && ADV().fields.trim()) p.push('request fields');
  const n = PROV().flagList ? Object.values(ADV().flags).filter(f => f.on).length : 0; if (n) p.push(n + ' flag' + (n > 1 ? 's' : ''));
  if (ADV().env.trim()) p.push('env');
  return p.join(` ${GL.dot} `);
}
function syncPills() {
  const eff = effectiveModel(), fb = shownFallback();
  syncInstr();
  const pv = PROV(), pcap = pv.capabilities || {};
  const parts = [...(APP && APP.providers.length > 1 && pv.id !== APP.defaultProvider ? [pv.assistantName] : []), (fb ? exactModel(fb.to) : prettyModel(selModel())) + (CFG.fast === 'on' ? ' fast' : ''), ...(pcap.effort ? [CFG.effort || 'auto'] : []), ...(instrOptions().length && instrShown() ? [S.instrName] : []), permLabel()];
  const adv = advSummary();
  $('#modelLabel').innerHTML = esc(parts.join(' - ')) + (adv ? ` <small>+${adv.split(` ${GL.dot} `).length}</small>` : '');
  const instrChanged = !!S.current && curInstr() !== '__recorded';
  $('#modelBtn').title = (fb ? `Safeguards stopped a ${prettyModel(selModel())} reply; this chat runs on ${exactModel(fb.to)} now. ` : '') + (eff.fellBack ? `${prettyModel(eff.pref)} isn't available; using ${prettyModel(eff.use)}. ` : '') + `Model, effort and instructions${instrChanged ? ' (instructions changed for this session: used from the next reply)' : ''}` + (adv ? '. Advanced: ' + adv : '');
  $('#modelBtn').classList.toggle('warn', eff.fellBack || instrChanged || !!fb);
  $('#permLabel').textContent = permLabel();
  $('#modelBtn').classList.toggle('danger', (curPerm() || S.catalog?.permissionMode) === 'bypassPermissions');
  syncInstr(); syncFolder(); validateSend();
}

// ---------- settings sent with each turn / terminal ----------
function settingsBody() {
  const b = {};
  const pv = PROV(), pcap = pv.capabilities || {};
  if (!S.current) b.provider = pv.id; // a session keeps the provider it started with
  const m = selModel(); if (m) b.model = m;
  if (curPerm()) b.permissionMode = curPerm();
  if (CFG.effort && pcap.effort) b.effort = CFG.effort;
  const insOk = pcap.instructions || pcap.customInstructions || pcap.instructionSets;
  if (insOk) { const ins = instrBody(); if (ins) b.instructions = ins; }
  if (insOk && CFG.append.trim() && (!S.current || curInstr() !== '__recorded')) b.appendSystemPrompt = CFG.append.trim();
  if (CFG.fast && pcap.fastMode) b.fast = CFG.fast === 'on';
  // Prompter's own choices (Settings): sent to every provider, each applies the ones it can.
  b.thinkingSummaries = CFG.thinkingSummaries !== false;
  b.subagentText = CFG.subagentText !== false;
  b.promptSuggestions = CFG.promptSuggestions !== false;
  // Advanced options: the ones this provider's turns take (its runOptions).
  const adv = ADV();
  if (advOpt('outputStyle') && adv.outputStyle) b.outputStyle = adv.outputStyle;
  if (advOpt('agent') && adv.agent) b.agent = adv.agent;
  if (advOpt('fallbackModel') && adv.fallback.length) b.fallbackModel = adv.fallback.join(',');
  if (advOpt('maxBudgetUsd') && adv.budget) b.maxBudgetUsd = Number(adv.budget);
  if (advOpt('maxSteps') && adv.steps) b.maxSteps = Number(adv.steps);
  if (advOpt('requestFields') && adv.fields.trim()) b.requestFields = adv.fields.trim(); // JSON as typed: the provider checks it
  if (advOpt('env')) {
    const env = {};
    for (const line of adv.env.split('\n')) { const i = line.indexOf('='); if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1); }
    if (Object.keys(env).length) b.env = env;
  }
  if (advOpt('extraFlags')) {
    // A CLI whose flags are listed gets a control per flag; another takes them as typed.
    const flags = pv.flagList ? Object.entries(adv.flags).filter(([, f]) => f.on).map(([flag, f]) => ({ flag, value: f.value || '' })) : flagLines(adv.flagText);
    if (flags.length) b.extraFlags = flags;
  }
  return b;
}

// ---------- advanced options modal ----------
// Every provider gets the window: a model ID of the user's own, and the command a reply runs
// (as the provider builds it). The other sections are the options its turns take (runOptions):
// environment variables, extra CLI flags, fallback models, an agent, an output style, a spend cap.
// A CLI whose flags are listed (flagList: GET /api/flags) gets a control per flag, presented as
// the provider says (each flag's `ui`: section, control, label); another takes flags as typed.
const SECTIONS = [['tools', 'Tools'], ['dirs', 'Folders & plugins'], ['config', 'Configuration & MCP'], ['context', 'Context'], ['output', 'Output'], ['behavior', 'Behaviour switches'], ['debug', 'Debugging'], ['other', 'Other flags']];
const flagUi = flag => (S.flags || []).find(f => f.flag === flag)?.ui || {};
function knownTools() {
  const set = new Set();
  for (const f of S.flags || []) for (const t of f.ui?.toolNames || []) set.add(t);
  for (const p of S.prompts || []) for (const t of p.tools || []) set.add(t);
  return [...set].sort((a, b) => (a.startsWith('mcp__') - b.startsWith('mcp__')) || a.localeCompare(b));
}
// What the window can hold for this provider, for the button's summary line.
function advSections() {
  const p = PROV(), out = [];
  if (advOpt('fallbackModel')) out.push('Fallbacks');
  if (advOpt('agent')) out.push('agent');
  if (advOpt('extraFlags')) out.push('flags');
  if (advOpt('env')) out.push('env');
  out.push('model ID');
  if (p.cliName) out.push('command');
  return out.join(', ').replace(/^./, c => c.toUpperCase());
}
// "Next reply runs": the provider builds the command from the same options a reply is sent with
// (POST /api/preview), so it is exact for every provider. Asked again shortly after a change.
let previewTimer = null;
function previewText() {
  const pv = S.preview;
  if (!PROV().cliName) return '';
  if (!pv) return 'Loading...';
  if (pv.error) return pv.error;
  if (!pv.args) return '';
  return [...(pv.env || []).map(k => `${k}=...`), pv.cli, ...pv.args].join(' ').replace(/<\d+ chars>/g, '...');
}
function loadPreview(now) {
  clearTimeout(previewTimer);
  if (!PROV().cliName) return;
  previewTimer = setTimeout(async () => {
    const id = provId();
    let r; try { r = await postJSON('/api/preview', { ...settingsBody(), ...(S.current ? { sessionId: S.current } : {}), cwd: S.current ? S.cwd : CFG.newCwd }); } catch (e) { r = { error: e.message }; }
    if (provId() !== id) return;
    S.preview = r;
    const el = $('#cmdPrev'); if (el) { el.textContent = previewText(); el.classList.toggle('warn', !!r.error); }
  }, now ? 0 : 400);
}
function openAdvanced() {
  $('#advModal').classList.add('on');
  renderAdvanced();
  loadPreview(true);
  if (!S.flags && PROV().flagList) { const id = provId(); getJSON(pq('/api/flags')).then(f => { if (provId() !== id) return; S.flags = f; renderAdvanced(); }).catch(() => {}); }
  loadPrompts().then(renderAdvanced);
  if (!S.models) loadModels();
}
const flagVal = f => ADV().flags[f]?.value || '';
const flagOn = f => !!ADV().flags[f]?.on;
function setFlag(f, on, value) {
  const cur = ADV().flags[f] || {};
  ADV().flags[f] = { on: on ?? cur.on, value: value ?? cur.value ?? '' };
  if (!ADV().flags[f].on && !ADV().flags[f].value) delete ADV().flags[f];
  saveCfg(); syncPills(); loadPreview();
}
function flagWidget(f) {
  const ui = f.ui || {}, on = flagOn(f.flag), v = flagVal(f.flag);
  const label = ui.label || f.flag;
  const head = `<label class="fhead"><input type="checkbox" data-flag="${esc(f.flag)}" ${on ? 'checked' : ''}><span><b>${esc(label)}</b> <code>${esc(f.flag)}</code></span></label><div class="fd">${esc(ui.hint || f.description)}</div>`;
  let body = '';
  if (on) {
    const type = ui.type || (f.takesValue === 'none' ? 'bool' : f.variadic ? 'list' : 'text');
    if (type === 'tools' || type === 'list') {
      const items = v.split('\n').map(x => x.trim()).filter(Boolean);
      body += `<div class="tagbox" data-tags="${esc(f.flag)}">${items.map((t, i) => `<span class="tag2">${esc(t)}<button data-untag="${i}" title="Remove">${GL.times}</button></span>`).join('')}<input class="taginput" data-tagin="${esc(f.flag)}" placeholder="${esc(ui.ph || (type === 'tools' ? 'Tool or rule, Enter to add' : 'Add, then Enter'))}" ${type === 'tools' ? 'list="toolNames"' : ''}></div>`;
      if (type === 'tools') body += `<div class="chips small">${knownTools().filter(t => !items.includes(t) && !t.startsWith('mcp__')).slice(0, 24).map(t => `<button class="ck" data-addtag="${esc(f.flag)}" data-val="${esc(t)}">+ ${esc(t)}</button>`).join('')}</div>`;
    } else if (type === 'multi') {
      const sel = v.split(',').filter(Boolean);
      body += `<div class="chips">${ui.options.map(o => `<label class="ck ${sel.includes(o) ? 'on' : ''}"><input type="checkbox" data-multi="${esc(f.flag)}" data-val="${o}" ${sel.includes(o) ? 'checked' : ''}>${o}</label>`).join('')}</div>`;
    } else if (type === 'json') body += `<textarea class="fi mono" rows="4" data-fv="${esc(f.flag)}" placeholder="{ ... }">${esc(v)}</textarea>`;
    else if (type === 'text') body += `<input class="fi mono" data-fv="${esc(f.flag)}" placeholder="${esc(ui.ph || (f.takesValue === 'optional' ? 'optional value' : 'value'))}" value="${esc(v)}">`;
  }
  return `<div class="flag ${on ? 'on' : ''}" data-search="${esc((label + ' ' + f.flag + ' ' + f.description).toLowerCase())}">${head}${body}</div>`;
}
function renderAdvanced() {
  const body = $('#advBody'), cat = S.catalog, scroll = body.scrollTop, filt = ($('#flagFilter')?.value || '').toLowerCase();
  const focusId = document.activeElement?.dataset?.tagin;
  const models = allModels();
  const pv = PROV(), adv = ADV(), listed = !!pv.flagList && advOpt('extraFlags');
  let html = `<input class="fi" id="flagFilter" placeholder="Search options" value="${esc(filt)}" style="margin-top:12px">`;
  if (advOpt('fallbackModel')) {
    // fallback models: draggable order
    html += `<section data-search="fallback models"><h4>Fallback models <span>drag to reorder; tried top to bottom when the main model is busy</span></h4><div class="dlist" id="fbList">`;
    html += adv.fallback.length ? adv.fallback.map((v, i) => `<div class="ditem" draggable="true" data-fbi="${i}"><span class="grip">${GL.vdots}${GL.vdots}</span><span class="dn">${i + 1}</span><b>${esc(prettyModel(v))}</b><code>${esc(v)}</code><span class="sp"></span><button class="iconbtn" data-fbdel="${i}" title="Remove">${GL.cross}</button></div>`).join('') : '<div class="note" style="padding:8px">None yet. Add models below.</div>';
    html += `</div><div class="chips small" style="margin-top:8px">${models.filter(m => !adv.fallback.includes(m.id)).map(m => `<button class="ck ${m.status && !m.status.ok ? 'dim' : ''}" data-fbadd="${esc(m.id)}">+ ${esc(m.label)}</button>`).join('')}</div></section>`;
  }
  const agentBox = advOpt('agent') ? `<div><h4>Agent</h4><select class="fi" id="aAgent"><option value="">None (main agent)</option>${(cat?.agents || []).map(a => `<option value="${esc(a.name)}" ${adv.agent === a.name ? 'selected' : ''}>${esc(a.name)}${a.model ? ` ${GL.dot} ` + esc(a.model) : ''}</option>`).join('')}</select></div>` : '';
  const styleBox = advOpt('outputStyle') ? `<div><h4>Output style</h4><select class="fi" id="aStyle"><option value="">Settings${cat?.outputStyle ? ` (${esc(cat.outputStyle)})` : ''}</option>${(cat?.outputStyles || []).map(s => `<option ${adv.outputStyle === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>` : '';
  if (agentBox || styleBox) html += `<section class="${agentBox && styleBox ? 'two' : ''}" data-search="agent output style">${agentBox}${styleBox}</section>`;
  const budgetBox = advOpt('maxBudgetUsd') ? `<div><h4>Spend cap per reply <span>USD</span></h4><input class="fi" id="aBudget" type="number" min="0" step="0.5" placeholder="No cap" value="${esc(adv.budget)}"></div>` : '';
  const exampleId = models[0]?.id || '';
  if (advOpt('maxSteps')) html += `<section data-search="max steps limit"><h4>Max steps per reply <span>model calls; empty for the default</span></h4><input class="fi" id="aSteps" type="number" min="1" step="1" placeholder="Default" value="${esc(adv.steps)}"></section>`;
  if (advOpt('requestFields')) html += `<section data-search="extra request fields json temperature"><h4>Extra request fields <span>JSON, added to every request</span></h4><textarea class="fi mono" id="aFields" rows="3" placeholder='{"temperature": 0.2}' spellcheck="false">${esc(adv.fields)}</textarea></section>`;
  html += `<section class="${budgetBox ? 'two' : ''}" data-search="spend cap budget custom model id">${budgetBox}<div><h4>Custom model ID <span>overrides the picker</span></h4><input class="fi mono" id="aCustom" placeholder="${esc(exampleId ? 'e.g. ' + exampleId : 'exact model ID')}" value="${esc(CFG.customModel)}" list="modelIds" autocomplete="off" spellcheck="false"></div></section>`;
  if (advOpt('env')) html += `<section data-search="environment variables env"><h4>Environment variables <span>KEY=value per line, for ${esc(pv.cliName || pv.displayName)}</span></h4><textarea class="fi mono" id="aEnv" rows="3" placeholder="NAME=value" spellcheck="false">${esc(adv.env)}</textarea></section>`;
  if (advOpt('extraFlags') && !listed) html += `<section data-search="extra cli flags"><h4>Extra CLI flags <span>one per line, as ${esc(pv.cliName || 'the CLI')} takes them</span></h4><textarea class="fi mono" id="aFlagText" rows="3" placeholder="--flag value" spellcheck="false">${esc(adv.flagText)}</textarea></section>`;
  const flags = listed ? (S.flags || []).filter(f => !f.managed) : [];
  if (listed && !S.flags) html += `<section><div class="note">Loading CLI flags...</div></section>`;
  for (const [sec, title] of SECTIONS) {
    const inSec = flags.filter(f => (f.ui?.sec || (f.takesValue === 'none' ? 'behavior' : 'other')) === sec);
    if (!inSec.length) continue;
    html += `<section><h4>${title}</h4><div class="flaglist">${inSec.map(flagWidget).join('')}</div></section>`;
  }
  if (pv.cliName) html += `<section data-search="command preview"><h4>Next reply runs</h4><pre class="cmdprev${S.preview?.error ? ' warn' : ''}" id="cmdPrev">${esc(previewText())}</pre>${S.lastArgs ? `<h4 style="margin-top:10px">Last reply ran</h4><pre class="cmdprev">${esc([pv.cliName, ...S.lastArgs].join(' '))}</pre>` : ''}</section>`;
  html += `<datalist id="toolNames">${knownTools().map(t => `<option value="${esc(t)}">`).join('')}</datalist><datalist id="modelIds">${models.map(m => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('')}</datalist>`;
  body.innerHTML = html; body.scrollTop = scroll;
  applyAdvFilter();
  if (focusId) body.querySelector(`[data-tagin="${CSS.escape(focusId)}"]`)?.focus();
}
function applyAdvFilter() {
  const v = ($('#flagFilter')?.value || '').toLowerCase();
  $$('#advBody .flag').forEach(el => { el.style.display = !v || el.dataset.search.includes(v) ? '' : 'none'; });
  $$('#advBody section').forEach(sec => {
    const flagsIn = sec.querySelectorAll('.flag');
    if (flagsIn.length) sec.style.display = [...flagsIn].some(f => f.style.display !== 'none') ? '' : 'none';
    else if (sec.dataset.search) sec.style.display = !v || sec.dataset.search.includes(v) ? '' : 'none';
  });
}
function addTag(flag, val) {
  val = String(val || '').trim(); if (!val) return;
  const items = flagVal(flag).split('\n').map(x => x.trim()).filter(Boolean);
  if (!items.includes(val)) items.push(val);
  setFlag(flag, true, items.join('\n')); renderAdvanced();
}
$('#advBody').addEventListener('click', e => {
  const t = e.target;
  if (t.closest('[data-fbadd]')) { ADV().fallback.push(t.closest('[data-fbadd]').dataset.fbadd); saveCfg(); syncPills(); renderAdvanced(); return; }
  if (t.closest('[data-fbdel]')) { ADV().fallback.splice(+t.closest('[data-fbdel]').dataset.fbdel, 1); saveCfg(); syncPills(); renderAdvanced(); return; }
  const add = t.closest('[data-addtag]'); if (add) { addTag(add.dataset.addtag, add.dataset.val); return; }
  const un = t.closest('[data-untag]');
  if (un) { const flag = un.closest('[data-tags]').dataset.tags, items = flagVal(flag).split('\n').map(x => x.trim()).filter(Boolean); items.splice(+un.dataset.untag, 1); setFlag(flag, true, items.join('\n')); renderAdvanced(); }
});
$('#advBody').addEventListener('keydown', e => {
  const t = e.target;
  if (t.dataset.tagin && (e.key === 'Enter' || e.key === ',') && t.value.trim()) { e.preventDefault(); addTag(t.dataset.tagin, t.value); }
});
$('#advBody').addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'aAgent') ADV().agent = t.value;
  else if (t.id === 'aStyle') ADV().outputStyle = t.value;
  else if (t.dataset.flag) { setFlag(t.dataset.flag, t.checked); renderAdvanced(); return; }
  else if (t.dataset.multi) { const f = t.dataset.multi, sel = new Set(flagVal(f).split(',').filter(Boolean)); t.checked ? sel.add(t.dataset.val) : sel.delete(t.dataset.val); setFlag(f, true, (flagUi(f).options || [...sel]).filter(x => sel.has(x)).join(',')); renderAdvanced(); return; }
  else if (t.dataset.tagin) { if (t.value.trim()) addTag(t.dataset.tagin, t.value); return; }
  else return;
  saveCfg(); syncPills(); loadPreview();
});
$('#advBody').addEventListener('input', e => {
  const t = e.target, map = { aBudget: 'budget', aSteps: 'steps', aFields: 'fields', aEnv: 'env', aFlagText: 'flagText' };
  if (t.id === 'flagFilter') { applyAdvFilter(); return; }
  if (t.id === 'aCustom') CFG.customModel = t.value;
  else if (map[t.id]) ADV()[map[t.id]] = t.value;
  else if (t.dataset.fv) setFlag(t.dataset.fv, true, t.value);
  else return;
  saveCfg(); syncPills(); loadPreview();
});
// drag to reorder fallback models
let dragFrom = null;
$('#advBody').addEventListener('dragstart', e => { const it = e.target.closest('[data-fbi]'); if (!it) return; dragFrom = +it.dataset.fbi; e.dataTransfer.effectAllowed = 'move'; it.classList.add('dragging'); });
$('#advBody').addEventListener('dragover', e => { const it = e.target.closest('[data-fbi]'); if (!it || dragFrom == null) return; e.preventDefault(); $$('#fbList .ditem').forEach(x => x.classList.toggle('over', x === it)); });
$('#advBody').addEventListener('drop', e => {
  const it = e.target.closest('[data-fbi]'); if (!it || dragFrom == null) return;
  e.preventDefault();
  const to = +it.dataset.fbi, [v] = ADV().fallback.splice(dragFrom, 1);
  ADV().fallback.splice(to, 0, v); dragFrom = null; saveCfg(); renderAdvanced();
});
$('#advBody').addEventListener('dragend', () => { dragFrom = null; $$('#fbList .ditem').forEach(x => x.classList.remove('over', 'dragging')); });
$('#advReset').onclick = () => { CFG.customModel = ''; Object.assign(ADV(), ADV_DEFAULTS()); saveCfg(); syncPills(); renderAdvanced(); };
$$('.modal').forEach(m => m.addEventListener('click', e => { if (e.target === m || e.target.closest('[data-close]')) m.classList.remove('on'); }));

// ---------- settings: providers, then Prompter's own ----------
async function openSettings(openProvider) {
  if (SPLIT) return parent.openSettings(openProvider);
  $('#setModal').classList.add('on');
  $('#setBody').innerHTML = '<div class="note" style="padding-top:12px">Loading...</div>';
  try { S.prefs = await getJSON('/api/prefs'); } catch {}
  await ProvidersUI.load();
  if (typeof openProvider === 'string') { ProvidersUI.open(openProvider); if (hasSettingsFile(openProvider)) loadProvSettings(openProvider).then(() => { if ($('#provSection')) renderSettings(); }); }
  renderSettings();
}
// A provider's own settings file (capability settingsFile), shown inside its card in Settings >
// Providers: the file as text, and controls for the keys the provider names (settingsEditor.fields).
// Loaded per provider, whichever provider the message bar is on: S.provSet[id] = { settings, models, catalog }.
const hasSettingsFile = id => !!APP?.providers.find(p => p.id === id)?.capabilities?.settingsFile;
async function loadProvSettings(id, force) {
  S.provSet = S.provSet || {};
  if (S.provSet[id] && !force) return S.provSet[id];
  const get = p => getJSON(p + '?provider=' + encodeURIComponent(id)).catch(() => null);
  const [settings, models, catalog] = await Promise.all([get('/api/settings'), get('/api/models'), get('/api/catalog')]);
  S.provSet[id] = { settings: settings || S.provSet[id]?.settings || null, models, catalog };
  return S.provSet[id];
}
// The choices of one settings field. kind: 'model' (the provider's models, their 1M variants and
// the aliases it names), 'permissionMode' (its modes), 'outputStyle' (its catalog's), 'boolean', 'options'.
function settingChoices(p, f, c, cur) {
  const list = c.models?.models || [], def = c.models?.defaultModel, cat = c.catalog || {};
  let opts;
  if (f.kind === 'model') {
    opts = [['', `CLI default${def ? ` (${(def.description || '').split(` ${GL.dot} `)[0] || def.displayName})` : ''}`]];
    for (const m of list) { opts.push([m.id, `${m.label} ${GL.dot} ${m.id}`]); if (m.has1m) opts.push([m.id + '[1m]', `${m.label} 1M ${GL.dot} ${m.id}[1m]`]); }
    for (const a of f.aliases || []) opts.push([a, `${a} (always latest)`]);
  } else if (f.kind === 'permissionMode') opts = [['', 'Not set'], ...(p.permissionModes || []).filter(m => m.id && m.id !== 'default').map(m => [m.id, m.label])];
  else if (f.kind === 'outputStyle') opts = [['', 'default'], ...(cat.outputStyles || []).filter(x => x !== 'default').map(x => [x, x])];
  else if (f.kind === 'boolean') opts = [['', 'Not set'], ['true', 'On'], ['false', 'Off']];
  else opts = [['', 'Not set'], ...(f.options || []).map(x => [x, x])];
  if (cur && !opts.some(o => o[0] === cur)) opts.push([cur, cur]);
  return opts;
}
function provSettingsHtml(p) {
  const c = S.provSet?.[p.id], st = c?.settings, ed = p.settingsEditor || {};
  if (!st) return `<div class="note">${c ? 'The settings file could not be read.' : `Loading ${esc(p.displayName)} settings...`}</div>`;
  const j = st.json || {}, file = ed.fileName || base(st.path);
  const at = (o, key) => key.split('.').reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), o);
  const row = f => { const cur = at(j, f.key), val = cur == null ? '' : String(cur); return `<label>${esc(f.label)}</label><select class="fi" data-set="${esc(f.key)}" data-setkind="${esc(f.kind || '')}">${settingChoices(p, f, c, val).map(([v, t]) => `<option value="${esc(v)}" ${val === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`; };
  // Plan usage: the open chat's provider has the live figures; another one's are the last known.
  const u = (S.usage || []).find(x => x.id === p.id);
  const { plan, ws, at: seen } = p.id === provId() ? usageWindows() : { plan: null, ws: (u?.limits || []).filter(w => w.percent != null), at: u?.at };
  const usage = ws.length ? `<div class="psub">Plan usage <span>${seen ? 'updated ' + ago(seen) + (ago(seen) === 'now' ? '' : ' ago') : ''}</span></div><div class="pusage">${ws.map(w => limitRow(w, plan && w.usdPerPercent ? `${GL.approx}${money(w.usdPerPercent)} per 1%` : '')).join('')}</div>` : '';
  const fields = (ed.fields || []).length ? `<div class="psub">Defaults <span>${esc(tilde(st.path))}</span></div><div class="sgrid">${ed.fields.map(row).join('')}</div>` : '';
  const model = at(j, (ed.fields || []).find(f => f.kind === 'model')?.key || 'model');
  return `${usage}${fields}
      ${model && c.models?.settingsModelOffered === false ? `<div class="note warn" style="margin-top:8px"><code>${esc(model)}</code> isn't available on your account. Pick another model.</div>` : ''}
    <div class="psub">${esc(file)} <span>${esc(ed.backupNote || tilde(st.path))}</span></div><textarea class="fi mono" id="setText" data-ctx-field="settingsText" rows="14" spellcheck="false">${esc(st.text)}</textarea>
      <div style="display:flex;gap:8px;margin-top:8px;align-items:center"><span class="note" id="setMsg"></span><span class="sp"></span><button class="linkbtn" id="setRevert">Revert</button><button class="pill" id="setSave">Save file</button></div>`;
}
// A provider was turned on or off, or its settings changed (providers.js): the providers that are
// on, the default and their models may all differ now.
window.providersChanged = async (id, o = {}) => {
  const was = provId(); // before the default changes under it
  try { APP = await getJSON('/api/app'); } catch {}
  // "Use for new sessions": the new-session screen follows the default again.
  if (o.newDefault) { CFG.provOpts = CFG.provOpts || {}; if (!S.current) CFG.provOpts[was] = Object.fromEntries(OPT_KEYS.map(k => [k, CFG[k]])); CFG.provider = ''; if (CFG.runOpts?.__new) CFG.runOpts.__new.provider = ''; saveCfg(); }
  for (const k of Object.keys(CFG.provOpts || {})) if (!APP.providers.some(p => p.id === k)) delete CFG.provOpts[k];
  if (!syncProvider()) { applyProvider(); loadModels(); loadCatalog(); loadAuth(); }
  loadSessions(); syncPills(); renderSetup(); loadUsage(true);
};
// Settings > Prompter: the checks on commits agents make (src/server/commitGuard).
const CG_DEFAULTS = { level: 'credits', scope: 'agents', push: true, identity: true, copyright: true, tickets: false, skipCi: false, extra: '' };
function commitGuardRow() {
  const g = { ...CG_DEFAULTS, ...(S.prefs?.commitGuard || {}) }, off = g.level === 'off';
  const chk = (id, key, text) => `<label style="display:flex;gap:8px;align-items:center;color:var(--text)"><input type="checkbox" id="${id}" data-cg="${key}" ${g[key] ? 'checked' : ''} ${off ? 'disabled' : ''} style="accent-color:var(--accent)"><span>${text}</span></label>`;
  return `<div class="sgrid" style="margin-bottom:10px"><label style="align-self:start;padding-top:7px">Commit checks</label><div style="display:flex;flex-direction:column;gap:7px">
      <select class="fi" id="cgLevel" data-cg="level" style="max-width:340px">${[['off', 'Off'], ['credits', 'Block AI credit lines'], ['messages', 'Also AI typography in messages'], ['strict', 'Also in the code being committed']].map(([v, t]) => `<option value="${v}" ${g.level === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <select class="fi" id="cgScope" data-cg="scope" style="max-width:340px" ${off ? 'disabled' : ''}><option value="agents" ${g.scope === 'agents' ? 'selected' : ''}>For agents' commits</option><option value="all" ${g.scope === 'all' ? 'selected' : ''}>Also the Git view and terminal tabs</option></select>
      ${chk('cgPush', 'push', 'Check unpushed commits again on push')}${chk('cgIdentity', 'identity', 'Block an AI or bot as commit author')}${chk('cgCopyright', 'copyright', 'Allow the copyright sign')}${chk('cgTickets', 'tickets', 'Block ticket and pull request numbers in messages')}${chk('cgSkipCi', 'skipCi', 'Block [skip ci] in messages')}
      <textarea class="fi mono" id="cgExtra" data-cg="extra" rows="2" spellcheck="false" placeholder="Your own rules, one per line: name|pattern" ${off ? 'disabled' : ''}>${esc(g.extra)}</textarea>
      <span class="note">A repository's own hooks still run.</span></div></div>`;
}
// A short note under a Prompter-wide setting that not every provider can apply: which of the
// providers that are on it covers, from their capabilities. Empty when all of them do.
function provNote(test) {
  const all = APP?.providers || [], yes = all.filter(test);
  if (yes.length === all.length) return '';
  return `<br><span class="note">${yes.length ? 'For ' + esc(yes.map(p => p.displayName).join(', ')) + '.' : 'None of your providers has this.'}</span>`;
}
const capNote = cap => provNote(p => !!p.capabilities?.[cap]);
function renderSettings() {
  $('#setBody').innerHTML = `
    ${ProvidersUI.html()}
    ${window.OnDeviceUI ? OnDeviceUI.html() : ''}
    <section><h4>Dictation</h4><div class="acctrow"><span class="note" id="dictationModel"></span><span class="sp"></span><button class="pill" id="dictationSettings">Choose model</button></div></section>
    <section><h4>Prompter</h4>
      <div class="sgrid" style="margin-bottom:10px"><label>Theme</label>${themePicker()}
        <label>Mode</label><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><div class="seg" id="modeSeg" style="width:240px">${[['system', 'System'], ['dark', 'Dark'], ['light', 'Light']].map(([v, t]) => `<button data-modepick="${v}">${t}</button>`).join('')}</div><span class="note" id="modeNote"></span></div>
        <label>Cache warning shows</label><div><select class="fi" id="cacheWarn" style="max-width:340px">${[['both', '% of plan ($)'], ['pct', '% of plan'], ['usd', '$ only'], ['off', 'Off']].map(([v, t]) => `<option value="${v}" ${warnMode() === v ? 'selected' : ''}>${t}</option>`).join('')}</select><br><span class="note">For chats with a known cache lifetime.</span></div>
        <label>Compact before expiry</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="autoCompact" ${S.prefs?.autoCompact !== false ? 'checked' : ''} style="margin-top:3px"><span>Compact idle chats just before their cache expires, so resuming costs less<br><span class="note">Chats with 40k+ tokens and a known cache lifetime.</span></span></label>
        <label>Compact at</label><div style="display:flex;gap:8px;align-items:center"><input class="fi" id="compactAt" type="number" min="0" step="50000" style="width:130px" placeholder="Model's limit" value="${S.prefs?.compactAtTokens > 0 ? esc(S.prefs.compactAtTokens) : ''}"><span class="note">tokens (empty = the model's limit)</span></div>
        <label>Warn when a chat is over</label><div style="display:flex;gap:8px;align-items:center"><input class="fi" id="ctxWarn" type="number" min="0" step="50000" style="width:130px" value="${esc(ctxWarnAt())}"><span class="note">tokens (0 = never)</span></div>
        <label>Plan usage</label><select class="fi" id="showLimits" style="max-width:340px" title="The usage bars at the bottom of the sidebar"><option value="on" ${CFG.showLimits !== false ? 'selected' : ''}>Show in the sidebar</option><option value="off" ${CFG.showLimits === false ? 'selected' : ''}>Hidden</option></select>
        <label>Conversation cost shows</label><select class="fi" id="costShow" style="max-width:340px">${[['both', '% of plan limit ($)'], ['pct', '% only'], ['usd', '$ only'], ['off', 'Hidden']].map(([v, t]) => `<option value="${v}" ${costMode() === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <label>Thought process</label><select class="fi" id="thinkingOpen" style="max-width:340px"><option value="open" ${CFG.thinkingOpen !== false ? 'selected' : ''}>Expanded by default</option><option value="closed" ${CFG.thinkingOpen === false ? 'selected' : ''}>Collapsed by default</option></select>
        <label>Thinking text</label><div><select class="fi" id="thinkingSummaries" style="max-width:340px"><option value="on" ${CFG.thinkingSummaries !== false ? 'selected' : ''}>Show</option><option value="off" ${CFG.thinkingSummaries === false ? 'selected' : ''}>Hide</option></select>${capNote('thinkingSummaries')}</div>
        <label>Subagents</label><div><select class="fi" id="subagentText" style="max-width:340px"><option value="on" ${CFG.subagentText !== false ? 'selected' : ''}>Show their work</option><option value="off" ${CFG.subagentText === false ? 'selected' : ''}>Result only</option></select>${capNote('subagentText')}</div>
        <label>Suggested reply</label><div><select class="fi" id="promptSuggestions" style="max-width:340px" title="Guesses your next message after a reply. Tab to use it."><option value="on" ${CFG.promptSuggestions !== false ? 'selected' : ''}>On (Tab to use)</option><option value="off" ${CFG.promptSuggestions === false ? 'selected' : ''}>Off</option></select>${capNote('promptSuggestions')}</div>
        <label>Ask before sending when over</label><div style="display:flex;gap:8px;align-items:center"><input class="fi" id="confirmTokens" type="number" min="0" step="10000" style="width:130px" value="${esc(confirmThreshold())}"><span class="note">uncached tokens (0 = never)</span></div></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Terminal folder trust</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="autoTrust" ${S.prefs?.autoTrust !== false ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Trust folders opened from Prompter${capNote('folderTrust')}</span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Repositories</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="syncUpstream" ${S.prefs?.syncUpstream !== false ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Sync with upstream before each message<br><span class="note">The chat folder's repositories, and those inside it, are fast-forwarded (or merged when that is clean). Nothing is forced: what cannot be updated is told to the agent.</span></span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Session names</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="autoTitle" ${S.prefs?.autoTitle !== false ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Let the model name new chats<br><span class="note">One small extra request per chat.</span>${provNote(p => !!p.autoTitle)}</span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Built-in tools</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="mcpServer" ${S.prefs?.mcpServer !== false ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Give chats Prompter's tools: browser, terminal, notifications</span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Other providers' agents</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="agentDelegation" ${S.prefs?.agentDelegation !== false ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Let chats hand work to other providers' agents<br><span class="note">Like "have Codex review this". Needs Built-in tools.</span></span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label></label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="agentFullAccess" ${S.prefs?.agentFullAccess === true ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Give them full access when they edit<br><span class="note">No sandbox and no permission prompts, so they never wait for an answer. Read-only work stays read-only.</span></span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Window control</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="agentWindowControl" ${S.prefs?.agentWindowControl === true ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Let agents click and type in this window<br><span class="note">Each action shows a notice.</span></span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Keep awake</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="keepAwake" ${S.prefs?.keepAwake !== false ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Keep the computer awake while Prompter works<br><span class="note">The display can still sleep.</span></span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label></label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="keepAwakeWarm" ${S.prefs?.keepAwakeWarm !== false ? 'checked' : ''} ${S.prefs?.keepAwake === false ? 'disabled' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Also until idle chats are compacted</span></label></div>
      ${commitGuardRow()}
      <div class="sgrid" style="margin-bottom:10px"><label>MCP command</label><div id="mcpInfo" class="note">Loading...</div></div>
      ${window.Resize ? Resize.settingsRow() : ''}
      <div class="acctrow"><div class="note">Data: ${esc(APP ? tilde(APP.paths.state) : 'state.json')}</div></div></section>
    ${BRIDGE?.updates ? '<section id="updSection"></section>' : ''}`;
  if (window.renderUpdatesSection) window.renderUpdatesSection();
  ProvidersUI.afterRender();
  if (window.OnDeviceUI) OnDeviceUI.afterRender();
  window.Dictation?.settings();
  syncAppearanceUI();
  renderMcpInfo();
}
// Settings > Prompter > Built-in tools: whether the MCP server runs, and the exact command an MCP
// client outside Prompter runs for this install (it differs per platform and, on Windows without
// the shim, per version), with Copy buttons.
async function renderMcpInfo() {
  const box = $('#mcpInfo'); if (!box) return;
  let i;
  try { i = await getJSON('/api/mcp/info'); } catch (e) { box.textContent = 'Could not read the MCP status: ' + e.message; return; }
  if (!$('#mcpInfo')) return;
  const status = i.state === 'listening' ? (i.enabled ? 'Running' : 'Running, but off: clients are refused')
    : i.state === 'failed' ? `Not running: ${i.error || 'socket failed'}. Restart Prompter to retry.`
    : 'Not running';
  const row = (label, text, act) => `<div style="display:flex;gap:8px;align-items:center;margin-top:6px"><input class="fi mono" readonly value="${esc(text)}" aria-label="${esc(label)}" style="flex:1;min-width:0"><button class="pill" data-mcpcopy="${act}">Copy</button></div>`;
  box.innerHTML = `<div style="color:${i.state === 'failed' ? 'var(--err)' : 'var(--text)'}">${esc(status)}</div>`
    + (i.command ? `<div style="margin-top:6px">For MCP clients outside Prompter (Prompter must be running).${!i.command.stable && BRIDGE?.platform === 'win32' ? ' Changes with each update.' : ''}</div>`
      + row('Command', i.command.line, 'line') + (i.add || []).map((a, n) => `<div class="note" style="margin-top:8px">Add it to ${esc(a.name)}:</div>` + row(`Add to ${a.name}`, a.line, 'add' + n)).join('') : '');
  // Each provider whose CLI has a command for registering an MCP server gives its own line.
  box.onclick = e => { const b = e.target.closest('[data-mcpcopy]'); if (!b) return; const a = /^add(\d+)$/.exec(b.dataset.mcpcopy); if (a) copyText(i.add[+a[1]].line, 'line'); else copyText(i.command.line, 'command'); };
}
// Theme cards preview each theme in its own colours: data-theme/data-mode on the swatch scope
// that theme's tokens (themes.css) to it.
const systemDark = () => !window.matchMedia || matchMedia('(prefers-color-scheme: dark)').matches;
function themePicker() {
  return `<div class="tpick" id="themePick" role="radiogroup" aria-label="Theme">${Object.entries(THEMES).map(([id, t]) => {
    const v = themeVariants(id);
    return `<button class="tcard" role="radio" data-pick="${id}" title="${esc(t.note)}"><span class="tsw" data-theme="${id}" data-mode="${resolveVariant(id, appearance().mode, systemDark())}"><span class="s"><i></i><i></i></span><i class="a"></i><i class="g"></i></span><b>${esc(t.label)}</b><small>${v.length > 1 ? 'Dark and light' : v[0] === 'dark' ? 'Dark only' : 'Light only'}</small></button>`;
  }).join('')}</div>`;
}
function syncAppearanceUI() {
  const a = appearance(), v = themeVariants(a.theme), single = v.length === 1;
  $$('#themePick [data-pick]').forEach(b => {
    const on = b.dataset.pick === a.theme;
    b.classList.toggle('on', on); b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.querySelector('.tsw').dataset.mode = resolveVariant(b.dataset.pick, a.mode, systemDark());
  });
  $$('#modeSeg [data-modepick]').forEach(b => { b.classList.toggle('on', single ? b.dataset.modepick === v[0] : b.dataset.modepick === a.mode); b.disabled = single; });
  const note = $('#modeNote');
  if (note) note.textContent = single ? `${THEMES[a.theme].label} is ${v[0]} only` : 'System follows your OS';
}
window.addEventListener('prompter-theme', () => { if ($('#themePick')) syncAppearanceUI(); });
async function saveAppearance(change) {
  setAppearance(change);
  syncAppearanceUI();
  try { S.prefs = await postJSON('/api/prefs', change); } catch (err) { toast(err.message); }
}
// One key of a provider's settings file, from its card (`el`: the control, inside the card's .provset).
async function saveSetting(el) {
  const id = el.closest('[data-setprov]')?.dataset.setprov, key = el.dataset.set; if (!id) return;
  let v = el.value;
  if (el.dataset.setkind === 'boolean') v = v === '' ? null : v === 'true';
  if (v === '') v = null;
  try { const r = await postJSON('/api/settings?provider=' + encodeURIComponent(id), { set: { [key]: v } }); toast('Saved to the settings file'); storeProvSettings(id, r.text); }
  catch (e) { toast(e.message); }
  await provSettingsSaved(id);
}
function storeProvSettings(id, text) { const st = S.provSet?.[id]?.settings; if (!st) return; st.text = text; try { st.json = JSON.parse(text); } catch {} }
// After a save: the card again, and what the message bar shows when it is on that provider.
async function provSettingsSaved(id) {
  await loadProvSettings(id, true);
  renderSettings();
  if (provId() === id) { loadCatalog(true); loadModels(); }
}
$('#setModal').addEventListener('change', async e => {
  if (e.target.dataset.cg) {
    const k = e.target.dataset.cg, v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    try { S.prefs = await postJSON('/api/prefs', { commitGuard: { [k]: v } }); toast('Commit checks saved'); } catch (err) { toast(err.message, { ms: 5000 }); }
    if (k === 'level') renderSettings();
    return;
  }
  if (e.target.id === 'showLimits') { CFG.showLimits = e.target.value === 'on'; saveCfg(); renderLimits(); return; }
  if (e.target.id === 'thinkingOpen') { setThinkingDefault(e.target.value === 'open'); return; }
  if (e.target.id === 'thinkingSummaries' || e.target.id === 'subagentText' || e.target.id === 'promptSuggestions') { CFG[e.target.id] = e.target.value === 'on'; saveCfg(); toast('Applies from the next reply'); return; }
  if (e.target.id === 'autoCompact') { try { S.prefs = await postJSON('/api/prefs', { autoCompact: e.target.checked }); toast(S.prefs.autoCompact ? 'Auto-compact on' : 'Auto-compact off'); } catch (err) { toast(err.message); } return; }
  if (['cacheWarn', 'confirmTokens', 'costShow', 'compactAt', 'ctxWarn'].includes(e.target.id)) {
    const body = e.target.id === 'cacheWarn' ? { cacheWarn: e.target.value } : e.target.id === 'costShow' ? { costShow: e.target.value }
      : e.target.id === 'compactAt' ? { compactAtTokens: Number(e.target.value) || 0 } : e.target.id === 'ctxWarn' ? { contextWarnTokens: Number(e.target.value) || 0 } : { confirmAboveTokens: Number(e.target.value) };
    try { S.prefs = await postJSON('/api/prefs', body); toast('Saved'); updateCache(); renderCost(); } catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'autoTrust') {
    try { S.prefs = await postJSON('/api/prefs', { autoTrust: e.target.checked }); toast(S.prefs.autoTrust ? 'Folders trusted' : 'Terminal will ask about folders'); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'mcpServer') {
    try { S.prefs = await postJSON('/api/prefs', { mcpServer: e.target.checked }); toast(S.prefs.mcpServer ? 'Built-in tools on' : 'Built-in tools off'); renderMcpInfo(); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'syncUpstream') {
    try { S.prefs = await postJSON('/api/prefs', { syncUpstream: e.target.checked }); toast(S.prefs.syncUpstream ? 'Repositories sync before each message' : 'Repository sync off'); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'autoTitle') {
    try { S.prefs = await postJSON('/api/prefs', { autoTitle: e.target.checked }); toast(S.prefs.autoTitle ? 'Auto names on' : 'Auto names off'); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'agentFullAccess') {
    try { S.prefs = await postJSON('/api/prefs', { agentFullAccess: e.target.checked }); toast(S.prefs.agentFullAccess ? 'Other agents get full access when they edit' : 'Other agents ask before going past their sandbox'); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'agentDelegation') {
    try { S.prefs = await postJSON('/api/prefs', { agentDelegation: e.target.checked }); toast(S.prefs.agentDelegation ? 'Handing work to other agents on' : 'Handing work to other agents off'); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'keepAwake') {
    try { S.prefs = await postJSON('/api/prefs', { keepAwake: e.target.checked }); toast(S.prefs.keepAwake ? 'Keep awake on' : 'Keep awake off'); const w = $('#keepAwakeWarm'); if (w) w.disabled = !S.prefs.keepAwake; }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'keepAwakeWarm') {
    try { S.prefs = await postJSON('/api/prefs', { keepAwakeWarm: e.target.checked }); toast(S.prefs.keepAwakeWarm ? 'Stays awake until compacted' : 'Sleeps after replies'); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'agentWindowControl') {
    try { S.prefs = await postJSON('/api/prefs', { agentWindowControl: e.target.checked }); toast(S.prefs.agentWindowControl ? 'Window control on' : 'Window control off'); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'unpinHours') {
    try { S.prefs = await postJSON('/api/prefs', { unpinAfterHours: Number(e.target.value) }); toast(S.prefs.unpinAfterHours ? `Pins drop after ${S.prefs.unpinAfterHours}h without activity` : 'Pins never expire'); loadSessions(); }
    catch (err) { toast(err.message); }
    return;
  }
  const t = e.target.closest('[data-set]'); if (t) saveSetting(t);
});
$('#setModal').addEventListener('click', async e => {
  const pick = e.target.closest('#themePick [data-pick]');
  if (pick) { saveAppearance({ theme: pick.dataset.pick }); return; }
  const mode = e.target.closest('#modeSeg [data-modepick]');
  if (mode && !mode.disabled) { saveAppearance({ mode: mode.dataset.modepick }); return; }
  // The settings file editor of one provider's card.
  const setBox = e.target.closest('[data-setprov]'), setId = setBox?.dataset.setprov;
  if (setBox && e.target.closest('#setRevert')) { setBox.querySelector('#setText').value = S.provSet[setId].settings.text; setBox.querySelector('#setMsg').textContent = 'Reverted'; return; }
  if (e.target.closest('#setRecheck')) { loadModels({ recheck: true }); toast('Checking models in the background'); return; }
  if (setBox && e.target.closest('#setSave')) {
    try { const r = await postJSON('/api/settings?provider=' + encodeURIComponent(setId), { text: setBox.querySelector('#setText').value }); storeProvSettings(setId, r.text); toast('Settings file saved'); await provSettingsSaved(setId); }
    catch (err) { const m = setBox.querySelector('#setMsg'); m.textContent = err.message; m.className = 'note warn'; }
  }
});

// ---------- instructions viewer ----------
async function openViewer(which) {
  await loadPrompts();
  $('#viewModal').classList.add('on');
  // One prompt per viewer, named in the header: the rest of the window is its text.
  let label = which === 'session' ? 'This session' : promptSource(which)?.name || S.prompts.find(p => p.entrypoint === which)?.label || '';
  if (String(which).startsWith('set:')) label = (await loadInstrSets()).find(x => 'set:' + x.id === which)?.name || '';
  $('#viewName').textContent = label;
  showPrompt(which);
}
async function showPrompt(id) {
  const body = $('#viewBody'); body.innerHTML = '<div class="note" style="padding-top:12px">Loading...</div>';
  if (String(id || '').startsWith('set:')) {
    const s = await getJSON(`/api/instructions/${encodeURIComponent(id.slice(4))}`).catch(() => null);
    if (!s) { body.innerHTML = '<div class="note" style="padding-top:12px">This instruction set could not be loaded.</div>'; return; }
    body.innerHTML = `<div class="pmeta">${esc(s.description)} ${GL.dot} ${fmtK(s.text.length)} characters<span class="sp"></span><button class="copy" id="pCopy">${icon('copy')}Copy all</button></div>
      <div class="note" style="margin-bottom:8px">Prompter adds the working folder, platform, date and provider at the end when a session starts. Copy it into Custom to make your own version.</div><pre class="ptext">${esc(s.text)}</pre>`;
    $('#pCopy').onclick = () => copyText(s.text);
    return;
  }
  let p = id === 'session' ? await getJSON(`/api/session/${S.current}/prompt`).catch(() => null) : S.prompts.find(x => x.entrypoint === id);
  if (!p?.blocks?.length) { body.innerHTML = '<div class="note" style="padding-top:12px">No recorded system prompt for this one yet.</div>'; return; }
  body.innerHTML = `<div class="pmeta">${fmtK(p.blocks.join('\n\n').length)} characters ${GL.dot} ${p.blocks.length} blocks${p.version ? ` ${GL.dot} CLI v` + esc(p.version) : ''}${p.title ? ` ${GL.dot} from "` + esc(p.title) + '"' : ''}<span class="sp"></span><button class="copy" id="pCopy">${icon('copy')}Copy all</button></div>
    <details class="ptools"><summary>${p.tools.length} tools offered to the model</summary><div>${p.tools.map(t => `<code>${esc(t)}</code>`).join(' ')}</div></details>
    ${p.blocks.map((b, i) => `<h5>Block ${i + 1} ${GL.dot} ${fmtK(b.length)} chars</h5><pre class="ptext">${esc(b)}</pre>`).join('')}`;
  $('#pCopy').onclick = () => copyText(p.blocks.join('\n\n'));
}

// ---------- context usage ----------
// Context categories use the theme's chart tokens (app.css --cat-*), so they follow light/dark.
const CAT_COLORS = Object.fromEntries(['system_prompt', 'system_tools', 'system_tools_deferred', 'custom_agents', 'memory_files', 'skills', 'messages', 'mcp_tools', 'autocompact_buffer'].map(k => [k, `var(--cat-${k.replace(/_/g, '-')})`]));
// The context window of the session's model: what the session itself reports (contextWindow in
// its metadata), else what the model list knows; "[1m]" variants are their 1M window. Used for
// the context % until the provider's own figure arrives.
function sessionWindow() {
  const id = S.runModel || S.meta?.model || '';
  const m = findModel(id);
  if (S.meta?.contextWindow > 0 && (!S.runModel || S.runModel === S.meta.model)) return S.meta.contextWindow;
  if (/\[1m\]$/i.test(id)) return m?.window1m || 1000000;
  return m?.contextWindow || null;
}
// One control for both: a pie filling with the context used, the context %, and this
// conversation's cost (plan % with $). Its menu shows the context breakdown and the cost table.
function setCtx(c) {
  if (c !== undefined) S.ctxShown = c;
  c = S.ctxShown;
  const b = $('#ctxBtn');
  const cost = S.current && S.cost && S.cost.total > 0 ? PLogic.costChip({ mode: costMode(), usd: S.cost.total, share: convShare(S.cost), billing: PROV().kind === 'api' ? 'api' : S.plan?.billing }) : null;
  if (!S.current || (!c && !cost)) { b.style.display = 'none'; return; }
  b.style.display = '';
  const max = c?.max || sessionWindow();
  const pct = c ? (c.percentage ?? (max && c.tokens ? Math.min(100, Math.round(c.tokens / max * 100)) : null)) : null;
  const parts = [];
  if (c) parts.push(`<span class="ring" style="--p:${pct ?? 0}"></span><span>${pct != null ? pct + '%' : fmtK(c.tokens)}</span>`);
  if (cost) parts.push(`<span class="cc">${esc(cost.text)}</span>`);
  b.innerHTML = parts.join(c && cost ? '<span class="dot"></span>' : '');
  b.title = [c ? (pct != null ? `Context ${pct}% ${GL.dot} ${fmtK(c.tokens)} of ${fmtK(max)} tokens${c.percentage == null ? ' (estimated)' : ''}` : `${fmtK(c.tokens)} tokens in context`) : '', cost ? cost.title : '', cost ? costPartsTitle(S.cost) : ''].filter(Boolean).join('\n');
  b.classList.toggle('hot', (pct || 0) >= 80);
}
// Every provider answers: its own breakdown (capability contextUsage), or the tokens in context
// and the model's window from the session's metadata.
async function loadContext(id, refresh) {
  if (!id) return;
  try {
    const d = await getJSON(`/api/session/${id}/usage${refresh ? '?refresh' : ''}`);
    if (S.current !== id) return;
    S.ctx = d;
    if (d.context) setCtx({ percentage: d.context.percentage ?? undefined, tokens: d.context.totalTokens, max: d.context.maxTokens || undefined });
    if (d.usage?.rate_limits) loadLimits(); // the server stored them normalized (0..100)
    if (menuOpen('ctxMenu')) RENDER.ctxMenu();
  } catch {}
}
RENDER.ctxMenu = () => {
  const m = $('#ctxMenu'), d = S.ctx;
  const costPart = () => { if (!S.cost) return; const box = document.createElement('div'); box.className = 'ctxcost'; m.appendChild(box); RENDER.costMenu(box); };
  if (!d?.context) {
    const c = S.ctxShown, max = sessionWindow(), det = !!PROV().capabilities.contextUsage;
    m.innerHTML = c ? `<div class="ph">Context <b>${max ? Math.round(c.tokens / max * 100) + '%' : fmtK(c.tokens)}</b><span>${fmtK(c.tokens)}${max ? ' of ' + fmtK(max) : ''} tokens${det ? ` ${GL.dot} details load when no reply is running` : ''}</span></div>` : `<div class="note">${det ? 'Loading context details...' : 'Context use appears after a reply.'}</div>`;
    if (!S.runId && (det || !d)) loadContext(S.current);
    costPart(); return;
  }
  // A provider's own breakdown has categories; the answer from the session's metadata has the totals only.
  const c = d.context, win = c.maxTokens || sessionWindow() || 0, max = win || 1, cats = (c.categories || []).filter(x => x.tokens > 0);
  const pct = c.percentage ?? (win ? Math.min(100, Math.round(c.totalTokens / win * 100)) : null);
  let html = `<div class="ph">Context <b>${pct != null ? pct + '%' : fmtK(c.totalTokens)}</b><span>${fmtK(c.totalTokens)}${win ? ' of ' + fmtK(win) : ''} tokens</span></div>`;
  if (cats.length) {
    html += `<div class="stack">${cats.filter(x => x.kind !== 'free' && x.kind !== 'deferred').map(x => `<span style="width:${x.tokens / max * 100}%;background:${CAT_COLORS[x.id] || 'var(--muted)'}"></span>`).join('')}</div><table class="ctab">`;
    html += cats.map(x => `<tr class="${x.kind}"><td><i style="background:${CAT_COLORS[x.id] || 'transparent'}"></i>${esc(x.name)}</td><td>${fmtK(x.tokens)}</td><td>${(x.tokens / max * 100).toFixed(1)}%</td></tr>`).join('') + '</table>';
  }
  html += `<div style="display:flex;margin-top:10px"><button class="linkbtn" id="ctxRefresh">Refresh</button><span class="sp"></span><span class="note">${esc(c.note || (cats.length ? `as ${PROV().displayName} reports it` : ''))}</span></div>`;
  m.innerHTML = html;
  costPart();
  $('#ctxRefresh').onclick = () => { m.innerHTML = '<div class="note">Refreshing...</div>'; loadContext(S.current, true); };
};

// ---------- conversation cost at API prices ----------
// The chip shows the share of the plan window this conversation used, dollars in brackets
// (Settings: "Conversation cost shows"). API billing or uncalibrated windows show dollars only.
const costMode = () => S.prefs?.costShow || 'both';
const costUsdByModel = c => Object.fromEntries(Object.entries(c?.byModel || {}).map(([m, r]) => [m, r.priced ? r.usd : 0]));
function convShare(c) {
  const p = S.plan;
  if (!c || !p || p.billing !== 'subscription' || PROV().kind === 'api') return null; // an API key is billed per token, not against a plan
  return PLogic.planShare(p.limits, costUsdByModel(c));
}
function renderCost() {
  $('#costBtn').style.display = 'none';
  setCtx();
  if (menuOpen('ctxMenu')) RENDER.ctxMenu();
}
// Where the tokens went: the chat itself, the subagents it started, its workflow runs. Shown once
// there is more than the chat, so the session's whole spend is in one place.
function costPartsTitle(c) {
  const p = c?.parts, tok = r => r ? r.inp + r.cw + r.cr + r.out : 0;
  if (!p || !(p.subagents?.files || p.workflows?.files)) return '';
  return `${fmtK(tok(p.main) + tok(p.subagents) + tok(p.workflows))} tokens with subagents and workflows (subagents ${fmtK(tok(p.subagents))}, workflows ${fmtK(tok(p.workflows))})`;
}
function costParts(c) {
  const p = c.parts;
  if (!p || !(p.subagents?.files || p.workflows?.files)) return '';
  const tok = r => r.inp + r.cw + r.cr + r.out;
  const rows = [['This chat', p.main, ''], ['Subagents', p.subagents, `${p.subagents.files} agent${p.subagents.files === 1 ? '' : 's'}`],
    ['Workflows', p.workflows, `${p.workflows.runs || 0} run${p.workflows.runs === 1 ? '' : 's'} ${GL.dot} ${p.workflows.files} agent${p.workflows.files === 1 ? '' : 's'}`]].filter(([, r]) => r && r.files);
  const all = rows.reduce((n, [, r]) => n + tok(r), 0);
  return `<div class="ph" style="margin-top:12px">Tokens <b>${fmtK(all)}</b><span>this chat with its subagents and workflows</span></div><table class="ctab"><tr class="free"><td>Spent by</td><td>Replies</td><td>In ${GL.dot} cached ${GL.dot} out</td><td>Tokens</td><td>Cost</td></tr>`
    + rows.map(([name, r, sub]) => `<tr title="${esc(sub)}"><td>${name}${sub ? ` <small>${esc(sub)}</small>` : ''}</td><td>${r.replies}</td><td>${fmtK(r.inp + r.cw)} ${GL.dot} ${fmtK(r.cr)} ${GL.dot} ${fmtK(r.out)}</td><td>${fmtK(tok(r))}</td><td>${PLogic.usd2(r.usd)}</td></tr>`).join('')
    + `</table>`;
}
RENDER.costMenu = (target) => {
  const c = S.cost, m = target || $('#costMenu');
  if (!c) { m.innerHTML = '<div class="note">No cost data.</div>'; return; }
  const share = convShare(c), lim = share?.limit;
  const rowPct = (model, usd) => {
    if (!lim || !(usd > 0)) return '';
    const l = PLogic.countsAgainst(lim, model) ? lim : PLogic.planShare(S.plan.limits, { [model]: usd })?.limit;
    return l ? PLogic.fmtPct3(usd / l.usdPerPercent) + (l !== lim ? ` <small>${esc(l.short || l.label)}</small>` : '') : '';
  };
  const rows = Object.entries(c.byModel).sort((a, b) => b[1].usd - a[1].usd);
  const head = share ? `<b>${PLogic.fmtPct3(share.pct)}</b> <span>of your ${esc(share.label)} limit ${GL.dot} ${PLogic.usd2(c.total)} at API prices</span>`
    : PROV().kind === 'api' ? `<b>${PLogic.usd2(c.total)}</b><span>what this conversation cost at ${esc(PROV().displayName)}'s prices</span>`
      : `<b>${PLogic.usd2(c.total)}</b><span>what this conversation would cost with API billing${S.plan?.billing === 'subscription' ? ` ${GL.dot} % still calibrating` : ''}</span>`;
  let html = `<div class="ph">${share ? 'Plan limit' : 'At API prices'} ${head}</div><table class="ctab"><tr class="free"><td>Model</td><td>Replies</td><td>In ${GL.dot} cached ${GL.dot} out</td>${share ? '<td>Limit</td>' : ''}<td>Cost</td></tr>`;
  html += rows.map(([model, r]) => `<tr><td>${esc(prettyModel(model))}</td><td>${r.replies}</td><td>${fmtK(r.inp + r.cw)} ${GL.dot} ${fmtK(r.cr)} ${GL.dot} ${fmtK(r.out)}</td>${share ? `<td>${r.priced ? rowPct(model, r.usd) : ''}</td>` : ''}<td>${r.priced ? PLogic.usd2(r.usd) : 'no price'}</td></tr>`).join('');
  if (rows.length > 1) html += `<tr class="total"><td>Total</td><td>${rows.reduce((n, [, r]) => n + r.replies, 0)}</td><td></td>${share ? `<td>${PLogic.fmtPct3(share.pct)}</td>` : ''}<td>${PLogic.usd2(c.total)}</td></tr>`;
  html += `</table>`;
  html += costParts(c);
  if (c.unpriced.length) html += `<div class="note warn" style="margin-top:6px">No price data for ${esc(c.unpriced.join(', '))}; not counted.</div>`;
  if (share) html += `<div class="note" style="margin-top:8px">Limit share is estimated from your own replies since the ${esc(share.label)} window started (${GL.approx}${money(lim.usdPerPercent)} per 1%); usage from other devices can make it an overestimate.</div>`;
  html += `<div class="note" style="margin-top:8px">Priced per reply from the CLI's price list (input, cache writes, cache reads, output). On a subscription you aren't billed this; it is the API equivalent.</div>`;
  m.innerHTML = html;
};

// ---------- prompt-cache warning ----------
// A reply re-uses the cache only while it is alive and the model and system prompt are
// unchanged; otherwise the whole context is sent again at the full price.
// Everything comes from what the provider reports: the cache's lifetime for the session
// (meta.cacheTtlMs; no bar when it is unknown) and the model's prices per million tokens (cache
// write, the 1-hour one for a cache that lasts that long; a provider without cache-write prices
// re-sends at its input price). The countdown needs only the lifetime.
function cacheState() {
  const m = S.meta;
  if (!S.current || !m?.lastApiAt || !m.contextTokens || !(m.cacheTtlMs > 0)) return null;
  const ttl = m.cacheTtlMs, age = Date.now() - m.lastApiAt;
  const sel = selModel(), mm = sel ? modelMeta(sel) : null;
  const resolved = sel ? String(mm?.resolvedModel || sel).replace(/\[1m\]$/, '') : null;
  const switching = resolved && m.model && resolved !== m.model ? { from: m.model, to: resolved } : null;
  // Instructions change only when another set was picked for this chat since its last turn.
  // '__recorded' is "the chat as it is": never a change, whatever its first turn was started with
  // (a new chat records the model's default there, which is not a choice made for the chat).
  const instrNow = curInstr();
  const instrChange = instrNow !== '__recorded' && instrNow !== CFG.instrApplied[S.current];
  const pr = findModel(resolved || m.model)?.pricing;
  const write = pr ? ((ttl >= 3600e3 ? pr.promptCacheWrite1hTokens : null) ?? pr.promptCacheWriteTokens ?? pr.inputTokens ?? null) : null, read = pr ? pr.promptCacheReadTokens ?? null : null;
  const per = write > 0 && read > 0 ? { write, read } : null;
  const cost = per ? { cold: m.contextTokens * per.write / 1e6, warm: m.contextTokens * per.read / 1e6 } : null;
  // Without prices for the model: the provider's own ratio of a cold reply to a cached one, where it gives one.
  const known = S.catalog?.cacheWriteRatio, ratio = per ? Math.round(per.write / per.read * 10) / 10 : known ? (ttl >= 3600e3 ? known.long : known.short) || null : null;
  return { ttl, age, left: ttl - age, cold: age >= ttl || !!switching || instrChange, switching, instrChange, tokens: m.contextTokens, ratio, cost };
}
// "Dismiss for this session" hides the bar until the reason changes (e.g. idle -> model switch).
const cacheReason = c => !c.cold ? 'warm' : c.switching ? 'switch:' + c.switching.to : c.instrChange && c.age < c.ttl ? 'instr' : 'idle';
function updateCache() { renderCacheBar(); renderCtxBar(); }
function renderCacheBar() {
  const bar = $('#cacheBar'), c = cacheState();
  if (!c || document.body.classList.contains('busy') || warnMode() === 'off' || (CFG.cacheDismissed || {})[S.current] === cacheReason(c)) { bar.className = ''; bar.innerHTML = ''; return; }
  if (!c.cold) {
    bar.className = 'warm' + (c.left < 10 * 60e3 ? ' soon' : '');
    bar.innerHTML = `<span class="dot"></span>Conversation cached for ${dur(c.left)} more`;
    bar.title = 'Replies within this time reuse the cached conversation and cost much less.';
    return;
  }
  const why = c.switching ? `Switching to ${esc(prettyModel(c.switching.to))} means re-reading the whole conversation.`
    : c.instrChange && c.age < c.ttl ? 'New instructions mean re-reading the whole conversation.'
    : `This conversation is no longer cached (idle ${dur(c.age)}).`;
  const thr = confirmThreshold(), big = !!thr && c.tokens >= thr, armed = S.coldArmed && Date.now() - S.coldArmed < 8000;
  bar.className = 'cold' + (big ? ' big' : '') + (armed ? ' armed' : '');
  const compactCmd = PROV().capabilities?.compact ? '/compact' : PROV().terminalCommands?.compact || '';
  bar.innerHTML = `<b>${GL.warn} ${why}</b> The next reply re-sends ${fmtTokens(c.tokens)} tokens: ${coldCostText(c)}.${big ? ` A new session${compactCmd ? ` or <code>${esc(compactCmd)}</code>` : ''} is cheaper.` : ''}${armed ? ' <b>Press Send again to go ahead.</b>' : ''}`;
  bar.title = `${fmtK(c.tokens)} tokens will be sent again without the cache discount.` + (S.plan?.billing === 'subscription' ? ' Limit share is estimated from your own replies since the window started; usage from other devices can make it an overestimate.' : '');
}
const warnMode = () => S.prefs?.cacheWarn || 'both';
const confirmThreshold = () => S.prefs?.confirmAboveTokens ?? 50000;
// "187.51k" (tokens / 1000, two decimals); plain number under 1000.
const fmtTokens = n => n >= 1000 ? (n / 1000).toFixed(2) + 'k' : String(n);
// Limit shares are tiny per reply, so small values keep more decimals.
// Thresholds compare the rounded value, so 0.9996 shows "1.0%" rather than "1.000%".
const fmtPct = x => !(x >= 0.001) ? '<0.001%' : +x.toFixed(3) < 1 ? x.toFixed(3) + '%' : +x.toFixed(1) < 10 ? x.toFixed(1) + '%' : Math.round(x) + '%';
// "~X% of your weekly Fable limit ($cold) instead of Y% ($warm)"; dollars only for API accounts,
// when the user picked $, or while the plan windows are still calibrating.
function coldCostText(c) {
  if (!c.cost) return c.ratio ? `about ${c.ratio}${GL.times} a normal reply` : 'at the full price, without the cache discount';
  const mode = warnMode(), billing = S.plan?.billing, isApi = billing === 'api';
  const model = (c.switching && c.switching.to) || S.meta?.model;
  const cold = !isApi && mode !== 'usd' ? limitShare(c.cost.cold, model) : null;
  if (cold) {
    const warmPct = fmtPct(c.cost.warm / cold.limit.usdPerPercent);
    return mode === 'pct' ? `${GL.approx}${fmtPct(cold.pct)} of your ${esc(cold.label)} limit instead of ${warmPct}`
      : `${GL.approx}${fmtPct(cold.pct)} of your ${esc(cold.label)} limit (${money(c.cost.cold)}) instead of ${warmPct} (${money(c.cost.warm)})`;
  }
  const usd = `${money(c.cost.cold)} instead of ${money(c.cost.warm)}`;
  if (isApi) return usd;
  if (billing === 'subscription' && mode !== 'usd') return `${usd} at API prices ${GL.dot} % still calibrating`;
  return `${usd} at API prices`;
}
// Share of a plan window a reply of `usd` (API-priced) would use. Of the windows that apply to
// this model (general ones, plus a model-scoped one whose scopeMatch is a part of the id), picks
// the one the reply moves the most; the warm comparison uses the same window.
function limitShare(usd, modelId) {
  const p = S.plan;
  if (!p || p.billing !== 'subscription' || !p.limits?.length || !(usd > 0)) return null;
  return PLogic.planShare(p.limits, { [modelId || '']: usd });
}
// ---------- large-context warning ----------
// Every step of a reply (a request to the model: one per round of tool calls) reads the whole
// conversation again, at the cache-read price while the cache is warm. So a chat costs more per
// turn the larger it is, cached or not. Above prefs.contextWarnTokens the chat box says what a
// step costs at this size. Not next to the cold-cache warning, which already gives the price of
// the next reply.
const ctxWarnAt = () => S.prefs?.contextWarnTokens ?? 400000;
function stepCost(tokens, modelId) {
  let pr = findModel(modelId)?.pricing;
  if (!pr) return null;
  if (pr.longPrompt && tokens > pr.longPrompt.abovePromptTokens) pr = { ...pr, ...pr.longPrompt };
  const per = pr.promptCacheReadTokens ?? pr.inputTokens;
  return per > 0 ? tokens * per / 1e6 : null;
}
// "~X% of your weekly limit ($Y) per step", as "Cache warning shows" says (its Off shows both: this
// warning has its own switch). Dollars only for API billing or while the plan windows calibrate.
function stepCostText(usd, modelId) {
  const mode = warnMode(), isApi = S.plan?.billing === 'api' || PROV().kind === 'api';
  const share = !isApi && mode !== 'usd' ? limitShare(usd, modelId) : null;
  if (!share) return `${GL.approx}${money(usd)} per step${isApi ? '' : ' at API prices'}`;
  return `${GL.approx}${fmtPct(share.pct)} of your ${esc(share.label)} limit${mode === 'pct' ? '' : ` (${money(usd)})`} per step`;
}
function renderCtxBar() {
  const bar = $('#ctxBar'), m = S.meta, at = ctxWarnAt(), tokens = (S.current && m?.contextTokens) || 0;
  if (!at || tokens < at || document.body.classList.contains('busy') || $('#cacheBar').classList.contains('cold')) { bar.innerHTML = ''; return; }
  const usd = stepCost(tokens, m.model), cmd = PROV().capabilities?.compact ? '/compact' : PROV().terminalCommands?.compact || '';
  bar.innerHTML = `${GL.warn} ${fmtK(tokens)} tokens: costs more per turn${usd ? ` (${stepCostText(usd, m.model)})` : ''}, consider ${cmd ? `<code>${esc(cmd)}</code>` : 'compacting'}.`;
  bar.title = 'Every step of a reply (each round of tool calls) reads the whole conversation again.';
}
function confirmSend() {
  const c = cacheState(), thr = confirmThreshold();
  if (!c || !c.cold || !thr || c.tokens < thr || warnMode() === 'off') return true;
  if (S.coldArmed && Date.now() - S.coldArmed < 8000) { S.coldArmed = 0; return true; }
  S.coldArmed = Date.now(); updateCache(); setTimeout(updateCache, 8100);
  return false;
}

// ============================================================ slash commands
// The menu shows the provider's own commands (its catalog: built-ins, custom commands, skills, and
// what its CLI listed in a turn) and Prompter's own (NATIVE). A provider marks a command that
// exists only in its CLI's terminal UI (`terminal`) and one that changes the conversation
// itself (`conversation`).
const provCmd = name => (S.catalog?.commands || []).find(c => c.name === name) || null;
// Whether the provider has a command by this name (menu items that send one are shown only then).
const hasCommand = name => !!provCmd(name) || S.printCmds.includes(name) || !!PROV().terminalCommands?.[name];
function slashList() {
  const cmds = (S.catalog?.commands || []).map(c => ({ name: c.name, desc: c.description, hint: c.argumentHint }));
  const have = new Set(cmds.map(c => c.name));
  for (const c of S.liveCmds || []) if (!have.has(c.name)) { have.add(c.name); cmds.push({ name: c.name, desc: c.description, hint: c.argumentHint }); }
  for (const [n, desc, hint, when] of NATIVE_DESC) if (!have.has(n) && (!when || when())) { have.add(n); cmds.push({ name: n, desc, hint: typeof hint === 'function' ? hint() : hint }); }
  return cmds;
}
// The CLI says which commands it runs without its terminal UI (S.printCmds, from a turn's first
// event); those go out as a normal message and their output is the reply. Before the first turn
// since Prompter started there is no such list yet: then only the commands the provider marks
// `terminal` go to the terminal.
// Commands Prompter does itself, at once and also while a reply runs: nothing is sent to the
// agent and the reply is not interrupted. Each gets the text after the command and returns false
// to leave the command to the agent instead (no session yet, nothing to show). Headless /clear
// would move the session to a new conversation id.
const nativeMenu = (id, shown = true) => { if (!shown) return false; setTimeout(() => toggleMenu(id, true), 0); return true; };
const NATIVE = {
  clear: () => { newSession(S.cwd || CFG.newCwd); return true; },
  new: () => { newSession(S.cwd || CFG.newCwd); return true; },
  model: arg => {
    if (!arg) return nativeMenu('modelMenu');
    const m = findModel(arg) || allModels().find(x => x.label.toLowerCase() === arg.toLowerCase());
    if (!m) { toast(`No model "${arg}"; pick one in the menu`); return nativeMenu('modelMenu'); }
    CFG.model = m.id; CFG.customModel = ''; fitOptsToModel(); saveCfg(); rememberNewChoices(); syncPills(); updateCache();
    toast(`${S.runId ? 'Next reply uses' : 'Using'} ${m.label}`); return true;
  },
  effort: arg => {
    if (!PROV().capabilities?.effort) return false;
    if (!arg) return nativeMenu('modelMenu');
    const v = arg.toLowerCase() === 'auto' ? '' : arg.toLowerCase(), ok = PROV().efforts || S.catalog?.efforts || [];
    if (v && !ok.includes(v)) { toast(`Effort is one of: auto, ${ok.join(', ')}`); return true; }
    CFG.effort = v; fitOptsToModel(); saveCfg(); rememberNewChoices(); syncPills(); toast(`Effort: ${v || 'auto'}`); return true;
  },
  fast: arg => {
    if (!PROV().capabilities?.fastMode) return false;
    const v = /^(on|off)$/i.test(arg) ? arg.toLowerCase() : CFG.fast === 'on' ? 'off' : 'on';
    CFG.fast = v === 'on' ? 'on' : ''; saveCfg(); rememberNewChoices(); syncPills(); toast(`Fast mode ${v}`); return true;
  },
  mode: arg => {
    if (!arg) return nativeMenu('modelMenu');
    const a = arg.toLowerCase().replace(/[\s_-]+/g, ''), row = permList().find(([v, label, , tiny]) => [v, label, tiny].some(x => String(x).toLowerCase().replace(/[\s_'-]+/g, '') === a));
    if (!row) { toast(`Mode is one of: ${permList().map(r => r[3]).join(', ')}`); return true; }
    setPerm(row[0]).then(ok => ok && toast(`Permission mode: ${row[1]}`)); return true;
  },
  context: () => { if (S.current) loadContext(S.current, true); return nativeMenu('ctxMenu', !!S.current && $('#ctxBtn').style.display !== 'none'); },
  cost: () => nativeMenu('ctxMenu', !!S.current && $('#ctxBtn').style.display !== 'none'),
  usage: () => nativeMenu('limitsPop', !!$('#limits')?.offsetParent),
  status: () => nativeMenu('limitsPop', !!$('#limits')?.offsetParent),
  stats: () => { openStats(); return true; },
  config: () => { openSettings(); return true; },
  settings: () => { openSettings(); return true; },
  rename: arg => {
    if (!S.current) return false;
    if (arg) finishRename(S.current, arg); else { S.renaming = S.current; renderList(); }
    return true;
  },
  help: () => { setTimeout(() => { $('#input').value = '/'; autosize(); updateSlash(true); $('#input').focus(); }, 0); return true; },
};
// Prompter's own commands, for every provider: [name, description, argument hint, shown when].
// A provider's catalog may list the same name with its own description, which is then shown.
const NATIVE_DESC = [
  ['new', 'Start a new chat in this folder', ''], ['clear', 'Start a new chat in this folder', ''],
  ['model', 'Pick the model', '[name]'], ['mode', 'Set the permission mode', () => `[${permList().map(r => r[3].toLowerCase()).join('|')}]`, () => permList().length > 0],
  ['effort', 'Set the reasoning effort', '[level]', () => !!PROV().capabilities?.effort], ['fast', 'Turn fast mode on or off', '[on|off]', () => !!PROV().capabilities?.fastMode],
  ['context', 'Show what is in the context', ''], ['cost', "Show this chat's cost", ''], ['usage', 'Show plan usage', ''],
  ['compact', 'Compact the conversation', '', () => !!(PROV().capabilities?.compact || PROV().terminalCommands?.compact)],
  ['rename', 'Rename this chat', '[name]'], ['stats', 'Open usage stats', ''], ['settings', 'Open settings', ''], ['help', 'List the commands', ''],
];
const needsTerminal = name => {
  if (NATIVE[name] || S.printCmds.includes(name) || PROV().capabilities?.terminal === false) return false;
  const c = provCmd(name);
  if (!c) return false;
  // Once the CLI has listed what it runs in a turn, its other commands are terminal ones.
  return S.printCmds.length > 0 || !!c.terminal;
};
function updateSlash(reset) {
  const el = $('#slash'), m = $('#input').value.match(/^\/(\S*)$/);
  if (!m) { el.classList.remove('on'); return; }
  if (reset) S.slash.sel = 0;
  const q = m[1].toLowerCase();
  const items = slashList().filter(c => c.name.toLowerCase().includes(q) || (c.desc || '').toLowerCase().includes(q))
    .sort((a, b) => (a.name.toLowerCase().indexOf(q) === -1) - (b.name.toLowerCase().indexOf(q) === -1) || a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q) || a.name.localeCompare(b.name)).slice(0, 60);
  S.slash.items = items;
  if (!items.length) { el.classList.remove('on'); return; }
  S.slash.sel = Math.min(S.slash.sel, items.length - 1);
  el.innerHTML = items.map((c, i) => `<div class="mi ${i === S.slash.sel ? 'sel' : ''}" data-i="${i}"><b>/${esc(c.name)}</b><small>${esc(c.hint ? c.hint + ' - ' : '')}${esc((c.desc || '').slice(0, 120))}</small>${NATIVE[c.name] ? '<span class="tag" title="Prompter does this itself, at once, also while a reply runs">app</span>' : needsTerminal(c.name) ? '<span class="tag">terminal</span>' : ''}</div>`).join('');
  el.classList.add('on');
  el.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
function pickSlash(i) { const it = S.slash.items[i]; if (!it) return; CFG.slashUse = CFG.slashUse || {}; CFG.slashUse[it.name] = (CFG.slashUse[it.name] || 0) + 1; saveCfg(); $('#input').value = '/' + it.name + ' '; $('#slash').classList.remove('on'); $('#input').focus(); autosize(); validateSend(); }
$('#slash').addEventListener('click', e => { const o = e.target.closest('[data-i]'); if (o) pickSlash(+o.dataset.i); });
function slashKey(e) {
  if (!$('#slash').classList.contains('on')) return false;
  const n = S.slash.items.length;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); S.slash.sel = (S.slash.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; updateSlash(); return true; }
  if (e.key === 'Tab' || e.key === 'Enter') {
    const it = S.slash.items[S.slash.sel];
    if (e.key === 'Enter' && it && $('#input').value.trim() === '/' + it.name) return false;
    e.preventDefault(); pickSlash(S.slash.sel); return true;
  }
  if (e.key === 'Escape') { $('#slash').classList.remove('on'); return true; }
  return false;
}
// A command Prompter handles here (NATIVE) or in a terminal: done at once, nothing goes to the
// chat. While a reply runs, a terminal command that touches the conversation waits ('busy').
function routeToTerminal(text) {
  const m = text.trim().match(/^\/([\w:.-]+)(?:\s+([\s\S]*))?$/);
  if (m && NATIVE[m[1]] && NATIVE[m[1]]((m[2] || '').trim())) return true;
  // A command this provider has only in its terminal UI, under its own name (Gemini CLI: /compress).
  const own = m && !NATIVE[m[1]] && PROV().terminalCommands?.[m[1]];
  if (own) { if (S.runId) return 'busy'; toast(`${own} runs in the terminal`); openTerminal({ then: own }); return true; }
  if (!m || NATIVE[m[1]] || !needsTerminal(m[1])) return false;
  if (S.runId && provCmd(m[1])?.conversation) return 'busy'; // it would touch the conversation the reply is writing
  toast(`/${m[1]} runs in the terminal`);
  openTerminal({ then: text.trim() });
  return true;
}

// ============================================================ send / stream
// ---------- a reply that has ended, in a turn that has not ----------
// After a reply the turn stays open a moment: the CLI may still send its suggested next message,
// then it exits (one to five seconds). Nothing is at work then, so the message box is ready as
// soon as the reply ends (S.settling) and does not look busy. A message sent in that moment asks
// the back end to end the turn now, waits for that, and goes out as an ordinary message.
function settle(runId) {
  if (S.runId !== runId || !S.afterResult || S.bgCount > 0 || S.bg.size || S.settling) return;
  S.settling = true; document.body.classList.remove('busy'); hideWorking(); validateSend(); renderQueue();
}
// The reply goes on after all (a background task reported back, a queued message went in).
function unsettle() {
  if (!S.settling) return;
  S.settling = false; settled(false);
  if (S.runId) { document.body.classList.add('busy'); validateSend(); }
}
function settled(ended) { const l = S.settleWait || []; S.settleWait = []; for (const f of l) f(ended); }
/** The settling turn's end: true when it has ended, false when its reply went on or it took too long. */
function endSettling() {
  const runId = S.runId;
  return new Promise(resolve => {
    let done = false; const fin = v => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
    const t = setTimeout(() => fin(false), 8000);
    (S.settleWait = S.settleWait || []).push(fin);
    postJSON(`/api/run/${runId}/settle`, {}).catch(() => {});
  });
}
function setBusy(b) {
  document.body.classList.toggle('busy', b);
  clearInterval(S.timer);
  if (b) { resetTokens(); S.startedAt = Date.now(); S.verb = spinnerVerb(); S.work = 'Thinking'; S.timer = setInterval(renderWork, 1000); }
  else hideWorking();
  updateCache(); validateSend(); renderQueue();
}
// The browser pane shows the tabs of the chat that is open (not in a split view's inner panes,
// which share the window's one pane).
function browserScope(id, from) { if (!SPLIT && window.Panes && Panes.browser.scope) Panes.browser.scope(id, from); if (!SPLIT && window.Panes && Panes.dock.scope) Panes.dock.scope(id, from); }
function closeStream() { if (S.es) { S.es.close(); S.es = null; } S.runId = null; S.turnRuns = new Map(); S.bg = new Map(); S.tasks.clear(); renderTasks(); S.pushing = []; }
// The running turn takes the mode the chat shows (S.runMode: what its CLI last reported).
function syncRunMode(runId) {
  const want = curPerm();
  if (!S.current || !want || !S.runMode || S.runMode === want || S.modeSynced === runId + want) return;
  S.modeSynced = runId + want;
  postJSON(`/api/run/${runId}/mode`, { mode: want }).catch(() => {});
}
function attachRun(runId, fromHistory) {
  closeStream(); setSuggestion(null);
  S.runId = runId; S.replaying = !!fromHistory; S.live = null; S.settling = false; settled(false); S.perms = new Map(); S.streamTools = []; S.cardWait = []; S.runMode = null;
  S.bg = new Map(); S.bgCount = 0; S.sleeps = new Map(); S.turnRuns = new Map(); S.turnAt = 0; S.waiting = null; S.afterResult = false; clearTimeout(S.waitTimer);
  setBusy(true); S.verb = spinnerVerb(runId); S.phased = false; S.lastAt = 0; S.mainDone = false; S.pushing = []; showWorking();
  const es = openStream('/api/run/' + runId); S.es = es;
  // In a replay: an event from before the part of the chat that is drawn (a long turn reaches back
  // past it). Drawn here it would land below the newest messages; it comes with the older history.
  const above = ev => S.replaying && S.tailAt > 0 && ev.at > 0 && ev.at < S.tailAt;
  es.onmessage = e => {
    const ev = JSON.parse(e.data);
    if (ev.at) S.lastAt = ev.at;
    switch (ev.type) {
      // The run's earlier events are through: the timer counts from when the run (or the part
      // of it after a wait) really started, not from when this page opened it.
      case 'replayed': { bootMark('replayed'); syncRunMode(runId); S.replaying = false; surfaceCards(); const w = $('#working'); if (w && w !== thread().lastElementChild) thread().appendChild(w); } renderQueue(); if (!S.phased && ev.startedAt) S.startedAt = ev.startedAt; if (S.waiting) showWaiting(); else renderWork(); renderTasks(); settle(runId); scrollDown(); return;
      case 'init':
        S.runModel = ev.model; S.replyModel = null; if (ev.permissionMode) S.runMode = ev.permissionMode;
        // A turn Prompter started by itself (a queued message, a wake-up) may run in another mode
        // than the chat shows: it takes the chat's, so a chat on Bypass does not ask.
        if (!S.replaying) syncRunMode(runId);
        if (!S.current && ev.sessionId && S.pendingRows.has(runId)) S.pendingRows.get(runId).id = ev.sessionId;
        if (!S.current && ev.sessionId) { browserScope(ev.sessionId, 'run:' + runId); browserScope(ev.sessionId, ''); S.pendingProv = provId(); S.current = ev.sessionId; S.cwd = ev.cwd; CFG.lastSession = ev.sessionId; stashRunOpts(); saveCfg(); splitNotify(); loadSessions(); syncPills(); flushEarlyQueue(); window.dispatchEvent(new CustomEvent('prompter-session', { detail: 'started' })); }
        return;
      case 'delta': endWaiting(); if (S.suggest) setSuggestion(null); onDelta(ev); return;
      case 'suggestion': if (S.current) setSuggestion(ev.text); return;
      case 'title': if (!S.replaying) loadSessions(); return; // a new session's name (runs.js earlyTitle)
      case 'task': onTask(ev); return;
      case 'tooloutput': showLiveOutput(ev); return;
      case 'bgtasks': S.bgCount = ev.count; if (ev.count > 0) unsettle(); if (!S.replaying && S.afterResult && !S.waiting && ev.count > 0) showWaiting(); return;
      case 'pushing': {
        // The back end can send a queued message into the reply by itself (the agent only waits for
        // its background agents): it is out of the queue then, so its Queued row goes too.
        S.pushing.push({ text: ev.text, now: ev.now });
        if (S.replaying) return;
        const qi = S.queueItems.findIndex(q => q.text === ev.text);
        if (qi >= 0) S.queueItems.splice(qi, 1);
        renderQueue(); loadQueue(); return; }
      case 'unpushed': { // taken back before the agent took it up (unpush)
        const i = S.pushing.findIndex(p => p.text === ev.text);
        if (i >= 0) { S.pushing.splice(i, 1); if (!S.replaying) renderQueue(); }
        return; }
      case 'sub': if (!above(ev)) addSubagentMessage(ev); return;
      case 'divider': case 'compact': if (!S.replaying) addMessage(ev); return;
      case 'note': {
        const had = S.fallback; trackFallback(ev);
        if (S.fallback !== had) {
          const known = had && sameModel(had.to, S.fallback.to); // its first reply already showed the switch
          if (!known && CFG.fbBack && S.current) { delete CFG.fbBack[S.current]; saveCfg(); }
          syncPills(); if (menuOpen('modelMenu')) RENDER.modelMenu(true);
          if (!S.replaying && !known) toast(`Safeguards stopped the reply: this chat runs on ${exactModel(S.fallback.to)} now`);
        }
        if (!S.replaying) addNote(ev);
        return; }
      // A run's provider's figures: live for the open chat's provider, the others through /api/usage.
      case 'ratelimit': if (!ev.provider || ev.provider === provId()) { S.limits = ev.info; renderLimits(); } else loadUsage(); return;
      case 'permission': { const w = $('#working'); addPermission(ev, runId); if (w && !S.replaying) thread().appendChild(w); return; }
      case 'permission_result': settlePermission(ev); return;
      case 'permission_hold': S.perms.get(ev.id)?.el.querySelector('.permauto')?.remove(); return;
      case 'assistant': case 'user': {
        if (ev.pushed) { // taken up: from on its way to a message in the chat
          const c = ev.message?.content, text = typeof c === 'string' ? c : (c || []).map(b => (b.type === 'text' ? b.text : '')).join('');
          const i = S.pushing.findIndex(p => p.text === text);
          if (i >= 0) { S.pushing.splice(i, 1); if (!S.replaying) renderQueue(); }
        }
        if (ev.type === 'assistant') trackReplyModel(ev);
        trackBackground(ev); endWaiting(ev); const w = $('#working'); noteStreamTools(ev); if (!above(ev)) addMessage(ev); placeWaiting();
        // A replay is hundreds of these at once: the status line and the scroll position are set
        // once, when it is through ('replayed'), not after each (a layout every time).
        if (!S.replaying) { if (w) thread().appendChild(w); scrollDown(); }
        return; }
      case 'result': {
        const empty = above(ev) ? false : closeAssistant() === false; hideWorking();
        // The run normally ends right after its result. If it does not, the agent is waiting for
        // background work: say so (in a replay, once the replay is through).
        S.afterResult = !ev.isError;
        if (!ev.isError) { if (S.replaying) S.waiting = ev.at || Date.now(); else { clearTimeout(S.waitTimer); S.waitTimer = setTimeout(() => { if (S.runId === runId) showWaiting(); }, 1200); settle(runId); } }
        if (S.replaying) return;
        // The on-device model's suggested next message, at once, unless the provider's own may still come (then at the turn's end, if it did not).
        if (!ev.isError && S.current && window.OnDeviceUI) OnDeviceUI.afterReply(S.current, { afterResult: true });
        if (ev.isError && (ev.interrupted || S.stopIntent)) {
          // Stopped on purpose (Stop, Ctrl+C, Send now): a quiet line, not an error.
          const why = S.stopIntent === 'sendnow' ? 'Stopped to send your queued message' : 'Stopped';
          stoppedLine(why);
        } else if (ev.isError) { thread().insertAdjacentHTML('beforeend', errBoxHtml(ev.result || ev.subtype || 'Error')); checkModelError(ev.result); }
        if (!empty) { const b = lastBubble(); if (b && ev.durationMs) b.dataset.dur = ev.durationMs; setTurnMeta(b ? turnFootHtml(b) : esc(exactModel(S.runModel))); }
        scrollDown(); return;
      }
      case 'error': if (S.stopIntent) return; thread().insertAdjacentHTML('beforeend', errBoxHtml(ev.text)); scrollDown(); checkModelError(ev.text); return;
      case 'end':
        es.close(); S.es = null; S.runId = null; S.replaying = false; S.live = null; S.settling = false;
        S.stopIntent = null; S.waiting = null; S.afterResult = false; clearTimeout(S.waitTimer); S.bg = new Map(); S.sleeps = new Map(); S.turnRuns = new Map(); S.tasks.clear(); renderTasks(); S.pushing = []; renderQueue();
        $$('#thread .pending').forEach(p => p.remove()); $$('#thread .caret').forEach(c => c.classList.remove('caret'));
        setBusy(false); closeAssistant();
        if (ev.sessionId) { if (S.current !== ev.sessionId) browserScope(ev.sessionId, S.current || ''); S.current = ev.sessionId; }
        afterTurn();
        settled(!ev.next);
        // The back end started this session's next queued message: follow it here.
        if (ev.next && ev.sessionId && S.current === ev.sessionId) followRun(ev.next);
        else loadQueue();
        // No suggested next message from the provider: the on-device model's, when it is on (ondevice.js).
        if (!ev.next && !ev.interrupted && ev.code === 0 && ev.sessionId && window.OnDeviceUI) OnDeviceUI.afterReply(ev.sessionId);
        if (document.hidden) { try { if (Notification.permission === 'granted') new Notification('Prompter', { body: 'Reply finished: ' + (S.meta?.title || 'session'), icon: '/icon.svg' }); } catch {} }
        return;
    }
  };
  es.onerror = () => { if (S.es === es && es.readyState === openStream.CLOSED) { S.es = null; S.runId = null; setBusy(false); } };
}
// ---------- a sent message shows in the sidebar at once ----------
// The list comes from the server (/api/sessions) every 5 s and when a turn ends, so a message sent
// to a chat showed there only at the next poll, and a new chat only once its transcript existed.
// Now the sidebar changes as the message goes out: the chat moves to the top as working, and a new
// chat has a row of its own (S.pendingRows, id "pending:<runId>" until its session id is known)
// until the server's list has it.
S.pendingRows = new Map();
function showSent(runId, text) {
  const now = Date.now();
  if (S.current) {
    const s = (S.sessions || []).find(x => x.id === S.current);
    if (s) { s.running = runId; s.mtime = now; }
  } else {
    const title = String(text).split('\n').find(l => l.trim())?.trim().slice(0, 80) || 'New chat';
    S.pendingRows.set(runId, { id: 'pending:' + runId, title, cwd: CFG.newCwd === NOFOLDER ? '' : CFG.newCwd, provider: provId(), mtime: now, running: runId, at: now });
  }
  mergePending();
  if (!S.renaming && !S.drag) renderList();
  loadSessions();
}
function mergePending() {
  if (!S.pendingRows) return;
  for (const [k, p] of S.pendingRows) {
    // The server lists it now (by its session id), or it never got one: drop the stand-in.
    // By its run as well: leaving the new chat before its first event came (another chat opened)
    // means the stand-in never learns its session id, and the chat was listed twice for two minutes.
    if (Date.now() - p.at > 120000 || S.sessions.some(x => !x.stand && (x.running === k || (!p.id.startsWith('pending:') && x.id === p.id)))) { S.pendingRows.delete(k); S.sessions = S.sessions.filter(x => !(x.stand && x.running === k)); continue; }
    if (!S.sessions.some(x => x.id === p.id)) S.sessions.unshift({ ...p, stand: true });
  }
}
async function afterTurn() {
  await loadSessions();
  const m = S.sessions.find(x => x.id === S.current);
  if (m) { S.meta = m; S.cwd = m.cwd; document.title = `${m.title} ${GL.dot} Prompter`; }
  if (m && m.contextTokens && !S.ctx?.context) setCtx({ tokens: m.contextTokens, max: m.contextWindow || undefined });
  markSeen(S.current);
  adoptSessionModel();
  loadPrintCmds(); loadLimits(); updateCache(); syncPills();
  setTimeout(() => loadContext(S.current, true), 300);
  const id = S.current; // a late answer must not land on a session opened meanwhile
  if (id) getJSON(`/api/session/${id}/cost`).then(c => { if (S.current !== id) return; S.cost = c; S.costMap = c?.perReply || S.costMap; renderCost(); refreshTurnFoot(); }).catch(() => {});
}
// A failed reply's box. "You've hit your Fable limit ...": buttons that continue the chat on the
// newest model of each other family (default first), and one for the full model menu.
function errBoxHtml(text) {
  const t = String(text || ''), hit = /hit your ([A-Za-z][\w.-]*(?: [\w.-]+)?) limit/i.exec(t);
  let btns = '';
  if (hit) {
    // Fable and Mythos are one model under two names: a limit on either covers both.
    const name = hit[1].toLowerCase(), fams = /^(fable|mythos)/.test(name) ? ['fable', 'mythos'] : [name.split(' ')[0]];
    const limited = m => fams.includes(m.family) || m.label.toLowerCase().startsWith(name);
    const ok = allModels().filter(m => !limited(m) && !(m.status && m.status.ok === false));
    const def = findModel(defaultModelId()), picks = [];
    for (const m of [def, ...ok.filter(m => CFG.favModels.includes(m.id)), ...ok.filter(m => m.latest)]) if (m && !limited(m) && !picks.includes(m) && picks.length < 3) picks.push(m);
    btns = `<div class="errbtns">${picks.map(m => `<button class="pill" data-limitgo="${esc(m.id)}">Continue on ${esc(m.label)}</button>`).join('')}<button class="pill" data-limitmenu>Other model</button></div>`;
  }
  return `<div class="errbox${hit ? ' limit' : ''}">${esc(t)}${btns}</div>`;
}
$('#thread').addEventListener('click', e => {
  if (e.target.closest('[data-limitmenu]')) { e.stopPropagation(); toggleMenu('modelMenu', true); return; }
  const b = e.target.closest('[data-limitgo]'); if (!b) return;
  CFG.model = b.dataset.limitgo; CFG.customModel = ''; fitOptsToModel(); saveCfg(); syncPills(); updateCache();
  b.closest('.errbtns')?.remove();
  if (S.runId) enqueue('continue'); else dispatch('continue');
});
// If a reply fails because the model isn't available, remember it so the next reply falls back.
async function checkModelError(text) {
  const t = String(text || '');
  if (!S.lastRequested || !/model/i.test(t) || !/not (available|found|supported|allowed)|unavailable|does not exist|no access|access to|invalid model|not enabled/i.test(t)) return;
  try { await postJSON(pq('/api/models/mark'), { id: S.lastRequested, error: t.slice(0, 200) }); } catch { return; }
  await loadModels();
  const e = effectiveModel();
  if (e.fellBack) toast(`${prettyModel(e.pref)} isn't available; next reply uses ${prettyModel(e.use)}`);
}
// False where Enter does something else in the message box than send: it continues a list, picks
// from the "/" or "@" list, or turns a backslash into a new line. Mirrors the keydown handler.
const LIST_RE = new RegExp(`^(\\s*)(?:(\\d{1,4})([.)])|([a-zA-Z])([.)])|([-*${GL.bullet}]))(\\s+)`);
function enterSends() {
  const inp = $('#input'), v = inp.value, a = inp.selectionStart;
  if (a !== inp.selectionEnd) return true;
  if (a > 0 && v[a - 1] === '\\') return false;
  if ($('#atMenu').classList.contains('on') && S.at.token && S.at.items.length) return false;
  if ($('#slash').classList.contains('on')) { const it = S.slash.items[S.slash.sel]; if (!it || v.trim() !== '/' + it.name) return false; }
  const ls = v.lastIndexOf('\n', a - 1) + 1, le = v.indexOf('\n', a);
  return !LIST_RE.test(v.slice(ls, le < 0 ? v.length : le));
}
function validateSend() {
  const b = $('#sendBtn');
  b.disabled = window.Dictation?.busy() || !$('#input').value.trim() || (!S.current && !CFG.newCwd) || ATT.list.some(a => !a.path);
  const held = !b.disabled && !enterSends();
  b.classList.toggle('noenter', held);
  b.title = held ? 'Enter does not send here. Click to send'
    : S.runId && !S.settling ? 'Queue: sends when the agent\'s reply ends, also while its background agents still run (Enter). Ctrl+X sends now, Ctrl+X then F sends faster' : 'Send (Enter)';
}
// mode: how a message typed while a reply runs goes out (sendNow), else it is queued.
async function send(mode = null) {
  if (window.Dictation?.busy()) return;
  if (ATT.list.some(a => !a.path)) { toast('Still adding attachments...'); return; }
  // A queued message looked at with Up is still in the queue: Enter must not queue it twice.
  const text = withAttachments($('#input').value);
  if (!text.trim()) return;
  // Slash commands Prompter runs itself (or in a terminal) go at once, also while a reply runs.
  const routed = /^\s*\//.test(text) && !ATT.list.length ? routeToTerminal(text) : false;
  if (routed === 'busy') { toast('That command changes the conversation: send it when the reply has ended'); return; }
  if (routed) { remember(text); S.hist = null; $('#input').value = ''; autosize(); validateSend(); dropDraft(); return; }
  if (!S.current && !CFG.newCwd) { toggleMenu('folderMenu', true); return; }
  // The reply has ended and its turn is about to (settle): sent as usual once it has, below.
  const ending = S.runId && S.settling && !S.queueItems.length && !mode ? endSettling() : null;
  // While a reply is running, the message waits in the queue and goes out when the turn ends.
  if (S.runId && !ending) {
    remember(text); S.hist = null; S.cleared = null; S.lastTyped = { text: '', att: [] };
    $('#input').value = ''; clearAttachments(); autosize(); validateSend(); dropDraft();
    enqueue(text, typeof mode === 'string' ? mode : null);
    return;
  }
  if (S.current && !confirmSend()) return;
  // The back end answers a send only after the repositories are synced (usually done already:
  // typing started it, warmSync). The message shows at once and the box is free again; a second
  // Enter meanwhile would start the same message again, in a new session of its own.
  if (S.dispatching) { toast('Still sending: syncing the repositories first'); return; }
  S.dispatching = true;
  const box = $('#input'), raw = box.value, att = ATT.list.slice(), sid = S.current, fresh = !sid;
  remember(text); S.hist = null; S.cleared = null; S.lastTyped = { text: '', att: [] };
  box.value = ''; ATT.list = []; renderAttachments(); autosize(); validateSend();
  if (fresh) { document.body.classList.remove('home'); thread().innerHTML = ''; }
  closeAssistant();
  const ub = userBubble(text), note = document.createElement('div');
  const early = ub instanceof Element ? ub : document.createElement('div');
  if (early !== ub) early.append(ub);
  early.classList.add('sending');
  note.className = 'working'; note.id = 'sending'; note.innerHTML = `${icon('spark')}<span>${S.prefs?.syncUpstream === false ? 'Sending' : 'Syncing the repositories'}${GL.hdots}</span>`;
  thread().append(early, note); scrollDown(true);
  // The turn did not end after all (its reply went on): the message waits in the queue like any other.
  if (ending && !(await ending) && S.current === sid) { S.dispatching = false; note.remove(); early.remove(); for (const a of att) if (a.url) URL.revokeObjectURL(a.url); dropDraft(); enqueue(text, null); return; }
  let sent; try { sent = await dispatch(text, { early, sid }); } finally { S.dispatching = false; note.remove(); }
  if (sent) { for (const a of att) if (a.url) URL.revokeObjectURL(a.url); dropDraft(); return; }
  // Refused: the message goes back in the box (unless something new was typed there) and off the chat.
  early.remove();
  if (S.current === sid && fresh && !thread().children.length) document.body.classList.add('home');
  if (S.current === sid && !box.value && !ATT.list.length) { box.value = raw; ATT.list = att; renderAttachments(); autosize(); validateSend(); }
}
// Start a turn with this text; false if the back end refused it (the text stays where it was).
// early: the message's bubble, already shown by send(); sid: the chat it was sent from.
async function dispatch(text, { early = null, sid = S.current } = {}) {
  const body = { text, ...settingsBody() };
  if (sid) { body.sessionId = sid; body.cwd = S.cwd; } else body.cwd = CFG.newCwd;
  try { if (Notification.permission === 'default') Notification.requestPermission(); } catch {}
  let data;
  try { data = await postJSON('/api/send', body); } catch (e) { toast(e.message); return false; }
  // Another chat was opened while the repositories synced: the turn runs there, this view stays.
  if (S.current !== sid) { early?.remove(); if (data.runId && !sid) S.pendingRows.set(data.runId, { id: 'pending:' + data.runId, title: String(text).split('\n').find(l => l.trim())?.trim().slice(0, 80) || 'New chat', cwd: body.cwd === NOFOLDER ? '' : body.cwd, provider: provId(), mtime: Date.now(), running: data.runId, at: Date.now() }); loadSessions(); return true; }
  // A reply of this session was still running (this window had lost track of it): the back end
  // queued the message for it. Follow that reply; the message shows in the queue, or as a new
  // turn when it went out at once.
  if (!data.args && S.current && body.sessionId === S.current && (data.running || data.started)) {
    early?.remove();
    CFG.sentModel = pickedModelId(); saveCfg();
    if (data.started) followRun(data.started);
    else openSession(S.current); // redrawn with that reply attached, and the queue loaded
    return true;
  }
  S.lastArgs = data.args;
  S.lastRequested = body.model || S.models?.settingsModel || null;
  CFG.sentModel = pickedModelId(); saveCfg();
  if (S.current) { CFG.instrApplied[S.current] = curInstr(); saveCfg(); }
  if (!S.current) document.body.classList.remove('home');
  const bubble = userBubble((data.sync || '') + text);
  if (early?.isConnected) early.replaceWith(bubble);
  else { if (!S.current) thread().innerHTML = ''; closeAssistant(); thread().appendChild(bubble); }
  scrollDown(true);
  showSent(data.runId, text);
  attachRun(data.runId, false);
  return true;
}
// ---------- queued messages: typed while a reply runs, sent one per turn in order ----------
// The queue lives in the back end (src/server/queue.js), so it keeps going when another chat is
// open. A message typed before a new session has its id waits here until the id arrives.
// S.pushing: messages sent into the running reply that the agent has not taken up yet.
S.queueItems = []; S.earlyQueue = []; S.pushing = [];
async function enqueue(text, mode = null) {
  const body = { text, ...settingsBody(), cwd: S.cwd };
  if (!S.current) { S.earlyQueue.push(body); renderQueue(); return; }
  const sid = S.current;
  try {
    let r = await postJSON(`/api/queue/${sid}`, body);
    if (S.current === sid) { CFG.sentModel = pickedModelId(); saveCfg(); }
    if (S.current !== sid) return;
    S.queueItems = r.items;
    if (r.started) { followRun(r.started); return; }
    renderQueue();
    // Send now / Send faster: queued first, then sent ahead (sendQueued). Not when the back end
    // already sent it into a reply that only waits for background work (no r.queued).
    if (mode && r.queued) await sendQueued(r.queued, mode);
  } catch (e) { toast(e.message); $('#input').value ||= text; autosize(); validateSend(); }
}
// Send a queued message ahead of the queue: 'now', 'faster' or 'stop' (SEND_TIPS). The back
// end sends it into the running reply when that reply can take it; else it stays queued (only
// 'stop' ends the reply). 'stop' with no id is for the messages already
// on their way: the reply is stopped and they go out next.
async function sendQueued(id, mode) {
  const sid = S.current; if (!sid) return;
  const hadRun = !!S.runId;
  if (hadRun && mode === 'stop') S.stopIntent = 'sendnow';
  try {
    const r = await postJSON(`/api/queue/${sid}/now`, { id, mode });
    if (S.current !== sid) return;
    if (!r.stopping && S.stopIntent === 'sendnow') S.stopIntent = null; // nothing was stopped
    S.queueItems = r.items;
    if (r.started) { followRun(r.started); return; }
    renderQueue();
    if (r.stopping) toast('Sending now');
    else if (r.kept) toast('This reply cannot take messages while it runs: the message stays queued');
  } catch (err) { if (S.stopIntent === 'sendnow') S.stopIntent = null; toast(err.message); }
}
// Send into the running reply (Ctrl+X with nothing selected; Ctrl+X, then F for Send faster):
// what's typed, or with an empty box the next queued message.
function sendNow(mode = 'now') {
  if (window.Dictation?.busy()) return;
  if (!$('#input').value.trim() && !ATT.list.length) {
    const q = (S.queueItems || [])[0];
    if (q && S.current) sendQueued(q.id, mode);
    return;
  }
  if (!S.runId || /^\s*\//.test($('#input').value)) { send(mode); return; }
  if (ATT.list.some(a => !a.path)) { toast('Still adding attachments...'); return; }
  const text = withAttachments($('#input').value);
  if (!text.trim()) return;
  remember(text); S.hist = null; S.cleared = null; S.lastTyped = { text: '', att: [] };
  $('#input').value = ''; clearAttachments(); autosize(); validateSend(); dropDraft();
  enqueue(text, mode);
}
function flushEarlyQueue() {
  const early = S.earlyQueue; S.earlyQueue = [];
  for (const b of early) enqueue(b.text);
}
// ---------- wake-ups ----------
// What the session's agent asked to be woken for (the built-in tools wake_after and
// wake_when_done; src/server/wakes.js): a line each above the message box, with how long is left
// or how long the command has run, and Cancel. When one fires, its message arrives like a queued one.
S.wakes = [];
const span = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`; };
const clockTime = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function renderWakes() {
  const row = $('#wakeRow'); if (!row) return;
  // What a session waits for is shown in that session only: never on the new session page.
  if (!S.current && S.wakes.length) S.wakes = [];
  row.classList.toggle('on', S.wakes.length > 0);
  const now = Date.now();
  row.innerHTML = S.wakes.map(w => {
    const chips = runChip(PWait.ghRun(w.command || w.reason), (w.startedAt || w.at || Date.now()) - 600000), many = chips.split('data-ghrun=').length > 2;
    const detail = w.kind === 'timer' ? `wakes at ${clockTime(w.due)} ${GL.dot} in ${span(w.due - now)}` : w.kind === 'terminal' ? `running in the terminal for ${span(now - w.startedAt)}` : `running for ${span(now - w.startedAt)} ${GL.dot} checks in every ${span(w.checkInMs || 60000)} ${GL.dot} gives up at ${clockTime(w.timeoutAt)}`;
    return `<div class="witem${many ? ' multi' : ''}" data-w="${esc(w.id)}">${w.kind === 'timer' ? icon('clock', 'i wic') : spinHtml()}<span class="wt"><b>Waiting:</b> ${esc(w.reason)}</span><span class="wd" title="${esc(w.command || '')}">${w.command ? `<code>${esc(w.command.split('\n')[0].slice(0, 60))}</code> ${GL.dot} ` : ''}${esc(detail)}</span>${many ? '' : chips}<button class="qb" data-wcancel="1" title="Cancel: the session is not woken for this">${icon('x')}</button>${many ? `<div class="wruns">${chips}</div>` : ''}</div>`;
  }).join('');
}
async function loadWakes() {
  const sid = S.current;
  if (!sid) { S.wakes = []; renderWakes(); return; }
  try { const r = await getJSON(`/api/wakes?session=${encodeURIComponent(sid)}`); if (S.current === sid) { S.wakes = r.wakes; renderWakes(); } } catch {}
}
$('#wakeRow')?.addEventListener('click', async e => {
  const b = e.target.closest('[data-wcancel]'); if (!b) return;
  try { await postJSON(`/api/wakes/${b.closest('[data-w]').dataset.w}/cancel`, {}); } catch (err) { toast(err.message); }
  loadWakes(); loadSessions();
});
setInterval(() => { if (S.wakes.length && !document.hidden) renderWakes(); }, 5000);
// A wake-up was set, fired or cancelled somewhere (the built-in MCP server's UI event; panes.js).
window.onWakeEvent = m => {
  loadSessions();
  if (!S.current || (m.sessionId && m.sessionId !== S.current)) return;
  loadWakes();
  // It fired while this session was idle: the back end started the turn, show it.
  if (m.delivered) { if (m.started && !S.runId) followRun(m.started); else loadQueue(); }
};
async function loadQueue() {
  const sid = S.current;
  loadWakes();
  if (!sid) { S.queueItems = []; renderQueue(); return; }
  try { const r = await getJSON(`/api/queue/${sid}`); if (S.current === sid) { S.queueItems = r.items; renderQueue(); } } catch {}
}
// A turn the back end started for this session (queued message): show it and stream it.
function followRun(started) {
  closeAssistant(); thread().appendChild(userBubble((started.sync || '') + started.text)); scrollDown(true);
  attachRun(started.runId, false);
  loadQueue();
}
// The hint in the empty message box. A narrow box (`.box.narrow`, set by its ResizeObserver) has
// room for the name only: the hints would wrap or be cut off.
function setPlaceholder() {
  const name = `Message ${PROV().assistantName}...`;
  const base = name + '  ( / for commands )';
  const sug = suggestion();
  const busy = (S.queueItems || []).length || (S.pushing || []).length;
  $('#input').placeholder = sug ? `${sug}   ${GL.dot}  Tab to use` : $('#composer .box').classList.contains('narrow') ? name : busy ? `${GL.up} edit the queued message  ${GL.dot}  ` + base : `${GL.up} prompt history  ${GL.dot}  ` + base;
  $('#input').classList.toggle('suggesting', !!sug);
}
function renderQueue() {
  const row = $('#queueRow');
  setPlaceholder();
  const mine = [...S.pushing.map((p, i) => ({ id: 'p' + i, text: p.text, pushing: p.now ? 'now' : 'faster' })), ...S.queueItems.map(q => ({ id: q.id, text: q.text })), ...S.earlyQueue.map((b, i) => ({ id: 'e' + i, text: b.text, early: true }))];
  // A message for an agent shows in that agent's row while the agent has one; here it says who it is for.
  row.innerHTML = mine.map(q => {
    const am = agentMsg(q.text);
    if (am && S.tasks.has(am.id)) return '';
    if (am) return queueItemHtml(q, `<small class="toagent">To agent: ${esc(am.title)}</small>${esc(am.text)}`);
    const { body, files } = splitAttachments(q.text);
    return queueItemHtml(q, esc(body.trim()), files.length ? `<div class="qf">${files.map(f => `<span>${icon(attIcon(f.kind))}${esc(f.label)}</span>`).join('')}</div>` : '');
  }).join('');
  row.classList.toggle('on', !!row.firstElementChild);
  if (S.tasks.size) renderTasks();
}
$('#queueRow').addEventListener('click', e => queueAct(e));
async function queueAct(e) {
  const b = e.target.closest('[data-qa]'); if (!b || !S.current) return;
  // A double click acts once: after Send now the row is redrawn with Stop and send (or the next
  // message's buttons) under the pointer, and the second click stopped the reply.
  const sends = /^(now|faster|stop)$/.test(b.dataset.qa);
  if (e.detail > 1 || (sends && Date.now() - (S.queueSentAt || 0) < 600)) return;
  if (sends) S.queueSentAt = Date.now();
  if (b.dataset.qa === 'stop') { sendQueued(null, 'stop'); return; } // a message on its way has no queue id
  const prow = b.closest('.qitem.pushing');
  if (prow) {
    const p = S.pushing[Number(String(prow.dataset.p).slice(1))];
    if (p) unpush(p.text, b.dataset.qa, b.dataset.qa === 'edit' ? b.closest('.arun')?.querySelector('.amsg input') : null);
    return;
  }
  const id = Number(b.closest('[data-q]').dataset.q), sid = S.current;
  try {
    // Taken back from an agent's row: what you wrote goes back into that row's field.
    const field = b.dataset.qa === 'edit' && b.closest('.arun')?.querySelector('.amsg input');
    if (field) {
      const r = await postJSON(`/api/queue/${sid}/remove`, { id });
      if (S.current !== sid) return;
      S.queueItems = r.items; renderQueue();
      if (!r.item) { toast('That message was already sent'); return; }
      field.value = agentMsg(r.item.text)?.text || ''; field.focus();
      return;
    }
    if (b.dataset.qa === 'edit') { unqueue(id); return; }
    if (b.dataset.qa === 'del') {
      const r = await postJSON(`/api/queue/${sid}/remove`, { id });
      if (S.current !== sid) return;
      S.queueItems = r.items;
      if (r.item) dropped(id, r.item.text);
      renderQueue();
      return;
    }
    if (b.dataset.qa === 'now' || b.dataset.qa === 'faster') await sendQueued(id, b.dataset.qa);
  } catch (err) { toast(err.message); }
}
// Put a message (with its <attachments> block) back into the composer as text plus chips.
function loadComposer(text) {
  clearAttachments();
  const { body, files } = splitAttachments(text || '');
  ATT.list = files.map(f => ({ kind: f.kind, label: f.label, name: f.name, path: f.path, url: null }));
  const inp = $('#input'); inp.value = body; renderAttachments(); autosize(); validateSend();
  inp.setSelectionRange(inp.value.length, inp.value.length);
}

// ---------- drafts: what's typed (and attached) in each session, kept across switches and restarts
const DRAFT_KEY = 'prompter.drafts';
const draftKey = () => S.current || (SPLIT ? '__new:split' : '__new');
let draftTimer = null;
// Nothing is saved before the box was filled from storage once: at startup it is still empty, and
// saving that (opening the first chat does, like every change of chat) would wipe the draft of the
// new-session screen.
let draftReady = false;
function saveDraftSoon() { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 250); }
function saveDraft() {
  clearTimeout(draftTimer);
  if (!draftReady) return;
  const original = window.Dictation?.draft();
  const all = store.get(DRAFT_KEY, {}), k = draftKey(), text = original?.value ?? $('#input').value;
  const att = ATT.list.filter(a => a.path).map(a => ({ kind: a.kind, label: a.label, name: a.name, path: a.path }));
  const inp = $('#input');
  // The caret (or selection) and the scroll position come back with the text.
  if (!text.trim() && !att.length) delete all[k]; else all[k] = { text, att, at: Date.now(), sel: original ? [original.start, original.end, original.scroll] : [inp.selectionStart, inp.selectionEnd, inp.scrollTop] };
  // Old drafts go after 30 days.
  for (const [key, d] of Object.entries(all)) if (!d || Date.now() - (d.at || 0) > 30 * 864e5) delete all[key];
  store.set(DRAFT_KEY, all);
}
function restoreDraft() {
  window.Dictation?.cancel();
  clearTimeout(draftTimer); draftReady = true;
  const d = store.get(DRAFT_KEY, {})[draftKey()];
  clearAttachments();
  $('#input').value = d ? d.text || '' : '';
  if (d && Array.isArray(d.att)) ATT.list = d.att.map(a => ({ ...a, url: null }));
  renderAttachments(); autosize(); validateSend();
  const inp = $('#input'), n = inp.value.length, sel = d && Array.isArray(d.sel) ? d.sel : null;
  const at = i => Math.max(0, Math.min(n, Number.isInteger(i) ? i : n));
  const a = at(sel ? sel[0] : n), b = Math.max(a, at(sel ? sel[1] : n));
  const top = sel ? Number(sel[2]) || 0 : inp.scrollHeight; // no caret kept: the end of the text
  const place = () => { if (inp.value.length !== n) return; inp.setSelectionRange(a, b); inp.scrollTop = top; };
  place(); requestAnimationFrame(place); // again once the box has its height
}
function dropDraft() { const all = store.get(DRAFT_KEY, {}); delete all[draftKey()]; store.set(DRAFT_KEY, all); }
window.addEventListener('beforeunload', () => saveDraft());

// ---------- taking a queued message back ----------
// The Edit button, or Up in an empty box (the newest one), takes a queued message out of the queue
// and puts it back in the box as an ordinary unsent message; nothing is sent until Enter.
async function unqueue(id) {
  const sid = S.current; if (!sid) return;
  try {
    const r = await postJSON(`/api/queue/${sid}/remove`, { id });
    if (S.current !== sid) return;
    S.queueItems = r.items; renderQueue();
    if (!r.item) { toast('That message was already sent'); return; }
    takeBack(r.item.text);
  } catch (err) { toast(err.message); }
}
// Into the box, after what is already typed there.
function takeBack(text) {
  const inp = $('#input'), had = inp.value.trim() ? inp.value : '';
  const keep = ATT.list.slice();
  loadComposer(text);
  if (had) { inp.value = had + '\n\n' + inp.value; ATT.list = [...keep, ...ATT.list]; renderAttachments(); autosize(); validateSend(); }
  saveDraft(); inp.focus();
}
// The same for a message on its way into the running reply (Sending now / at the next step), as
// long as the agent has not taken it up: 'edit' takes it back into the box (or an agent row's
// field), 'del' cancels it.
async function unpush(text, how, field = null) {
  const sid = S.current; if (!sid) return;
  try {
    const r = await postJSON(`/api/queue/${sid}/retract`, { text });
    if (S.current !== sid) return;
    S.queueItems = r.items;
    if (!r.item) { renderQueue(); toast('That message was already sent'); return; }
    // Its row goes with the turn's 'unpushed' event; without a stream, here.
    if (!S.es) { const i = S.pushing.findIndex(p => p.text === text); if (i >= 0) S.pushing.splice(i, 1); }
    renderQueue();
    if (field) { field.value = agentMsg(text)?.text || ''; field.focus(); }
    else if (how === 'edit') takeBack(text);
    else dropped(null, text);
  } catch (err) { toast(err.message); }
}
// A message removed from the queue was never sent, so nothing else holds its text: Up finds it
// again in this chat, and with an empty box Down brings it straight back.
S.dropped = {};
function dropped(id, text) {
  (S.dropped[S.current] = S.dropped[S.current] || []).push(text);
  const inp = $('#input');
  if (inp.value || ATT.list.length) { toast('Removed from the queue. Up finds it again'); return; }
  const { body, files } = splitAttachments(text || '');
  S.cleared = { text: body, att: files.map(f => ({ kind: f.kind, label: f.label, name: f.name, path: f.path, url: null })) };
  toast('Removed from the queue. Down brings it back');
}
// ---------- prompt history (Up/Down) and restoring a cleared message ----------
// In a chat, the prompts sent in that chat; in a new session, your last 100 sent prompts across
// all chats, in the order they were sent (localStorage). Up in an empty box shows the newest, Up
// again older ones; Down goes newer and, past the newest, back to the empty box. While a message
// waits in the queue, Up in an empty box is its Edit button instead (the newest one; unqueue).
// Typing in a recalled prompt makes it an ordinary message. A message removed from the queue
// stays in this list. Down in an empty box brings back what you last cleared or removed from the
// queue.
const HIST_KEY = 'prompter.history', HIST_MAX = 100;
function remember(text) {
  const t = String(text || ''); if (!t.trim()) return;
  const h = store.get(HIST_KEY, []).filter(x => x !== t);
  h.push(t); store.set(HIST_KEY, h.slice(-HIST_MAX));
}
function historyList() {
  // In a chat: only what was sent in this chat, oldest first. In a new session: every chat's.
  const sent = S.current ? $$('#thread > .msg.user').map(u => META.get(u)?.text).filter(Boolean) : store.get(HIST_KEY, []);
  const gone = S.current ? (S.dropped[S.current] || []).filter(t => !sent.includes(t)) : [];
  return [...sent, ...new Set(gone)].slice(-HIST_MAX).map(text => ({ text }));
}
function showHistory(i) {
  const h = S.hist.list, inp = $('#input');
  S.hist.i = i; S.hist.applying = true;
  loadComposer(h[i].text);
  S.hist.applying = false; S.hist.shown = inp.value; S.lastTyped = { text: inp.value, att: ATT.list.slice() };
  // Where the next press of the same key leaves the text: Up starts at its end and goes up
  // through its lines first, Down starts at its beginning and goes down through them.
  const at = S.hist.dir > 0 ? 0 : inp.value.length;
  inp.setSelectionRange(at, at);
}
// ---------- suggested next message (a provider's 'suggestion' events: capability promptSuggestions) ----------
// After a reply the CLI may suggest what you would most likely type next. It shows as the empty
// input's placeholder; Tab puts it in the input (edit it, or Enter to send). Gone once a new reply
// starts or another chat opens.
S.suggest = null;
function setSuggestion(text) {
  const t = text ? String(text).replace(/\s+/g, ' ').trim() : '';
  const next = t ? { sid: S.current, text: t } : null;
  if ((S.suggest && S.suggest.text) === (next && next.text)) return;
  S.suggest = next; renderQueue();
}
function suggestion() { return S.suggest && S.suggest.sid === S.current && !(S.queueItems || []).length && !(S.earlyQueue || []).length ? S.suggest.text : null; }
function suggestKey(e) {
  if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return false;
  const inp = $('#input'), t = suggestion();
  if (!t || inp.value || $('#slash').classList.contains('on')) return false;
  e.preventDefault();
  inp.value = t; inp.setSelectionRange(t.length, t.length);
  setSuggestion(null); autosize(); validateSend();
  return true;
}
function queueKey(e) {
  const inp = $('#input'), items = S.queueItems || [];
  const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
  if (!plain || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return false;
  const browsing = !!(S.hist && S.hist.shown === inp.value);
  // In a recalled prompt the arrows first move through its lines, as in any text: only from the
  // first line does Up show the older prompt, only from the last line Down the newer one. The
  // lines are the ones on the screen (a long line wraps), which only the box itself knows: there
  // an arrow puts the caret at the very start or end, so that is looked at once the key has acted.
  if (browsing) {
    const up = e.key === 'ArrowUp', v = inp.value, a = inp.selectionStart, b = inp.selectionEnd;
    const step = () => {
      S.hist.dir = up ? -1 : 1;
      const i = S.hist.i + (up ? -1 : 1);
      if (i < 0) return;
      if (i < S.hist.list.length) showHistory(i);
      else { S.hist = null; clearAttachments(); inp.value = ''; autosize(); validateSend(); }
    };
    if (a === b && a === (up ? 0 : v.length)) { e.preventDefault(); step(); return true; }
    // Its first (last) line as typed: the key may take the caret off the text's edge line.
    if (a === b && !(up ? v.slice(0, a) : v.slice(b)).includes('\n')) {
      setTimeout(() => { if (S.hist && S.hist.shown === inp.value && inp.value === v && inp.selectionStart === inp.selectionEnd && inp.selectionStart === (up ? 0 : v.length)) step(); }, 0);
    }
    return false;
  }
  if (e.key === 'ArrowUp') {
    if (inp.value) return false;
    // A message waits in the queue: Up takes the newest back to edit, like its Edit button. One
    // for an agent stays in that agent's row.
    const q = items.filter(x => !agentMsg(x.text)).pop();
    if (q) { e.preventDefault(); unqueue(q.id); return true; }
    // None queued, but one is on its way into the reply: taken back the same way, if not yet read.
    const p = S.pushing.filter(x => !agentMsg(x.text)).pop();
    if (p) { e.preventDefault(); unpush(p.text, 'edit'); return true; }
    const list = historyList();
    if (!list.length) { e.preventDefault(); return true; }
    S.hist = { list, i: list.length, dir: -1 };
    e.preventDefault(); showHistory(list.length - 1); return true;
  }
  // ArrowDown
  if (!inp.value && S.cleared) {
    e.preventDefault();
    const c = S.cleared; S.cleared = null;
    inp.value = c.text; ATT.list = c.att.slice(); renderAttachments(); autosize(); validateSend(); saveDraft();
    S.lastTyped = { text: inp.value, att: ATT.list.slice() };
    inp.setSelectionRange(inp.value.length, inp.value.length);
    return true;
  }
  return false;
}
// ---------- jumping to your messages ----------
// Two round buttons at the chat's lower right: up to your last message above what is on screen
// (again: the one before it), down to the next one, and past the last to the end of the chat.
// Alt+Up and Alt+Down do the same from the message box. Each shows only when there is somewhere to go.
const JUMP_Y = 52; // where a message jumped to sits below the chat's top: its scroll-margin-top in app.css
function jumpUser(dir) {
  const m = $('#msgs'), top = m.getBoundingClientRect().top, els = $$('#thread > .msg.user');
  const y = u => u.getBoundingClientRect().top - top;
  const to = dir < 0 ? els.reverse().find(u => y(u) < JUMP_Y - 10) : els.find(u => y(u) > JUMP_Y + 10);
  if (!to) { if (dir > 0) scrollDown(true); return; }
  S.stick = false;
  // Twice: messages off the screen are only measured once they come near it (content-visibility).
  to.scrollIntoView({ block: 'start' }); requestAnimationFrame(() => { to.scrollIntoView({ block: 'start' }); jumpSync(); });
}
let jumpDue = false;
function jumpSync() {
  if (jumpDue) return; jumpDue = true;
  requestAnimationFrame(() => {
    jumpDue = false;
    const m = $('#msgs'), first = $('#thread > .msg.user');
    $('#jumpUp').hidden = !first || first.getBoundingClientRect().top >= m.getBoundingClientRect().top + JUMP_Y - 10;
    $('#jumpDown').hidden = atBottom(m);
  });
}
{ const arrow = d => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
  $('#jumpUp').innerHTML = arrow('M12 19V5M6 11l6-6 6 6'); $('#jumpDown').innerHTML = arrow('M12 5v14M6 13l6 6 6-6'); }
$('#jumpUp').onclick = () => jumpUser(-1); $('#jumpDown').onclick = () => jumpUser(1);
$('#msgs').addEventListener('scroll', jumpSync, { passive: true });
new ResizeObserver(jumpSync).observe($('#thread'));
document.addEventListener('keydown', e => {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  if (S.view !== 'chat' || document.body.classList.contains('home') || (e.target !== $('#input') && e.target !== document.body && !e.target.closest?.('#msgs'))) return;
  e.preventDefault(); jumpUser(e.key === 'ArrowUp' ? -1 : 1);
});
// What was in the box just before you emptied it (deleted it all, or Clear draft).
S.lastTyped = { text: '', att: [] };
function noteCleared() {
  const v = $('#input').value;
  if (!v && S.lastTyped.text.trim()) S.cleared = { text: S.lastTyped.text, att: S.lastTyped.att };
  if (S.hist && S.hist.shown !== v) S.hist = null; // edited a recalled prompt: it's a new message now
  S.lastTyped = { text: v, att: ATT.list.slice() };
}
// ---------- lists in the message box ----------
// On a line that starts a list ("1. ", "2) ", "a. ", "- ", "* ", or a bullet), Enter continues it with
// the next marker instead of sending; Enter on an empty item ends the list (the next Enter
// sends). Tab / Shift+Tab indent and outdent the item. Ctrl+Enter always sends.
function nextMarker(m) {
  if (m[2]) return `${Number(m[2]) + 1}${m[3]}`;
  if (m[4]) return `${String.fromCharCode(m[4].charCodeAt(0) + 1)}${m[5]}`;
  return m[6];
}
function setInput(inp, value, caret) {
  inp.value = value; inp.setSelectionRange(caret, caret);
  inp.dispatchEvent(new Event('input')); // drafts, attachments, autosize, send button
}
function listKey(e) {
  const inp = e.currentTarget, v = inp.value, a = inp.selectionStart, b = inp.selectionEnd;
  if (e.isComposing || e.altKey || e.metaKey) return false;
  if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); send(); return true; }
  if (e.ctrlKey) return false;
  const ls = v.lastIndexOf('\n', a - 1) + 1, le = v.indexOf('\n', a), lineEnd = le < 0 ? v.length : le;
  const line = v.slice(ls, lineEnd), m = line.match(LIST_RE);
  if (!m) return false;
  if (e.key === 'Tab') {
    e.preventDefault();
    const ind = '  ';
    if (e.shiftKey) { if (!line.startsWith(ind) && !line.startsWith('\t')) return true; const cut = line.startsWith('\t') ? 1 : 2; setInput(inp, v.slice(0, ls) + line.slice(cut) + v.slice(lineEnd), Math.max(ls, a - cut)); }
    else setInput(inp, v.slice(0, ls) + ind + line + v.slice(lineEnd), a + ind.length);
    return true;
  }
  if (e.key !== 'Enter' || e.shiftKey || a !== b) return false;
  e.preventDefault();
  if (!line.slice(m[0].length).trim() && a >= ls + m[0].length) {
    // Empty item: end the list (leave the line empty).
    setInput(inp, v.slice(0, ls) + v.slice(lineEnd), ls);
    return true;
  }
  const marker = `\n${m[1]}${nextMarker(m)}${m[7]}`;
  setInput(inp, v.slice(0, a) + marker + v.slice(a), a + marker.length);
  return true;
}
// ---------- "@" file and folder mentions ----------
// Typing @ (at the start or after a space) opens a list of files and folders in the session
// folder, filtered as you type: Up/Down to move, Tab, Enter or a click to fill it in, Esc to
// close. A folder fills "@folder/" and keeps the list open to go deeper. "@/", "@~/" and
// "@../" browse the filesystem. Paths with spaces are quoted: @"my file.txt".
S.at = { items: [], sel: 0, token: null };
const atCwd = () => (S.current ? S.cwd : CFG.newCwd && CFG.newCwd !== NOFOLDER ? CFG.newCwd : null);
function atToken() {
  const inp = $('#input'), a = inp.selectionStart;
  if (a !== inp.selectionEnd) return null;
  const before = inp.value.slice(0, a);
  const m = before.match(/(^|\s)@("?)([^\s"]*)$/);
  return m ? { start: a - m[3].length - m[2].length - 1, end: a, q: m[3] } : null;
}
function closeAt() { $('#atMenu').classList.remove('on'); S.at.token = null; clearTimeout(atTimer); }
// Asked on every keystroke, with no delay: one request at a time, and when it is back the one for
// what is typed by then (letters typed meanwhile are never asked for one by one). An answer
// with `more` came from a file index that is still being built: asked again a little later,
// while the menu shows the same text.
let atTimer = null, atBusy = false, atShown = null;
function updateAt() {
  const t = atToken();
  if (!t) { closeAt(); return; }
  S.at.token = t;
  atAsk(0);
}
async function atAsk(again) {
  clearTimeout(atTimer);
  if (atBusy || !S.at.token) return;
  const q = S.at.token.q, cwd = atCwd() || '', key = cwd + '\n' + q;
  if (!again && key === atShown && $('#atMenu').classList.contains('on')) return; // the caret moved, the text did not
  atBusy = true;
  let r = null; try { r = await getJSON(`/api/files/search?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(q)}`); } catch {}
  atBusy = false;
  if (!S.at.token) return;
  if (S.at.token.q !== q || (atCwd() || '') !== cwd) return atAsk(0);
  if (!r) return;
  const items = r.items || [], same = key === atShown && items.length === S.at.items.length && items.every((it, i) => it.path === S.at.items[i].path);
  atShown = key;
  if (!same || !$('#atMenu').classList.contains('on')) { S.at.items = items; S.at.sel = 0; renderAt(); } // an unchanged list keeps its selection
  if (r.more && again < 6) atTimer = setTimeout(() => atAsk(again + 1), 200 << again);
}
// A long folder path keeps its start (where same-named results differ: plugins/osrs/... against
// plugins/archive/...) and its last folder; the middle is what gets cut.
function midPath(dir, max = 58) {
  if (dir.length <= max) return dir;
  const seg = dir.replace(/\/$/, '').split('/'), last = seg.pop();
  let head = '';
  for (const x of seg) { if ((head + x).length + last.length + 4 > max) break; head += x + '/'; }
  return `${head}${GL.hdots}/${last}/`;
}
function renderAt() {
  const el = $('#atMenu'), items = S.at.items;
  if (!items.length) { el.innerHTML = `<div class="note">No matching files${atCwd() ? '' : ' (no session folder: try @~/ or @/)'}</div>`; el.classList.add('on'); return; }
  el.innerHTML = items.map((it, i) => {
    const slash = it.path.lastIndexOf('/', it.path.length - 2), dir = slash >= 0 ? it.path.slice(0, slash + 1) : '', name = it.path.slice(slash + 1);
    return `<div class="mi ${i === S.at.sel ? 'sel' : ''} ${it.kind ? 'side' : ''}" data-i="${i}" role="option" aria-selected="${i === S.at.sel}">${icon(it.dir ? 'folder' : 'file')}<b>${esc(name)}${it.dir ? '/' : ''}</b><small title="${esc(it.path)}">${esc(midPath(dir, it.kind ? 50 : 58))}</small>${it.kind ? `<em class="atkind ${it.kind}">${it.kind === 'test' ? 'test' : 'resources'}</em>` : ''}</div>`;
  }).join('');
  el.classList.add('on');
  el.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
function moveAt(i) {
  const rows = $('#atMenu').querySelectorAll('.mi');
  for (const k of [S.at.sel, i]) { const el = rows[k]; if (el) { el.classList.toggle('sel', k === i); el.setAttribute('aria-selected', k === i); } }
  S.at.sel = i;
  rows[i]?.scrollIntoView({ block: 'nearest' });
}
function pickAt(i) {
  const it = S.at.items[i], t = S.at.token; if (!it || !t) return;
  const inp = $('#input'), v = inp.value;
  const p = it.path + (it.dir ? '/' : '');
  const ref = /\s/.test(p) ? `@"${p}${it.dir ? '' : '"'}` : '@' + p;
  const ins = ref + (it.dir ? '' : ' ');
  inp.value = v.slice(0, t.start) + ins + v.slice(t.end);
  const c = t.start + ins.length; inp.setSelectionRange(c, c); inp.focus();
  autosize(); validateSend(); saveDraftSoon();
  if (it.dir) updateAt(); else closeAt();
}
function atKey(e) {
  if (!$('#atMenu').classList.contains('on') || !S.at.token) return false;
  const n = S.at.items.length;
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && n) { e.preventDefault(); moveAt((S.at.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n); return true; }
  if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey && n) { e.preventDefault(); pickAt(S.at.sel); return true; }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAt(); return true; }
  return false;
}
$('#atMenu').addEventListener('mousedown', e => e.preventDefault()); // keep the caret in the box
$('#atMenu').addEventListener('click', e => { const o = e.target.closest('[data-i]'); if (o) pickAt(+o.dataset.i); });
// ---------- agent split: fold either side, drag the divider (remembered) ----------
function applyAgentSplit() {
  const f = CFG.agentFold || {};
  for (const el of document.querySelectorAll('.agentsplit')) {
    el.classList.toggle('fold-brief', !!f.brief); el.classList.toggle('fold-act', !!f.act);
    el.style.setProperty('--split', (Number(CFG.agentSplit) || 42) + '%');
  }
}
$('#thread').addEventListener('click', e => {
  const b = e.target.closest('[data-commit]'); if (!b) return;
  const c = S.commits.find(x => x.sha === b.dataset.commit);
  if (c && typeof GIT !== 'undefined') GIT.openCommit(c.sha, c.dirs);
});
$('#thread').addEventListener('click', e => {
  const h = e.target.closest('.agentsplit [data-as]'); if (!h) return;
  e.stopPropagation();
  const k = h.dataset.as, f = CFG.agentFold = { ...(CFG.agentFold || {}) };
  f[k] = !f[k];
  if (f.brief && f.act) f[k === 'brief' ? 'act' : 'brief'] = false; // never both folded
  saveCfg(); applyAgentSplit();
});
$('#thread').addEventListener('dblclick', e => { if (!e.target.closest('.as-div')) return; CFG.agentSplit = 42; saveCfg(); applyAgentSplit(); });
$('#thread').addEventListener('pointerdown', e => {
  const d = e.target.closest('.as-div'); if (!d) return;
  const box = d.parentElement; if (box.classList.contains('fold-brief') || box.classList.contains('fold-act')) return;
  e.preventDefault(); d.setPointerCapture(e.pointerId); box.classList.add('dragging');
  const r = box.getBoundingClientRect();
  const move = ev => { CFG.agentSplit = Math.round(Math.min(80, Math.max(15, (ev.clientX - r.left) / r.width * 100))); applyAgentSplit(); };
  const up = () => { d.removeEventListener('pointermove', move); box.classList.remove('dragging'); saveCfg(); };
  d.addEventListener('pointermove', move); d.addEventListener('pointerup', up, { once: true }); d.addEventListener('pointercancel', up, { once: true });
});
$('#sendBtn').onclick = send;
$('#stopBtn').onclick = stop;
// A chat an agent started from a shell command is working in has no turn of ours to stop: its
// process is stopped instead.
const extLive = () => !!(S.current && !S.runId && S.ext && S.ext.id === S.current && S.ext.live);
function stopExternal() { postJSON(`/api/session/${S.current}/stop`).then(() => toast('Stopping the agent...'), e => toast(e.message)); }
function stop() { if (extLive()) return stopExternal(); if (S.runId) { S.stopIntent = S.stopIntent || 'stop'; postJSON('/api/stop/' + S.runId).catch(() => {}); toast(S.queueItems.length ? 'Stopping... queued messages wait until you send one' : 'Stopping...'); } }
// The box only scrolls once it is at its tallest. A scrollbar showing before that takes width
// from the text, which then wraps onto one more line: with a line that just fits, the box went
// back and forth between the two heights, frame after frame.
function autosize() {
  const t = $('#input'); if (!t.clientWidth) return;
  t.style.overflowY = 'hidden'; t.style.height = 'auto';
  const h = Math.ceil(t.scrollHeight), max = Math.floor(innerHeight * 0.4);
  t.style.height = Math.min(h, max) + 'px';
  t.style.overflowY = h > max ? 'auto' : 'hidden';
}
// The box's width decides where its text wraps: when it changes (a pane opens, the window or a
// sidebar is resized, the box comes back from a view that hid it), the height is worked out again.
// (In the next frame: changing the box's height inside the observer's own callback makes the
// browser report a "ResizeObserver loop".)
{ let w = 0; new ResizeObserver(() => { const n = $('#input').clientWidth; if (n !== w) { w = n; requestAnimationFrame(autosize); } }).observe($('#input')); }
// The row under the text gives way by the box's own width, not the window's (a sidebar, a pane or
// the split view narrows the box in a wide window): `narrow` drops the cost and the hints, `tight`
// the folder's name, `tworow` makes two rows of it. Rules in app.css ("composer").
{ const box = $('#composer .box'); let k = ''; new ResizeObserver(() => { const w = box.offsetWidth; if (!w) return; const n = w < 560 ? (w < 400 ? (w < 375 ? 'tworow' : 'tight') : 'narrow') : ''; if (n === k) return; k = n; box.classList.toggle('narrow', !!n); box.classList.toggle('tight', n === 'tight' || n === 'tworow'); box.classList.toggle('tworow', n === 'tworow'); setPlaceholder(); }).observe(box); }
// The chat's repositories start syncing while the message is typed, so Send does not wait for it
// (the back end's warmSync; at most once a minute per folder).
const warmed = new Map();
function warmSync() {
  const cwd = S.current ? S.cwd : CFG.newCwd;
  if (!cwd || cwd === NOFOLDER || S.prefs?.syncUpstream === false || S.runId || Date.now() - (warmed.get(cwd) || 0) < 50000) return;
  if (!$('#input').value.trim() || /^\s*\//.test($('#input').value)) return;
  warmed.set(cwd, Date.now());
  postJSON('/api/sync/warm', { cwd }).catch(() => {});
}
$('#input').addEventListener('input', () => { warmSync(); noteCleared(); syncAttachments(); autosize(); validateSend(); updateSlash(true); updateAt(); saveDraftSoon(); });
$('#input').addEventListener('click', () => updateAt());
// The send button greys where Enter will not send: follow the caret and the two lists.
for (const ev of ['keyup', 'mouseup', 'focus', 'selectionchange']) $('#input').addEventListener(ev, () => validateSend());
for (const m of ['#slash', '#atMenu']) new MutationObserver(() => validateSend()).observe($(m), { attributes: true, attributeFilter: ['class'], childList: true, subtree: true });
$('#input').addEventListener('blur', () => setTimeout(() => { if (!$('#atMenu').matches(':hover')) closeAt(); }, 150));

// ---------- composer attachments: paste or drop images, videos, any file ----------
// Each file is copied into Prompter's attachments folder (src/server/attachments.js) and gets a
// token like [image-1] at the caret. Deleting the token drops the attachment and vice versa. On
// send, the tokens' paths are appended in an <attachments> block the agent can open with Read.
const ATT = { list: [] };
const ATT_RE = /\n*<attachments>\n[^\n]*\n((?:\[[a-z]+-\d+\]: .+\n?)+)<\/attachments>\s*$/;
const attKind = (type, name) => /^image\//.test(type) || /\.(png|jpe?g|gif|webp|bmp|svg|heic)$/i.test(name) ? 'image' : /^video\//.test(type) || /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(name) ? 'video'
  : /^audio\//.test(type) ? 'audio' : type === 'application/pdf' || /\.pdf$/i.test(name) ? 'pdf' : 'file';
const attIcon = k => k === 'image' ? 'image' : k === 'video' ? 'video' : k === 'code' ? 'code' : 'file';
function splitAttachments(text) {
  const m = String(text || '').match(ATT_RE);
  if (!m) return { body: String(text || ''), files: [] };
  const files = m[1].trim().split('\n').map(l => { const x = l.match(/^\[([a-z]+)-(\d+)\]: (.+)$/); return x && { kind: x[1], label: `${x[1]}-${x[2]}`, path: x[3], name: base(x[3]).replace(/^[0-9a-f]{8}-/, '') }; }).filter(Boolean);
  return { body: text.slice(0, m.index), files };
}
function withAttachments(text) {
  const used = ATT.list.filter(a => a.path && text.includes(`[${a.label}]`));
  if (!used.length) return text;
  // [code-N] entries come from the Code view (addCodeRef): a file, or lines of one as path:first-last.
  const head = used.some(a => a.kind === 'code') ? 'Files attached to this message (open them with the Read tool when you need to see them; a [code-N] entry points at code: a file path, followed by :line or :first-last for the lines meant):' : 'Files attached to this message (open them with the Read tool when you need to see them):';
  return `${text}\n\n<attachments>\n${head}\n${used.map(a => `[${a.label}]: ${a.path}`).join('\n')}\n</attachments>`;
}
/**
 * Point at code in the message being written: a file, or lines start..end of it. Adds a
 * [code-N] attachment (a chip above the box, the path:lines in the <attachments> block) and its
 * token: with a note as a line of its own ("[code-1] the note"), else at the caret.
 * Returns the label. Used by the Code view (src/web/code/prompt.js).
 */
function addCodeRef({ path, start = null, end = null, note = '' }) {
  const n = 1 + Math.max(0, ...ATT.list.filter(a => a.kind === 'code').map(a => +a.label.split('-')[1]));
  const loc = start ? `${path}:${start}${end && end !== start ? '-' + end : ''}` : path;
  const a = { kind: 'code', label: `code-${n}`, name: base(loc), path: loc, url: null, note: String(note || '') };
  ATT.list.push(a);
  const inp = $('#input');
  if (a.note) inp.value = (inp.value.trim() ? inp.value.replace(/\s+$/, '') + '\n' : '') + `[${a.label}] ${a.note.replace(/\s*\n\s*/g, ' ')}\n`;
  else insertToken(`[${a.label}]`);
  renderAttachments(); autosize(); validateSend(); saveDraftSoon();
  return a.label;
}
function attChipHtml(a) {
  return `<span class="attchip ${a.path ? '' : 'busy'}" data-label="${esc(a.label)}"${a.path ? ` data-path="${esc(a.path)}"` : ''} title="${esc(a.name)}${a.path ? '\n' + esc(a.path) : ''}">${a.url ? `<img src="${esc(a.url)}" alt="">` : `<span class="aic">${icon(attIcon(a.kind))}</span>`}<span class="al">[${esc(a.label)}]</span><span class="an">${esc(a.name)}</span>${a.removable ? `<button class="ax" data-attx="${esc(a.label)}" title="Remove">${icon('x')}</button>` : ''}</span>`;
}
// Thread chips: image thumbnails load from the attachments folder; a click opens the file.
function hydrateAttChips(root) {
  for (const c of root.querySelectorAll('.attchip[data-path]')) {
    // Code the message pointed at opens in the Code view, at those lines.
    if (c.dataset.label.startsWith('code-') && typeof CodeView !== 'undefined' && CodeView) { c.onclick = () => CodeView.openLocation(c.dataset.path); continue; }
    c.onclick = async () => { if (await inspectFile(c.dataset.path, c.querySelector('.an')?.textContent)) return; Promise.resolve(window.prompter?.shell.openPath(c.dataset.path)).catch(err => toast(err.message)); };
    if (c.querySelector('.aic') && window.prompter?.attachments && /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(c.dataset.path)) {
      window.prompter.attachments.preview(c.dataset.path).then(r => {
        if (!r) return;
        const img = document.createElement('img'); img.alt = '';
        img.src = URL.createObjectURL(new Blob([r.bytes], { type: r.type }));
        c.querySelector('.aic').replaceWith(img);
      }).catch(() => {});
    }
  }
}
function renderAttachments() {
  const row = $('#attachRow');
  // Restored attachments (draft, queued message) have a path but no in-memory preview yet.
  for (const a of ATT.list) {
    if (a.kind !== 'image' || a.url || !a.path || a.loadingPreview || !window.prompter?.attachments) continue;
    a.loadingPreview = true;
    window.prompter.attachments.preview(a.path).then(r => { if (r && ATT.list.includes(a)) { a.url = URL.createObjectURL(new Blob([r.bytes], { type: r.type })); renderAttachments(); } }).catch(() => {});
  }
  row.innerHTML = ATT.list.map(a => attChipHtml({ ...a, removable: true })).join('');
  row.classList.toggle('on', ATT.list.length > 0);
  // The Code view marks the lines the message points at (src/web/code/prompt.js).
  window.dispatchEvent(new Event('prompter-attachments'));
}
function removeAttachment(label) {
  const a = ATT.list.find(x => x.label === label); if (!a) return;
  ATT.list = ATT.list.filter(x => x !== a);
  if (a.url) URL.revokeObjectURL(a.url);
  const inp = $('#input'), tok = `[${label}]`;
  if (inp.value.includes(tok)) inp.value = inp.value.split(tok).join('').replace(/ {2,}/g, ' ');
  renderAttachments(); autosize(); validateSend(); saveDraft();
}
function clearAttachments() { for (const a of ATT.list) if (a.url) URL.revokeObjectURL(a.url); ATT.list = []; renderAttachments(); }
// The user deleted a token from the text: drop its attachment too.
function syncAttachments() {
  const v = $('#input').value, gone = ATT.list.filter(a => !v.includes(`[${a.label}]`));
  if (!gone.length) return;
  for (const a of gone) if (a.url) URL.revokeObjectURL(a.url);
  ATT.list = ATT.list.filter(a => !gone.includes(a)); renderAttachments();
}
function insertToken(tok) {
  const inp = $('#input'), v = inp.value, a = inp.selectionStart ?? v.length, b = inp.selectionEnd ?? a;
  const pad = a > 0 && !/\s$/.test(v.slice(0, a)) ? ' ' : '';
  inp.value = v.slice(0, a) + pad + tok + ' ' + v.slice(b);
  const c = a + pad.length + tok.length + 1; inp.setSelectionRange(c, c);
}
async function addAttachments(files) {
  if (!window.prompter?.attachments) { toast('Attachments need the desktop app'); return; }
  for (const f of files) {
    const kind = attKind(f.type || '', f.name || '');
    const n = 1 + Math.max(0, ...ATT.list.filter(a => a.kind === kind).map(a => +a.label.split('-')[1]));
    const a = { kind, label: `${kind}-${n}`, name: f.name || (kind === 'image' ? 'pasted image' : 'pasted file'), path: null, url: kind === 'image' ? URL.createObjectURL(f) : null };
    ATT.list.push(a); insertToken(`[${a.label}]`);
    renderAttachments(); autosize(); validateSend();
    window.prompter.attachments.save(f).then(r => {
      if (!ATT.list.includes(a)) return;
      a.path = r.path; a.name = r.name; renderAttachments(); validateSend(); saveDraft();
    }).catch(err => { toast(`Couldn't attach ${a.name}: ${err.message}`); removeAttachment(a.label); });
  }
  $('#input').focus();
}
$('#attachRow').addEventListener('click', e => {
  const x = e.target.closest('[data-attx]'); if (x) { e.preventDefault(); removeAttachment(x.dataset.attx); $('#input').focus(); return; }
  const chip = e.target.closest('.attchip'); if (!chip) return;
  const a = ATT.list.find(z => z.label === chip.dataset.label);
  if (a && a.kind === 'code' && typeof CodeView !== 'undefined' && CodeView) { CodeView.openLocation(a.path); return; }
  if (a && a.kind === 'image' && a.url) openLightbox({ kind: 'image', src: a.url, path: a.path, name: a.name });
});
$('#input').addEventListener('paste', e => {
  const dt = e.clipboardData; if (!dt) return;
  const files = [...dt.files];
  if (!files.length) return;
  // Rich text from an editor can carry an image rendering of itself; text wins there. A copied
  // file (file manager) or a bare image (screenshot, "Copy image") becomes an attachment.
  const t = dt.getData('text/plain');
  if (t.trim() && !/^(file:\/\/|\/|[A-Za-z]:\\)/.test(t.trim())) return;
  e.preventDefault(); addAttachments(files);
});
{
  const box = $('#composer .box');
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  box.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; box.classList.add('dropping'); });
  box.addEventListener('dragleave', e => { if (!box.contains(e.relatedTarget)) box.classList.remove('dropping'); });
  box.addEventListener('drop', e => { box.classList.remove('dropping'); if (!hasFiles(e)) return; e.preventDefault(); addAttachments([...e.dataTransfer.files]); });
}
$('#input').addEventListener('keydown', e => {
  if (atKey(e)) return;
  // With nothing selected (so copy and cut still work normally): Ctrl+C stops the reply,
  // Ctrl+X sends now (what's typed, else the next queued message).
  const inp = e.currentTarget, noSel = inp.selectionStart === inp.selectionEnd;
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && noSel) {
    const k = e.key.toLowerCase();
    if (k === 'c' && S.runId) { e.preventDefault(); stop(); return; }
    // Ctrl+X sends now; Ctrl+X and then F (Ctrl held or not) sends faster. Send now waits a
    // moment for the F.
    if (k === 'x') { e.preventDefault(); clearTimeout(S.chordX); S.chordX = setTimeout(() => { S.chordX = null; sendNow('now'); }, 450); return; }
  }
  if (S.chordX && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); e.stopPropagation(); clearTimeout(S.chordX); S.chordX = null; sendNow('faster'); return; }
  // A backslash right before the cursor and then Enter makes a new line in place of the
  // backslash, as in Claude Code's terminal. insertText keeps it undoable and fires 'input'.
  if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing && noSel && inp.selectionStart > 0 && inp.value[inp.selectionStart - 1] === '\\') {
    e.preventDefault();
    inp.setSelectionRange(inp.selectionStart - 1, inp.selectionStart);
    if (!document.execCommand('insertText', false, '\n')) { inp.setRangeText('\n', inp.selectionStart, inp.selectionEnd, 'end'); inp.dispatchEvent(new Event('input')); }
    return;
  }
  if (suggestKey(e)) return;
  if (queueKey(e)) return;
  if (slashKey(e)) return;
  if (listKey(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});

// ============================================================ terminal
function setView(v) {
  S.view = v;
  document.body.classList.toggle('termmode', v === 'term');
  if (typeof GIT !== 'undefined' && GIT && GIT.syncViews) GIT.syncViews();
  if (v === 'term') requestAnimationFrame(() => { S.doFit && S.doFit(); S.xterm && S.xterm.focus(); });
}
// Chat or Terminal is each session's own choice (CFG.viewBy): a session left in its terminal
// opens there again. The switch is in the message box, and in the terminal's bar on the way back.
function noteView(v) { CFG.viewBy = CFG.viewBy || {}; if (!S.current) return; if (v === 'term') CFG.viewBy[S.current] = 'term'; else delete CFG.viewBy[S.current]; saveCfg(); }
function switchView(v) {
  if (v === 'term') {
    if (PROV().capabilities.terminal === false) { openTerminal(); return; } // says why not
    noteView('term');
    if (S.term && !S.term.done && (S.term.sessionId === S.current || S.term.kind !== 'agent')) setView('term'); else openTerminal();
  } else { noteView('chat'); setView('chat'); if (S.current && S.term?.sessionId === S.current) openSession(S.current); }
}
$('#termViewBtn').onclick = () => switchView('term');
$('#chatViewBtn').onclick = () => switchView('chat');
// A theme token as a plain rgba() string. Tokens may be color-mix() or var() chains, which
// xterm can't parse, so let the browser resolve the colour and read the pixel back.
const tokenColor = (() => {
  let probe, ctx;
  return name => {
    if (!probe) {
      probe = document.createElement('span'); probe.style.display = 'none'; document.body.appendChild(probe);
      const c = document.createElement('canvas'); c.width = c.height = 1; ctx = c.getContext('2d', { willReadFrequently: true });
    }
    probe.style.color = `var(${name})`;
    ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = getComputedStyle(probe).color; ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return `rgba(${r}, ${g}, ${b}, ${+(a / 255).toFixed(3)})`;
  };
})();
// xterm takes colours as values, not CSS; read them from the theme tokens (themes.css --term-*).
const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
function xtermTheme() {
  const t = { background: tokenColor('--term-bg'), foreground: tokenColor('--term-fg'), cursor: tokenColor('--term-cursor'), cursorAccent: tokenColor('--term-bg'), selectionBackground: tokenColor('--term-selection') };
  for (const c of ANSI) { t[c] = tokenColor('--term-' + c); t['bright' + c[0].toUpperCase() + c.slice(1)] = tokenColor('--term-bright-' + c); }
  return t;
}
window.addEventListener('prompter-theme', () => { if (S.xterm) S.xterm.options.theme = xtermTheme(); });
function ensureXterm() {
  if (S.xterm) return S.xterm;
  const t = new Terminal({ fontFamily: '"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace', fontSize: 13, cursorBlink: true, scrollback: 5000, rightClickSelectsWord: /Mac/.test(navigator.platform),
    theme: xtermTheme() });
  const fit = new FitAddon.FitAddon(); t.loadAddon(fit); t.open($('#termHost'));
  t.attachCustomKeyEventHandler(ev => !(window.CMTermKey && window.CMTermKey(ev, null))); // Ctrl+Shift+C/V; Ctrl+C with a selection, Ctrl+V in sign-in terminals
  let chain = Promise.resolve(), pending = '';
  t.onData(data => {
    if (!S.term || S.term.done) return;
    pending += data; const id = S.term.id;
    chain = chain.then(() => { if (!pending) return; const d = pending; pending = ''; return postJSON(`/api/term/${id}/input`, { data: d }); }).catch(() => {});
  });
  S.doFit = () => {
    if (S.view !== 'term') return;
    try { fit.fit(); } catch { return; }
    if (S.term && !S.term.done) postJSON(`/api/term/${S.term.id}/resize`, { cols: t.cols, rows: t.rows }).catch(() => {});
  };
  new ResizeObserver(() => requestAnimationFrame(S.doFit)).observe($('#termHost'));
  S.xterm = t; S.fit = fit;
  return t;
}
async function openTerminal({ kind = 'agent', label, then, provider, install, onExit, fromSettings } = {}) {
  // kind 'agent' is the provider's interactive CLI itself; 'install' installs a tool
  // (installTool); others are a provider's sign-in commands.
  const tp = provider ? { id: provider } : PROV();
  if (kind === 'agent' && PROV().capabilities.terminal === false) { toast(`${PROV().displayName} has no terminal view: it runs through Prompter's built-in agent`); return; }
  const sessionId = kind === 'agent' ? S.current : null;
  const cwd = S.current ? S.cwd : CFG.newCwd;
  if (kind === 'agent' && !sessionId && !cwd) { toast('Choose a folder first'); toggleMenu('folderMenu', true); return; }
  setView('term');
  const t = ensureXterm();
  requestAnimationFrame(S.doFit);
  // One install at a time: a second click shows the one that is running instead of ending it.
  if (kind === 'install' && S.term && !S.term.done && S.term.kind === 'install') { if (S.term.install.tool !== install.tool) toast('Another install is still running'); return; }
  if (kind !== 'install' && S.term && !S.term.done && S.term.kind === kind && S.term.sessionId === sessionId && (sessionId || S.term.cwd === cwd)) { if (then) sendToTerm(then); return; }
  if (S.term && !S.term.done) await killTerm();
  t.reset();
  const extra = kind === 'agent' ? settingsBody() : {};
  let data;
  try { data = await postJSON('/api/term', { ...extra, kind, sessionId, cwd, cols: t.cols, rows: t.rows, ...(kind === 'install' ? { tool: install.tool, method: install.method } : kind === 'agent' ? {} : { provider: tp.id }) }); }
  catch (e) { t.write(`\r\n\x1b[31m${e.message}\x1b[0m\r\n`); return; }
  const term = { id: data.termId, kind, sessionId, cwd: data.cwd || cwd, done: false, gotOutput: false, queued: then || null, install: install || null, onExit: onExit || null, fromSettings: !!fromSettings };
  if (kind === 'install') { label = `${data.label}  ${GL.dot}  ${data.command}`; t.write(`\x1b[2m$ ${data.command}\x1b[0m\r\n`); }
  S.term = term;
  if (sessionId) { CFG.instrApplied[sessionId] = curInstr(); saveCfg(); }
  const full = [PROV().cliName || 'agent', ...(data.args || [])].join(' ');
  $('#termLabel').textContent = label || full.replace(/<\d+ chars>/g, '...') + (term.cwd ? `  ${GL.dot}  ${tilde(term.cwd)}` : '');
  $('#termLabel').title = kind === 'install' ? data.command : full;
  const es = openStream(`/api/term/${term.id}/stream`); term.es = es;
  es.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.d) {
      const bin = atob(m.d), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      t.write(bytes); term.lastOutputAt = Date.now();
      if (!term.gotOutput) { term.gotOutput = true; if (term.queued) { const cmd = term.queued; term.queued = null; setTimeout(() => sendToTerm(cmd), 1800); } }
    }
    if (m.exit !== undefined) {
      term.done = true; es.close();
      t.write(`\r\n\x1b[2m[process exited${m.exit ? ' with code ' + m.exit : ''} ${GL.dot} Restart to run again]\x1b[0m\r\n`);
      if (kind !== 'agent' && kind !== 'install') afterAuth(tp.id, kind, m.exit);
      else if (kind !== 'agent') { loadAuth(); loadCatalog(true); loadModels(); }
      loadSessions();
      if (term.onExit) term.onExit(m.exit);
    }
  };
  t.focus();
}
// A sign-in / sign-out terminal ended. Everything tied to the account (sidebar usage, plan
// windows, Settings > Providers) is reloaded; when it worked, the terminal closes and the view
// it was opened from comes back.
async function afterAuth(prov, kind, code) {
  if (window.ProvidersUI) ProvidersUI.forget(prov);
  store.set(`prompter.planCache.${prov}`, null);
  if (prov === provId()) { S.limits = null; S.plan = null; }
  S.usage = (S.usage || []).filter(u => u.id !== prov); store.set('prompter.usageCache', S.usage);
  renderLimits();
  loadAuth(); loadCatalog(true); loadModels(); loadPlan(true); loadUsage(true);
  if (code) return;
  const term = S.term;
  setTimeout(() => {
    if (S.term !== term || S.view !== 'term') return; // another terminal or view since
    setView('chat');
    if (term.fromSettings) openSettings(prov);
  }, 1200);
  const name = (window.ProvidersUI && (ProvidersUI.list().find(p => p.id === prov) || {}).displayName) || 'the provider';
  if (kind === 'login') {
    let email = null;
    try { const a = await getJSON(`/api/providers/${encodeURIComponent(prov)}/status`); email = a.auth?.json?.email; } catch {}
    toast(email ? `Signed in to ${name} as ${email}` : `Signed in to ${name}`);
  } else if (kind === 'logout') toast(`Signed out of ${name}`);
}
function sendToTerm(text) {
  if (!S.term || S.term.done) return;
  const id = S.term.id;
  postJSON(`/api/term/${id}/input`, { data: text }).then(() => setTimeout(() => postJSON(`/api/term/${id}/input`, { data: '\r' }), 150)).catch(() => {});
}
async function killTerm() { if (!S.term || S.term.done) return; await postJSON(`/api/term/${S.term.id}/kill`).catch(() => {}); S.term.done = true; S.term.es?.close(); }
$('#termRestart').onclick = async () => { const was = S.term, k = was?.kind || 'agent'; await killTerm(); S.term = null; openTerminal({ kind: k, install: was?.install, onExit: was?.onExit }); };
$('#termKill').onclick = async () => { const c = window.CMEndConfirm && CMEndConfirm(); if (c && !(await confirmDialog(c))) return; killTerm(); };

// Provider-specific labels, so the UI doesn't hardcode one agent.
function applyProvider() {
  const p = PROV();
  setPlaceholder();
  const sub = $('#heroSub'); if (sub) sub.innerHTML = p.kind === 'api' ? `New session ${GL.dot} ${esc(p.displayName)} with your API key, through Prompter's built-in agent` : `New session ${GL.dot} runs your own <code>${esc(p.cliName)}</code> CLI (${esc(p.displayName)})`;
  const tb = $('#termViewBtn'); if (tb) tb.hidden = p.capabilities.terminal === false;
  // The native menus (the browser pane's "Ask ... about", Help's documentation links) name providers from this.
  if (!SPLIT && APP && window.prompter?.setProviderInfo) window.prompter.setProviderInfo({ assistant: p.assistantName, docs: APP.providers.flatMap(x => (x.links || []).filter(l => l.id === 'docs')) }).catch(() => {});
}

// ============================================================ keyboard + init
document.addEventListener('keydown', e => {
  // Keys typed into a terminal belong to the program running there (Esc in vim, Ctrl+K/B in bash).
  const inTerm = !!(e.target && e.target.closest && e.target.closest('.xterm'));
  if (e.key === 'Escape' && !inTerm) {
    if ($$('.modal.on').length) { $$('.modal.on').forEach(m => m.classList.remove('on')); return; }
    if ($$('.menu.on').length) { closeMenus(); return; }
    if (S.runId || extLive()) stop();
  }
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !inTerm && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c' && S.runId && !String(window.getSelection()) && (e.target === document.body || e.target === $('#msgs'))) { e.preventDefault(); stop(); return; }
  if (mod && !inTerm && e.key.toLowerCase() === 'k') { e.preventDefault(); newChat(); }
  if (mod && !inTerm && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') { e.preventDefault(); setCollapsed(!document.body.classList.contains('collapsed')); }
  if (mod && e.key === '`') { e.preventDefault(); switchView(S.view === 'term' ? 'chat' : 'term'); }
});
window.addEventListener('resize', () => { if (S.view === 'term' && S.doFit) S.doFit(); });
// A file or link dropped where nothing takes it would navigate the window away from the app
// (Chromium's default). The drop targets above (sidebar, Files list) handle their drags first and
// call preventDefault themselves; text dragged into a field still drops there as usual.
for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, e => {
    if (e.defaultPrevented) return;
    const files = !!(e.dataTransfer && [...e.dataTransfer.types].includes('Files'));
    if (!files && e.target instanceof Element && e.target.closest('input, textarea, [contenteditable=""], [contenteditable=true]')) return;
    e.preventDefault();
    if (type === 'dragover' && e.dataTransfer) e.dataTransfer.dropEffect = 'none';
  });
}

// Start-up marks (ms since the page began loading), reported once to the main process, which
// keeps them in <data dir>/startup.json. tasks: main-thread tasks over 50 ms, [start, length].
const BOOT = { marks: {}, tasks: [] };
const bootMark = name => { if (!(name in BOOT.marks)) BOOT.marks[name] = Math.round(performance.now()); };
try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (BOOT.tasks.length < 40) BOOT.tasks.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true }); } catch {}
if (!SPLIT) setTimeout(() => console.info('[startup] ' + JSON.stringify(BOOT)), 8000);
(async function init() {
  bootMark('init');
  try { APP = await getJSON('/api/app'); } catch {}
  bootMark('app');
  lastProv = provId();
  applyProvider();
  // Draw with the last known model list and catalog so labels don't change once they load.
  S.models = store.get(provCache('modelsCache'), null);
  S.catalog = store.get(provCache('catalogCache'), null);
  S.plan = PROV().capabilities.planLimits ? store.get(provCache('planCache'), null) : null; S.usage = store.get('prompter.usageCache', []);
  syncPills(); renderLimits(); renderAccount();
  // Ask for the last chat before the session list, so its 200ms+ scan isn't in front of it.
  // At startup the choices in memory are the last chat's: file them there, not under "__new".
  CFG.runOpts = CFG.runOpts || {};
  // In a split view's frame the chat to show comes from the main page (split.js), and the
  // choices in memory are that page's: never file them.
  const first = SPLIT ? parent.Split.first() : CFG.lastSession;
  if (!SPLIT && first && !CFG.runOpts[first]) CFG.runOpts[first] = Object.fromEntries(RUN_KEYS.map(k => [k, CFG[k]]));
  if (SPLIT) S.sessions = parent.Split.sessions();
  S.noStash = true;
  if (first) openSession(first).then(ok => { if (ok === false && S.current === first) newSession(); });
  else if (SPLIT) newSession();
  S.noStash = false;
  bootMark('drawn');
  const listed = SPLIT ? null : loadSessions();
  if (listed) listed.then(() => bootMark('sessions'));
  if (!SPLIT && !first) { await listed; newSession(); }
  loadPrefs(); loadCatalog(); loadModels(); Promise.all([loadPrompts(), loadInstrSets()]).then(() => { syncInstr(); syncPills(); renderSetup(); }); loadPrintCmds(); loadLimits(); loadAuth();
  // The frame of a split view reads the main page's list instead of scanning again.
  setInterval(SPLIT ? () => { try { S.sessions = parent.Split.sessions(); } catch {} } : loadSessions, 5000);
  setInterval(() => { updateCache(); renderLimits(); }, 20000);
  setInterval(() => { if (!document.hidden) loadUsage(); }, 90000);
})();

// Desktop shell commands (tray / app menu): New Session.
if (window.prompter && window.prompter.onCommand) window.prompter.onCommand(name => { if (name === 'new-session') newChat(); });
