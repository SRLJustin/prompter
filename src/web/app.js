// Prompter front end. Talks to the local Prompter server (src/server), which runs the user's
// own agent CLI (Claude Code today). Provider details come from /api/app.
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
// and stay up for 5s instead of 1.8s; o.ms sets another duration.
function toast(t, o = {}) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(t)}</span>` + (o.undo ? '<button class="tundo" type="button">Undo</button>' : '');
  el.classList.toggle('hasundo', !!o.undo);
  el.classList.add('on'); clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('on'), o.ms || (o.undo ? 5000 : 1800));
  if (o.undo) el.querySelector('.tundo').onclick = async () => {
    el.classList.remove('on');
    try { await o.undo(); toast('Undone'); } catch (e) { toast(e.message || String(e)); }
  };
}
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
    $('#confirmBody').innerHTML = (c.body ? `<p>${esc(c.body).replace(/\n/g, '<br>')}</p>` : '') + (c.code ? `<pre class="ccode">${esc(c.code)}</pre>` : '');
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
const PROV = () => (APP && APP.providers.find(p => p.id === APP.defaultProvider)) || { id: 'claude', displayName: 'Claude Code', assistantName: 'Claude', cliName: 'claude', capabilities: {} };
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
function resumeCommand(cwd, id) {
  const cli = PROV().cliName, dir = cwd || '.';
  if (APP && APP.platform === 'win32') return `cd '${dir.replace(/'/g, "''")}'; ${cli} --resume ${id}`;
  return `cd '${dir.replace(/'/g, "'\\''")}' && ${cli} --resume ${id}`;
}
const NOFOLDER = '__nofolder';
// getJSON / postJSON / getText / openStream: transport.js (IPC to the main process).

const IC = {
  terminal: '<path d="M4 17l6-5-6-5M12 19h8"/>', file: '<path d="M14 3H6a2 2 0 00-2 2v14a2 2 0 002 2h12a2 2 0 002-2V9z"/><path d="M14 3v6h6"/>',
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
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 01-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 010-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 014 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 010 4h-.1a1.7 1.7 0 00-1.5 1z"/>',
};
const icon = (n, cls = 'i') => `<svg class="${cls}" viewBox="0 0 24 24">${IC[n] || IC.tool}</svg>`;

// ============================================================ state
const DEFAULT_CFG = {
  model: '', ctx1m: false, favModels: [], customModel: '', effort: '', fast: '', perm: '', outputStyle: '', agent: '', fallback: [], budget: '', env: '', flags: {},
  instrNew: '__default', instrSess: {}, instrApplied: {}, customText: '', append: '',
  closedGroups: [], lastSeen: {}, unread: [], newCwd: '', collapsed: false, lastSession: null,
};
const CFG = Object.assign(JSON.parse(JSON.stringify(DEFAULT_CFG)), store.get('prompter.v4', {}));
const saveCfg = () => store.set('prompter.v4', CFG);

const S = {
  sessions: [], current: null, cwd: null, meta: null, view: 'chat',
  runId: null, es: null, replaying: false, live: null, toolEls: new Map(), seen: new Set(),
  catalog: null, models: null, prompts: null, flags: null, printCmds: [], limits: null, auth: null, ctx: null,
  lastArgs: null, runModel: null, startedAt: 0, timer: null, coldArmed: 0, showAllGroups: new Set(), renaming: null,
  term: null, xterm: null, fit: null, slash: { items: [], sel: 0 },
};

// ============================================================ data loading
async function loadSessions() { try { S.sessions = await getJSON('/api/sessions'); } catch { return; } if (!S.renaming && !S.drag && !(window.CM && CM.isOpen())) renderList(); if (!S.current && !$('#setup')?.matches(':hover')) renderSetup(); }
async function loadCatalog(refresh) { try { S.catalog = await getJSON('/api/catalog' + (refresh ? '?refresh' : '')); store.set('prompter.catalogCache', { ...S.catalog, commands: [] }); } catch {} syncPills(); renderAccount(); }
async function loadPrompts() { if (!S.prompts) { try { S.prompts = await getJSON('/api/prompts'); } catch { S.prompts = []; } } return S.prompts; }
async function loadPrintCmds() { try { S.printCmds = await getJSON('/api/commands'); } catch {} }
async function loadLimits() { try { S.limits = (await getJSON('/api/limits')).rateLimit; } catch {} renderLimits(); loadPlan(); }
// Plan windows with "$ per 1%" calibration (provider-computed; no model call). Cached 2 min server-side.
async function loadPlan(refresh) {
  if (!PROV().capabilities.planLimits) return;
  try { S.plan = await getJSON('/api/plan' + (refresh ? '?refresh' : '')); store.set('prompter.planCache', S.plan); } catch {}
  renderLimits(); updateCache(); renderCost();
}
// Server prefs win over this window's cached choice (theme.js), so all windows agree.
function applyThemePref() { if (S.prefs) setAppearance({ theme: S.prefs.theme, mode: S.prefs.mode }); }
async function loadPrefs() { try { S.prefs = await getJSON('/api/prefs'); } catch {} applyThemePref(); updateCache(); renderCost(); if (!S.drag && !S.renaming) renderList(); }
async function loadAuth() { try { S.auth = await getJSON('/api/auth'); } catch {} renderAccount(); }

// ============================================================ sidebar
function isUnread(s) {
  if (s.id === S.current) return false;
  if (CFG.unread.includes(s.id)) return true;
  const seen = CFG.lastSeen[s.id];
  return !!seen && s.mtime > seen + 3000;
}
function markSeen(id) {
  if (!id) return;
  CFG.lastSeen[id] = Date.now(); CFG.unread = CFG.unread.filter(x => x !== id);
  const keys = Object.keys(CFG.lastSeen);
  if (keys.length > 600) for (const k of keys.sort((a, b) => CFG.lastSeen[a] - CFG.lastSeen[b]).slice(0, keys.length - 600)) delete CFG.lastSeen[k];
  saveCfg();
}
function itemHtml(s) {
  const unread = isUnread(s);
  const title = S.renaming === s.id ? `<input value="${esc(s.title)}" data-rename="${s.id}">` : esc(s.title);
  // Rows are a roving-tabindex list: only the current session is in the tab order (see sidebar provider).
  const drag = S.canDrag && S.renaming !== s.id;
  return `<div class="item ${s.id === S.current ? 'active' : ''} ${unread ? 'unread' : ''} ${S.bulk?.has(s.id) ? 'sel' : ''}" data-id="${s.id}"${drag ? ' draggable="true"' : ''} tabindex="${s.id === S.current ? 0 : -1}" role="option" aria-selected="${s.id === S.current}" title="${esc(s.title)}${s.cwd ? '\n' + esc(tilde(s.cwd)) : ''}">
    ${s.running ? '<span class="spin"></span>' : unread ? '<span class="udot"></span>' : ''}<span class="t">${title}</span><span class="ago">${ago(s.mtime)}</span><button class="more" data-more="${s.id}" title="More actions" aria-haspopup="menu" aria-expanded="false" tabindex="-1">${icon('more')}</button></div>`;
}
function groupHtml(key, name, items, opts = {}) {
  const q = $('#search').value.trim();
  const closed = !q && (opts.defaultClosed ? !CFG.closedGroups.includes('open:' + key) : CFG.closedGroups.includes(key));
  const limit = S.showAllGroups.has(key) || q ? 1000 : (opts.limit || 8);
  let html = `<div class="group ${closed ? 'closed' : ''} ${opts.cls || ''}" data-key="${esc(key)}" data-defclosed="${opts.defaultClosed ? 1 : ''}"><div class="ghead" tabindex="0" role="button" aria-expanded="${!closed}"${S.canDrag && !opts.cls ? ' draggable="true"' : ''} title="${esc(opts.title || name)}${S.canDrag && !opts.cls ? '\nDrag (or Alt+Up/Down) to reorder' : ''}">${icon('chev', 'i chev')}${opts.icon ? icon(opts.icon, 'i') : ''}<span class="name">${esc(name)}</span><span class="count">${items.length}</span></div><div class="gitems">`;
  html += items.slice(0, limit).map(itemHtml).join('');
  if (items.length > limit) html += `<div class="showmore" data-showall="${esc(key)}">Show ${items.length - limit} more</div>`;
  return html + '</div></div>';
}
// The group a session belongs to when it isn't pinned or archived: its folder, or one of the
// no-folder buckets. A session's folder is fixed, so it can only move within that group.
const folderKey = s => s.cwd && !isScratch(s.cwd) ? s.cwd : isOwnScratch(s.cwd) ? NOFOLDER : (s.cwd ? '__scratch' : '__none');
const groupKeyOf = s => s.archived ? '__archived' : s.pinned ? '__pinned' : folderKey(s);
const groupName = key => key === '__pinned' ? 'Pinned' : key === '__archived' ? 'Archived' : key === '__scratch' ? 'Desktop app (no folder)' : key === NOFOLDER ? 'No folder' : key === '__none' ? 'Unknown folder' : base(key);
// Groups (key -> sessions), each in its saved drag order (prefs.sessionOrder; unknown sessions
// first by recency), and the group keys in their saved order (prefs.groupOrder).
function sidebarGroups(sessions) {
  const groups = new Map(), so = S.prefs?.sessionOrder || {};
  for (const s of [...sessions].sort((a, b) => b.mtime - a.mtime)) {
    const k = groupKeyOf(s);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  for (const [k, items] of groups) {
    const byId = new Map(items.map(s => [s.id, s]));
    groups.set(k, PLogic.mergeOrder(so[k], items.map(s => s.id)).map(id => byId.get(id)));
  }
  const natural = [...groups.keys()].sort((a, b) => (b === '__pinned') - (a === '__pinned') || (a === '__archived') - (b === '__archived'));
  return { groups, order: PLogic.mergeOrder(S.prefs?.groupOrder, natural, ['__archived']) };
}
function renderList() {
  const q = $('#search').value.trim().toLowerCase();
  const match = s => !q || (s.title + ' ' + (s.cwd || '')).toLowerCase().includes(q);
  S.canDrag = !q; // filtered lists hide sessions, so their order can't be edited
  const { groups, order } = sidebarGroups(S.sessions.filter(match));
  let html = '';
  for (const key of order) {
    const items = groups.get(key);
    if (key === '__pinned') html += groupHtml(key, 'Pinned', items, { icon: 'pin', limit: 50 });
    else if (key === '__archived') html += groupHtml(key, 'Archived', items, { icon: 'archive', defaultClosed: true, limit: 30 });
    else html += groupHtml(key, groupName(key), items, { title: key.startsWith('__') ? groupName(key) : tilde(key) });
  }
  // While a chat is dragged and nothing is pinned yet, an empty Pinned group is the drop target.
  if (html && S.canDrag && !groups.has('__pinned')) html = `<div class="group pinzone" data-key="__pinned"><div class="ghead">${icon('pin', 'i')}<span class="name">Drop here to pin</span></div><div class="gitems"></div></div>` + html;
  $('#list').innerHTML = html || '<div class="showmore">No sessions</div>';
  if (!$('#list .item[tabindex="0"]')) $('#list .item')?.setAttribute('tabindex', '0');
  const inp = $('#list input[data-rename]');
  if (inp) { inp.focus(); inp.select(); }
}

// ---------- sidebar drag and drop: reorder groups and chats, drag onto Pinned to pin ----------
// Orders are saved server-side (prefs.groupOrder / prefs.sessionOrder) so they survive restarts.
function saveGroupOrder(keys) {
  const groupOrder = PLogic.nextSaved(keys, S.prefs?.groupOrder);
  S.prefs = { ...(S.prefs || {}), groupOrder };
  renderList();
  postJSON('/api/prefs', { groupOrder }).then(p => { S.prefs = p; }).catch(err => toast(err.message));
}
function saveSessionOrder(key, ids) {
  const so = { ...(S.prefs?.sessionOrder || {}) };
  so[key] = PLogic.nextSaved(ids, [], 2000);
  S.prefs = { ...(S.prefs || {}), sessionOrder: so };
  return postJSON('/api/prefs', { sessionOrder: { [key]: so[key] } }).then(p => { S.prefs = p; }).catch(err => toast(err.message));
}
const groupIds = key => (sidebarGroups(S.sessions).groups.get(key) || []).map(s => s.id);
const visibleGroupKeys = () => $$('#list .group:not(.pinzone)').map(g => g.dataset.key);
/** Move session `id` to position `to` of group `key` (pinning or unpinning when it changes group). */
async function moveSession(id, key, to) {
  const s = S.sessions.find(x => x.id === id); if (!s) return;
  const from = groupKeyOf(s);
  if (from !== key) {
    const pin = key === '__pinned';
    if (!(pin ? !s.archived : from === '__pinned' && key === folderKey(s))) return;
    try { await postJSON('/api/sessions/bulk', { action: pin ? 'pin' : 'unpin', ids: [id] }); } catch (err) { toast(err.message); return; }
    s.pinned = pin;
  }
  const ids = PLogic.moveTo(groupIds(key), id, to);
  const done = saveSessionOrder(key, ids);
  renderList();
  if (from !== key) toast(key === '__pinned' ? 'Pinned' : 'Unpinned');
  return done;
}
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
  if (d.kind === 'group') {
    if (g.classList.contains('pinzone')) return null;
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
  if (it) S.drag = { kind: 'item', id: it.dataset.id };
  else if (gh) S.drag = { kind: 'group', key: gh.parentElement.dataset.key };
  else return;
  e.dataTransfer.effectAllowed = 'move';
  try { e.dataTransfer.setData('text/plain', S.drag.id || S.drag.key); } catch {}
  (it || gh.parentElement).classList.add('dragging');
  $('#list').classList.add('dragging', S.drag.kind === 'item' ? 'dragitem' : 'draggroup');
});
$('#list').addEventListener('dragover', e => {
  if (!S.drag) return;
  clearDropMarks();
  const t = dropTarget(e);
  if (!t) { e.dataTransfer.dropEffect = 'none'; return; }
  if (S.drag.kind === 'item' && !dropAllowed(S.drag, t.key)) { t.group.classList.add('dropdeny'); e.dataTransfer.dropEffect = 'none'; return; }
  e.preventDefault(); e.dataTransfer.dropEffect = 'move';
  if (t.into) t.group.classList.add('dropin'); else t.el.classList.add(t.after ? 'dropafter' : 'dropbefore');
});
$('#list').addEventListener('dragleave', e => { if (!e.relatedTarget || !$('#list').contains(e.relatedTarget)) clearDropMarks(); });
$('#list').addEventListener('drop', e => {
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
  $$('#list .dragging').forEach(x => x.classList.remove('dragging'));
  $('#list').classList.remove('dragging', 'dragitem', 'draggroup');
}
$('#list').addEventListener('dragend', () => { if (S.drag) { endDrag(); renderList(); } });
// Keyboard alternative: Alt+Up/Down moves the focused chat within its group, or the focused
// group header among the groups. (Registered before the list's own arrow-key navigation.)
$('#list').addEventListener('keydown', e => {
  if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.target.closest('input')) return;
  e.preventDefault(); e.stopImmediatePropagation();
  if (!S.canDrag) { toast('Clear the search to reorder'); return; }
  const dir = e.key === 'ArrowUp' ? -1 : 1;
  const gh = e.target.closest('.ghead'), it = e.target.closest('.item');
  if (gh) {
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
  const it = e.target.closest('.item');
  if (it && (e.ctrlKey || e.metaKey || e.shiftKey)) { toggleBulk(it.dataset.id, e.shiftKey); return; }
  if (it) { clearBulk(); openSession(it.dataset.id); document.body.classList.remove('sideopen'); return; }
  const sm = e.target.closest('[data-showall]');
  if (sm) { S.showAllGroups.add(sm.dataset.showall); renderList(); return; }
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
  const inp = e.target.closest('input[data-rename]'); if (!inp) return;
  if (e.key === 'Enter') { e.preventDefault(); finishRename(inp.dataset.rename, inp.value); }
  if (e.key === 'Escape') { S.renaming = null; renderList(); }
});
$('#list').addEventListener('focusout', e => { const inp = e.target.closest('input[data-rename]'); if (inp && S.renaming) finishRename(inp.dataset.rename, inp.value); });
$('#search').oninput = renderList;

async function finishRename(id, value) {
  S.renaming = null;
  const s = S.sessions.find(z => z.id === id);
  const t = value.trim();
  if (!s || !t || t === s.title) { renderList(); return; }
  try { await postJSON(`/api/session/${id}/rename`, { title: t }); s.title = t; toast('Renamed'); } catch (e) { toast(e.message); }
  renderList();
  if (S.current === id) document.title = `${t} ${GL.dot} Prompter`;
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
function renderLimits() {
  const { ws } = usageWindows(), el = $('#limits');
  const cls = pct => pct >= 90 ? 'hot' : pct >= 70 ? 'warm' : '';
  el.innerHTML = ws.length ? ws.slice(0, 3).map(w => {
    const pct = Math.round(w.percent || 0);
    return `<span class="lmini${w.active ? ' active' : ''}"><span class="ln">${esc(shortLabel(w))}</span><span class="lbar"><span style="width:${Math.min(100, pct)}%" class="${cls(pct)}"></span></span><span class="lp">${pct}%</span></span>`;
  }).join('') : '<span class="lmini empty">Usage appears after a reply</span>';
  el.title = ws.length ? ws.map(w => `${w.label}: ${Math.round(w.percent || 0)}%${w.resetsAt ? ', ' + until(w.resetsAt) : ''}`).join('\n') + '\nClick for details' : 'Plan usage';
  $('.limwrap').hidden = CFG.showLimits === false;
  if (menuOpen('limitsPop')) renderLimitsPop();
}
function renderLimitsPop() {
  const { plan, ws, at } = usageWindows();
  let html = `<div class="lh"><span>Plan usage</span><span>${at ? 'updated ' + ago(at) + (ago(at) === 'now' ? '' : ' ago') : ''}</span></div>`;
  if (!ws.length) html += `<div class="note">Appears after your next reply.</div>`;
  for (const w of ws) html += limitRow(w, plan ? (w.usdPerPercent ? `${GL.approx}${money(w.usdPerPercent)} of API-priced use per 1%` : 'Calibrating: needs a few percent of use in this window') : '');
  if (plan) html += `<div class="note" style="margin-top:6px">${ws.map(w => `${esc(w.label)}: ${w.usdPerPercent ? `${GL.approx}${money(w.usdPerPercent)} per 1%` : 'calibrating'}`).join(` ${GL.dot} `)}</div>`;
  $('#limitsPop').innerHTML = html;
}
function renderAccount() {
  const a = S.auth?.json;
  const email = a?.email || (S.auth ? 'Not signed in' : '...');
  const sub = [S.catalog?.subscriptionType, a?.authMethod].filter(Boolean).join(` ${GL.dot} `);
  const initial = (a?.email || '?').trim()[0]?.toUpperCase() || '?';
  $('#account').innerHTML = `<button class="avatar" id="acctAvatar" title="${esc(email + (sub ? '\n' + sub : '') + '\nClick for account settings')}" aria-label="Account: ${esc(email)}">${esc(initial)}</button>
    <button class="iconbtn" id="acctSettings" title="Settings">${icon('gear')}</button>`;
  $('#acctSettings').onclick = openSettings;
  $('#acctAvatar').onclick = openSettings;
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
  bar.innerHTML = missing
    ? `${icon('terminal')}<span class="t"><b>Claude Code is not installed.</b> Install the CLI, then restart Prompter.</span><a class="pill" href="https://docs.claude.com/en/docs/claude-code" target="_blank" rel="noopener">Install guide</a>`
    : `${icon('login')}<span class="t"><b>You are not signed in.</b> Sign in to start a session. Your browser opens to finish.</span><button class="pill primary" id="signinBtn">${icon('login')}Sign in</button>`;
  const b = $('#signinBtn');
  if (b) b.onclick = () => openTerminal({ kind: 'login', label: 'Sign in: claude auth login (finish in your browser)' });
}
// Signing in in another terminal or browser tab is picked up when the window is focused again.
{ let last = 0; addEventListener('focus', () => { if (S.auth && !S.auth.json?.loggedIn && Date.now() - last > 5000) { last = Date.now(); loadAuth(); } }); }
function setCollapsed(c) {
  if (innerWidth <= 760) { document.body.classList.toggle('sideopen', !c); return; }
  document.body.classList.toggle('collapsed', c); CFG.collapsed = c; saveCfg();
  requestAnimationFrame(() => S.doFit && S.doFit());
}
$('#collapseBtn').onclick = () => setCollapsed(true);
$('#expandBtn').onclick = () => setCollapsed(innerWidth <= 760 ? false : !document.body.classList.contains('collapsed'));
if (CFG.collapsed && innerWidth > 760) document.body.classList.add('collapsed');
document.body.classList.toggle('hidethinking', CFG.showThinking === false);

// ============================================================ thread rendering
marked.setOptions({ gfm: true, breaks: false });
// Code blocks: highlighted (language given or detected), line numbers, wrap toggle, copy,
// and long blocks folded behind "Show all N lines".
const FOLD_LINES = 24;
// Data the context menus need that the rendered DOM loses: Markdown source of .md blocks, code
// block source/language, tool input/output, and per-message ids (uuid, message id, usage).
const MDSRC = new WeakMap(), CODE = new WeakMap(), TOOL = new WeakMap(), META = new WeakMap();
function enhanceCode(code) {
  const pre = code.parentElement;
  const src = code.textContent.replace(/\n$/, '');
  let lang = (code.className.match(/language-(\S+)/) || [])[1] || '';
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
    + `<button class="copy" data-wrap title="Wrap long lines">Wrap</button><button class="copy" data-copy>${icon('copy')}<span>Copy</span></button>`;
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
  t.innerHTML = DOMPurify.sanitize(marked.parse(String(src || '')));
  t.querySelectorAll('a').forEach(a => { a.target = '_blank'; a.rel = 'noopener'; });
  t.querySelectorAll('pre > code').forEach(enhanceCode);
  return t;
}
const rel = p => { if (!p) return ''; const c = S.cwd; return c && p.startsWith(c + '/') ? p.slice(c.length + 1) : p; };
function toolInfo(name, inp) {
  inp = inp || {};
  const short = name.startsWith('mcp__') ? name.split('__').slice(2).join('__') || name : name;
  switch (name) {
    case 'Bash': return { ic: 'terminal', verb: 'Ran', arg: inp.description || String(inp.command || '').replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, '') };
    case 'Read': return { ic: 'file', verb: 'Read', arg: rel(inp.file_path) };
    case 'Edit': case 'MultiEdit': return { ic: 'edit', verb: 'Edited', arg: rel(inp.file_path) };
    case 'Write': return { ic: 'edit', verb: 'Wrote', arg: rel(inp.file_path) };
    case 'NotebookEdit': return { ic: 'edit', verb: 'Edited', arg: rel(inp.notebook_path) };
    case 'Grep': return { ic: 'search', verb: 'Searched', arg: inp.pattern + (inp.path ? '  in ' + rel(inp.path) : '') };
    case 'Glob': return { ic: 'search', verb: 'Found files', arg: inp.pattern };
    case 'WebFetch': return { ic: 'globe', verb: 'Fetched', arg: inp.url };
    case 'WebSearch': return { ic: 'globe', verb: 'Searched web', arg: inp.query };
    case 'TodoWrite': return { ic: 'list', verb: 'Updated todos', arg: '' };
    case 'Task': case 'Agent': return { ic: 'bot', verb: 'Agent', arg: inp.description || inp.subagent_type };
    case 'Skill': return { ic: 'spark', verb: 'Skill', arg: inp.skill || inp.name };
    default: return { ic: name.startsWith('mcp__') ? 'plug' : 'tool', verb: short, arg: inp.command || inp.file_path || inp.path || inp.pattern || inp.url || inp.query || inp.description || inp.prompt || '' };
  }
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
function toolBody(name, inp) {
  inp = inp || {};
  if (name === 'Edit' || name === 'MultiEdit') {
    const edits = name === 'Edit' ? [inp] : (inp.edits || []);
    let add = 0, del = 0, html = '';
    for (const e of edits) { const rows = lineDiff(e.old_string || '', e.new_string || ''); rows.forEach(([t]) => { if (t === 'a') add++; else if (t === 'd') del++; }); html += diffHtml(rows); }
    return { html: `<div class="diff">${html}</div>`, stat: `<span class="add">+${add}</span><span class="del">${GL.minus}${del}</span>`, open: true };
  }
  if (name === 'Write') {
    const lines = String(inp.content || '').split('\n');
    return { html: `<div class="diff">${lines.slice(0, 300).map(l => `<div class="ln a"><span class="g">+</span><span class="c">${esc(l)}</span></div>`).join('')}${lines.length > 300 ? `<div class="gap">${GL.hdots} ${lines.length - 300} more lines</div>` : ''}</div>`, stat: `<span class="add">+${lines.length}</span>` };
  }
  if (name === 'TodoWrite') {
    const todos = inp.todos || [];
    return { html: `<div class="todos">${todos.map(t => `<div class="todo ${esc(t.status)}"><span class="box"></span><span>${esc(t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content)}</span></div>`).join('')}</div>`, stat: `${todos.filter(t => t.status === 'completed').length}/${todos.length}`, open: true };
  }
  if (name === 'Bash') return { html: `<pre class="term"><span class="cmd">$ ${esc(inp.command)}</span></pre>` };
  if (name === 'Task' || name === 'Agent') return { html: `<pre class="term">${esc(inp.prompt || '')}</pre>` };
  return { html: `<pre class="term">${esc(JSON.stringify(inp, null, 2))}</pre>` };
}
const resultText = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '').join('\n') : JSON.stringify(c);
function makeTool(b) {
  const info = toolInfo(b.name, b.input), body = toolBody(b.name, b.input);
  const el = document.createElement('div');
  el.className = 'tool' + (body.open ? ' open' : '');
  el.dataset.name = b.name;
  TOOL.set(el, { id: b.id, name: b.name, input: b.input || {}, output: null, isError: false });
  el.innerHTML = `<div class="head" tabindex="0">${icon(info.ic, 'i ico')}<span class="verb">${esc(info.verb)}</span><span class="arg">${esc(String(info.arg || '').split('\n')[0])}</span><span class="stat">${body.stat || ''}<span class="pending"><span class="spin"></span></span></span>${icon('chev', 'i chev')}</div><div class="body">${body.html}</div>`;
  el.querySelector('.head').onclick = () => el.classList.toggle('open');
  if (!S.runId || S.replaying) el.querySelector('.pending').remove();
  return el;
}
// Consecutive tool calls collapse into one "steps" block, like Claude's apps.
function addToolToTurn(c, el) {
  const last = c.lastElementChild;
  if (last && last.classList.contains('steps')) { last.querySelector('.sbody').appendChild(el); updateSteps(last); return; }
  if (last && last.classList.contains('tool')) {
    const g = document.createElement('div');
    g.className = 'steps' + (S.runId && !S.replaying ? ' open live' : '');
    g.innerHTML = `<div class="shead">${icon('chev', 'i chev')}<span class="stitle"></span><span class="sp"></span><span class="spend"></span></div><div class="sbody"></div>`;
    g.querySelector('.shead').onclick = () => g.classList.toggle('open');
    last.replaceWith(g);
    g.querySelector('.sbody').append(last, el);
    updateSteps(g); return;
  }
  c.appendChild(el);
}
function updateSteps(g) {
  const tools = [...g.querySelectorAll('.sbody > .tool')];
  const counts = new Map();
  for (const t of tools) { const v = t.querySelector('.verb')?.textContent || 'Step'; counts.set(v, (counts.get(v) || 0) + 1); }
  g.querySelector('.stitle').textContent = `${tools.length} steps ${GL.dot} ` + [...counts].map(([v, n]) => n > 1 ? `${v} ${GL.times}${n}` : v).join(', ');
  g.classList.toggle('err', tools.some(t => t.classList.contains('err')));
  g.querySelector('.spend').innerHTML = tools.some(t => t.querySelector('.pending')) ? '<span class="spin"></span>' : '';
}
function settleSteps(c) { c.querySelectorAll('.steps.live').forEach(g => { g.classList.remove('live', 'open'); updateSteps(g); }); }
function applyResult(b) {
  const el = S.toolEls.get(b.tool_use_id); if (!el) return;
  el.querySelector('.pending')?.remove();
  if (b.is_error) el.classList.add('err');
  const name = el.dataset.name;
  if (['Edit', 'MultiEdit', 'Write', 'TodoWrite'].includes(name) && !b.is_error) { const td = TOOL.get(el); if (td) td.output = resultText(b.content); return; }
  let txt = resultText(b.content);
  const td = TOOL.get(el); if (td) { td.output = txt; td.isError = !!b.is_error; }
  if (txt.length > 30000) txt = txt.slice(0, 30000) + '\n... (truncated)';
  const body = el.querySelector('.body');
  if (name === 'Bash') { const pre = body.querySelector('.term'); pre.insertAdjacentHTML('beforeend', `<span class="out">${esc(txt || '(no output)')}</span>`); if (b.is_error) pre.classList.add('err'); }
  else body.insertAdjacentHTML('beforeend', `<pre class="term ${b.is_error ? 'err' : ''}">${esc(txt)}</pre>`);
  if (b.is_error) el.classList.add('open');
  const g = el.closest('.steps'); if (g) updateSteps(g);
}
const thread = () => $('#thread');
const nearBottom = () => { const m = $('#msgs'); return m.scrollHeight - m.scrollTop - m.clientHeight < 160; };
const scrollDown = force => { const m = $('#msgs'); if (force || nearBottom()) m.scrollTop = m.scrollHeight; };
// CLI-injected notices (background task finished, etc.) show as one quiet line, not a bubble.
function sysNotice(text) {
  const m = String(text).match(/^\s*<task-notification>([\s\S]*)<\/task-notification>/);
  if (!m) return null;
  const pick = tag => (m[1].match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1] || '';
  const status = pick('status'), summary = pick('summary').replace(/\s+/g, ' ').trim();
  const d = document.createElement('div'); d.className = 'sysnote';
  d.innerHTML = `<span class="dot ${status === 'completed' ? 'ok' : status ? 'bad' : ''}"></span><span class="st">Background task ${esc(status || 'update')}</span><span class="sm" title="${esc(summary)}">${esc(summary.slice(0, 160))}</span>`;
  return d;
}
function userBubble(text, rec) {
  const n = sysNotice(text); if (n) return n;
  const d = document.createElement('div'); d.className = 'msg user';
  d.tabIndex = -1; d.setAttribute('role', 'article'); d.setAttribute('aria-label', 'Your message');
  d.innerHTML = `<div class="bubble">${esc(text)}</div>`;
  META.set(d, { text, uuid: rec?.uuid || null, parentUuid: rec?.parentUuid || null, ts: rec?.ts || null });
  return d;
}
function lastAssistant() {
  const last = thread().lastElementChild;
  if (last && last.classList.contains('assistant') && !last.dataset.closed) return last;
  const d = document.createElement('div'); d.className = 'msg assistant';
  d.tabIndex = -1; d.setAttribute('role', 'article'); d.setAttribute('aria-label', `${PROV().assistantName}'s reply`);
  META.set(d, { records: [], uuids: [] });
  thread().appendChild(d); return d;
}
function thinkPreview(text) { return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140); }
function addThinking(c, text, live) {
  const t = document.createElement('div'); t.className = 'thinking' + (live ? ' live open' : '');
  t.innerHTML = `<div class="head"><span class="tico">${icon('spark')}</span><span class="tlabel">${live ? 'Thinking' : 'Thought process'}</span><span class="prev"></span><span class="sp"></span>${icon('chev', 'i chev')}</div><div class="body"></div>`;
  t.querySelector('.head').onclick = () => t.classList.toggle('open');
  setThinking(t, text);
  c.appendChild(t); return t;
}
function setThinking(t, text) {
  t.querySelector('.body').textContent = text;
  t.querySelector('.prev').textContent = thinkPreview(text);
}
function settleThinking(t) { if (!t) return; t.classList.remove('live', 'open'); t.querySelector('.tlabel').textContent = 'Thought process'; }
const isNoise = t => !t || /^\s*<(system-reminder|local-command|command-|bash-)/.test(t) || t.startsWith('Caveat:');
const seen = k => { if (S.seen.has(k)) return true; S.seen.add(k); return false; };
function closeAssistant() {
  const last = thread().lastElementChild;
  if (last && last.classList.contains('assistant') && !last.dataset.closed) {
    last.dataset.closed = '1';
    const text = [...last.querySelectorAll(':scope > .md')].map(m => m.innerText).join('\n\n');
    const f = document.createElement('div'); f.className = 'bfoot';
    f.innerHTML = `<span class="bmeta"></span><span class="sp"></span>${text ? `<button class="copy">${icon('copy')}Copy</button>` : ''}`;
    if (text) f.querySelector('button').onclick = () => copyText(text);
    last.appendChild(f);
  }
}
function setTurnMeta(html) {
  const bubbles = thread().querySelectorAll('.msg.assistant');
  const b = bubbles[bubbles.length - 1];
  const last = thread().lastElementChild;
  // only if that bubble belongs to the turn that just ended (nothing but notices after it)
  let ok = !!b, el = b;
  while (ok && el && el !== last) { el = el.nextElementSibling; if (el && el.classList.contains('user')) ok = false; }
  const slot = ok && b.querySelector(':scope > .bfoot .bmeta');
  if (slot) slot.innerHTML = html;
  else thread().insertAdjacentHTML('beforeend', `<div class="turnmeta">${html}</div>`);
}
// Per-turn API-equivalent cost for loaded history (live turns use the CLI's own figure).
function flushTurnCost() {
  const t = S.turnCost;
  if (!t || !t.usd) { S.turnCost = null; return; }
  closeAssistant();
  const models = [...t.models].map(m => prettyModel(m)).join(', ');
  setTurnMeta(`${esc(models)} ${GL.dot} ${money(t.usd)}`);
  S.turnCost = null;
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
  if (rec.type === 'divider') { closeAssistant(); thread().insertAdjacentHTML('beforeend', `<div class="divider">${esc(rec.text)}</div>`); return; }
  if (rec.type === 'user') {
    if (typeof content === 'string') { if (!isNoise(content)) { flushTurnCost(); closeAssistant(); thread().appendChild(userBubble(content, rec)); } return; }
    let isText = false;
    for (const b of content || []) {
      if (b.type === 'tool_result') { if (!seen('r:' + b.tool_use_id)) applyResult(b); }
      else if (b.type === 'text' && !isNoise(b.text)) { isText = true; flushTurnCost(); closeAssistant(); thread().appendChild(userBubble(b.text, rec)); }
    }
    // Tool results belong to the reply in progress: its last uuid is where "Fork from here" cuts.
    const la = thread().lastElementChild;
    if (!isText && rec.uuid && la && la.classList.contains('assistant')) META.get(la)?.uuids.push(rec.uuid);
    return;
  }
  if (rec.type === 'assistant') {
    const mid = rec.message?.id || '';
    const ma = META.get(lastAssistant());
    if (ma) {
      if (rec.uuid) ma.uuids.push(rec.uuid);
      if (mid && !ma.records.some(r => r.id === mid)) ma.records.push({ id: mid, model: rec.message?.model, usage: rec.message?.usage, stop: rec.message?.stop_reason, ts: rec.ts || null, requestId: rec.requestId || null });
      else if (mid) { const r = ma.records.find(x => x.id === mid); if (rec.message?.usage) r.usage = rec.message.usage; if (rec.message?.stop_reason) r.stop = rec.message.stop_reason; }
    }
    for (const b of content || []) {
      const key = b.type === 'tool_use' ? 'u:' + b.id : b.type === 'text' ? 't:' + mid + ':' + b.text.length + ':' + b.text.slice(0, 40) : 'h:' + mid + ':' + (b.thinking || '').length;
      if (seen(key)) continue;
      const c = lastAssistant();
      if (b.type === 'text' && b.text.trim()) {
        settleSteps(c);
        if (S.live?.textEl) { S.live.textEl.replaceWith(md(b.text)); S.live.textEl = null; S.live.text = ''; } else c.appendChild(md(b.text));
      } else if (b.type === 'thinking' && b.thinking?.trim()) {
        if (S.live?.thinkEl) { setThinking(S.live.thinkEl, b.thinking); settleThinking(S.live.thinkEl); S.live.thinkEl = null; S.live.thinking = ''; } else addThinking(c, b.thinking);
      } else if (b.type === 'tool_use') { const el = makeTool(b); S.toolEls.set(b.id, el); addToolToTurn(c, el); }
    }
  }
}
let rafPending = false;
function onDelta(ev) {
  if (S.replaying) return;
  if (ev.kind === 'start' || !S.live) S.live = { text: '', thinking: '', textEl: null, thinkEl: null };
  if (ev.kind === 'start') return;
  hideWorking();
  const c = lastAssistant();
  if (ev.kind === 'text') { S.live.text += ev.text; if (!S.live.textEl) { settleSteps(c); settleThinking(S.live.thinkEl); S.live.textEl = document.createElement('div'); S.live.textEl.className = 'md caret'; c.appendChild(S.live.textEl); } }
  else if (ev.kind === 'thinking') { S.live.thinking += ev.text; if (!S.live.thinkEl) S.live.thinkEl = addThinking(c, '', true); }
  if (!rafPending) { rafPending = true; requestAnimationFrame(flushLive); }
}
function flushLive() {
  rafPending = false; if (!S.live) return;
  const stick = nearBottom();
  if (S.live.textEl) { S.live.textEl.innerHTML = md(S.live.text).innerHTML; MDSRC.set(S.live.textEl, S.live.text); }
  if (S.live.thinkEl) setThinking(S.live.thinkEl, S.live.thinking);
  if (stick) scrollDown(true);
}
function showWorking() { hideWorking(); const w = document.createElement('div'); w.className = 'working'; w.id = 'working'; w.innerHTML = `${icon('spark')}<span id="workText">Working...</span>`; thread().appendChild(w); scrollDown(); }
function hideWorking() { $('#working')?.remove(); }

// ============================================================ open / new session
async function openSession(id) {
  closeStream();
  S.current = id; S.toolEls.clear(); S.seen.clear(); S.live = null; S.ctx = null; S.coldArmed = 0;
  S.cost = null; S.costMap = null; renderCost(); // never show the previous session's figure while this one loads
  document.body.classList.remove('home');
  markSeen(id); CFG.lastSession = id; saveCfg();
  renderList();
  thread().innerHTML = '';
  let data;
  try { data = await getJSON('/api/session/' + id); } catch { thread().innerHTML = '<div class="errbox">Session not found.</div>'; return; }
  if (S.current !== id) return;
  S.cwd = data.meta.cwd; S.meta = data.meta;
  renderSetup(); // clears the new-session "choose a folder" highlight
  S.cost = data.cost || null; S.costMap = data.cost?.perReply || null; S.costSeen = new Set(); S.turnCost = null;
  document.title = `${data.meta.title} ${GL.dot} Prompter`;
  for (const m of data.messages) addMessage(m);
  flushTurnCost();
  closeAssistant();
  renderCost();
  requestAnimationFrame(() => scrollDown(true));
  if (data.running && !String(data.running).startsWith('term:')) attachRun(data.running, true); else setBusy(false);
  syncPills(); updateCache();
  setCtx(data.meta.contextTokens ? { tokens: data.meta.contextTokens } : null);
  if (!data.running) loadContext(id);
  if (S.view === 'term' && !(S.term && !S.term.done && S.term.sessionId === id)) setView('chat');
  if (S.view === 'chat') $('#input').focus();
}
function newSession(cwd) {
  closeStream();
  S.current = null; S.cwd = null; S.meta = null; S.cost = null; S.costMap = null; S.toolEls.clear(); S.seen.clear(); S.live = null; S.ctx = null;
  if (cwd) { CFG.newCwd = cwd; saveCfg(); }
  document.body.classList.add('home');
  document.title = 'Prompter';
  thread().innerHTML = '';
  renderList(); setBusy(false); setCtx(null); renderCost(); syncPills(); updateCache();
  if (S.view === 'term') setView('chat');
  $('#input').focus();
  renderSetup();
}

// The new-session screen prompts for a folder and instructions (chosen with the dropdowns below).
function renderSetup() {
  const el = $('#setup'); if (!el) return;
  const need = !S.current && !CFG.newCwd;
  $('#folderBtn').classList.toggle('need', need);
  el.innerHTML = S.current ? '' : need ? 'Choose a folder (or <b>No folder</b>) and instructions below.' : 'Folder and instructions are set below; change them any time before your first message.';
}


$('#newBtn').onclick = () => newSession();

// ============================================================ menus (dropups)
const MENUS = ['folderMenu', 'instrMenu', 'costMenu', 'ctxMenu', 'permMenu', 'modelMenu', 'limitsPop'];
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
  $('#folderLabel').innerHTML = f === NOFOLDER ? 'No folder' : f ? (isScratch(f) ? 'No folder <small>(scratch)</small>' : `${esc(base(f))} <small>(${esc(tilde(f))})</small>`) : 'Choose folder';
  $('#folderBtn').title = f || 'Choose a folder';
}
RENDER.folderMenu = () => {
  const m = $('#folderMenu');
  const row = (act, ic, label, sub = '') => `<button class="mi" data-act="${act}">${icon(ic)}<span class="mt"><b>${label}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</span></button>`;
  if (S.current) {
    m.innerHTML = `<div class="mh">Session folder</div><div class="mrow"><code style="font-size:12px;word-break:break-all">${esc(S.cwd || 'unknown')}</code></div>`
      + row('copy', 'copy', 'Copy path') + row('openfolder', 'folder', 'Open folder')
      + '<div class="msep"></div>' + row('terminal', 'terminal', 'Resume in terminal', 'Interactive CLI in the Terminal view') + row('copyresume', 'copy', 'Copy CLI resume command', 'cd ... && claude --resume ...')
      + '<div class="msep"></div>' + row('newhere', 'plus', 'New session in this folder')
      + '<div class="mrow note">A session stays in the folder it started in. Start a new session to use another folder.</div>';
  } else {
    const known = [...new Set(S.sessions.map(s => s.cwd).filter(c => c && !isScratch(c)))];
    const q = (m.querySelector('#folderIn')?.value || '').toLowerCase();
    m.innerHTML = `<div class="mh">Folder for the new session</div><button class="mi ${CFG.newCwd === NOFOLDER ? 'cur' : ''}" data-cwd="${NOFOLDER}">${icon('check', 'i check')}<span class="mt"><b>No folder</b><small>A fresh scratch folder in ${esc(APP ? tilde(APP.paths.scratchRoot) : 'Prompter\'s data folder')}</small></span></button><div class="mrow"><input class="fi mono" id="folderIn" placeholder="/path/to/project ${GL.dot} Enter" value="${esc(q ? m.querySelector('#folderIn').value : '')}"></div><div id="folderList"></div>`;
    const draw = () => {
      const qq = $('#folderIn').value.toLowerCase();
      $('#folderList').innerHTML = known.filter(c => !qq || c.toLowerCase().includes(qq)).slice(0, 12).map(c =>
        `<button class="mi ${c === CFG.newCwd ? 'cur' : ''}" data-cwd="${esc(c)}">${icon('folder')}<span class="mt"><b>${esc(base(c))}</b><small>${esc(tilde(c))}</small></span>${icon('check', 'i check')}</button>`).join('') || '<div class="mrow note">Type a full path and press Enter.</div>';
    };
    draw();
    $('#folderIn').oninput = draw;
    $('#folderIn').onkeydown = e => { if (e.key === 'Enter') pickFolder($('#folderIn').value); };
    setTimeout(() => $('#folderIn').focus(), 0);
  }
};
function pickFolder(c) { c = String(c || '').trim(); if (!c) return; CFG.newCwd = c; saveCfg(); closeMenus(); syncFolder(); validateSend(); renderSetup(); $('#input').focus(); }
$('#folderMenu').addEventListener('click', async e => {
  const c = e.target.closest('[data-cwd]'); if (c) { pickFolder(c.dataset.cwd); return; }
  const a = e.target.closest('[data-act]'); if (!a) return;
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
const ORIGIN = { 'claude-desktop': 'desktop app', 'sdk-cli': 'Prompter / CLI print mode', cli: 'CLI' };
function curInstr() { return S.current ? (CFG.instrSess[S.current] || '__recorded') : (CFG.instrNew || '__default'); }
function instrOptions() {
  const caps = new Set((S.prompts || []).map(p => p.entrypoint));
  const out = [];
  if (S.current) out.push({ v: '__recorded', t: 'Session default', d: `As this session started (${ORIGIN[S.meta?.entrypoint] || 'unknown'})`, view: 'session' });
  else out.push({ v: '__default', t: 'CLI default', d: 'Claude Code\'s normal prompt', view: caps.has('cli') ? 'cli' : null });
  if (caps.has('cli')) out.push({ v: 'cli', t: 'Claude Code CLI', d: 'Prompt captured from the interactive CLI', view: 'cli' });
  if (caps.has('claude-desktop')) out.push({ v: 'claude-desktop', t: 'Claude desktop app', d: 'Prompt captured from the desktop app', view: 'claude-desktop' });
  out.push({ v: 'custom', t: 'Custom', d: 'Write your own' });
  return out;
}
function instrBody() {
  const v = curInstr();
  if (v === '__recorded' || (v === '__default' && !S.current)) return null;
  if (v === '__default') return { mode: 'fresh' };
  if (v === 'custom') return { mode: 'custom', text: CFG.customText };
  return { mode: 'captured', source: v };
}
function syncInstr() {
  const v = curInstr(), o = instrOptions().find(x => x.v === v);
  $('#instrLabel').textContent = 'Instructions: ' + (o ? o.t : v);
  $('#instrBtn').classList.toggle('warn', !!S.current && v !== '__recorded');
}
RENDER.instrMenu = async () => {
  await loadPrompts();
  const m = $('#instrMenu'), v = curInstr();
  let html = `<div class="mh">Instructions <span>${S.current ? 'this session' : 'new session'} ${GL.dot} chat and terminal</span></div>`;
  html += instrOptions().map(o => `<div class="mi ${v === o.v ? 'cur' : ''}" data-instr="${o.v}">${icon('check', 'i check')}<span class="mt"><b>${esc(o.t)}</b><small>${esc(o.d)}</small></span>${o.view ? `<button class="eye" data-view="${o.view}" title="View">${icon('eye')}</button>` : ''}</div>`).join('');
  if (v === 'custom') html += `<div class="mrow"><textarea class="fi" id="customText" rows="6" placeholder="Your system prompt (replaces Claude Code's)">${esc(CFG.customText)}</textarea></div>`;
  const showAppend = CFG.append || m.dataset.append;
  html += showAppend ? `<div class="mrow"><div class="lbl"><span>Extra instructions (added at the end)</span></div><textarea class="fi" id="appendText" rows="3">${esc(CFG.append)}</textarea></div>`
    : `<button class="mi" data-addappend="1">${icon('plus')}<span class="mt"><b>Add extra instructions</b></span></button>`;
  if (S.current && v !== '__recorded') html += `<div class="mrow note warn">Used from your next reply. Switching re-writes the prompt cache once.</div>`;
  m.innerHTML = html;
};
$('#instrMenu').addEventListener('click', e => {
  const eye = e.target.closest('[data-view]'); if (eye) { closeMenus(); openViewer(eye.dataset.view); return; }
  if (e.target.closest('[data-addappend]')) { $('#instrMenu').dataset.append = '1'; RENDER.instrMenu().then(() => $('#appendText')?.focus()); return; }
  const o = e.target.closest('[data-instr]'); if (!o) return;
  if (S.current) { if (o.dataset.instr === '__recorded') delete CFG.instrSess[S.current]; else CFG.instrSess[S.current] = o.dataset.instr; } else CFG.instrNew = o.dataset.instr;
  saveCfg(); syncInstr(); updateCache(); renderSetup();
  if (o.dataset.instr === 'custom') RENDER.instrMenu().then(() => $('#customText')?.focus()); else closeMenus();
});
$('#instrMenu').addEventListener('input', e => {
  if (e.target.id === 'customText') { CFG.customText = e.target.value; saveCfg(); }
  if (e.target.id === 'appendText') { CFG.append = e.target.value; saveCfg(); }
});

// ---------- permission mode ----------
const PERMS = [
  ['', 'Settings default', 'Use the mode from your settings'],
  ['default', 'Ask', 'Approval needed; in chat, unapproved actions are denied'],
  ['acceptEdits', 'Accept edits', 'File edits go through, other actions denied'],
  ['plan', 'Plan', 'Read-only: plan without changing anything'],
  ['auto', 'Auto', 'A safety check approves routine actions'],
  ['dontAsk', 'Don\'t ask', 'Anything not pre-allowed is denied'],
  ['bypassPermissions', 'Bypass', 'Runs everything without asking'],
];
const PERM_SHORT = { default: 'Ask', acceptEdits: 'Accept edits', plan: 'Plan', auto: 'Auto', dontAsk: 'Don\'t ask', bypassPermissions: 'Bypass' };
function permLabel() {
  if (CFG.perm) return PERM_SHORT[CFG.perm];
  const d = S.catalog?.permissionMode;
  return d ? `${PERM_SHORT[d] || d}` : 'Mode';
}
RENDER.permMenu = () => {
  const d = S.catalog?.permissionMode;
  $('#permMenu').innerHTML = `<div class="mh">Permission mode</div>` + PERMS.map(([v, t, s]) =>
    `<button class="mi ${CFG.perm === v ? 'cur' : ''}" data-perm="${v}">${icon('check', 'i check')}<span class="mt"><b>${t}${!v && d ? ` <small>(${PERM_SHORT[d] || d})</small>` : ''}</b><small>${s}</small></span></button>`).join('');
};
$('#permMenu').addEventListener('click', async e => { const b = e.target.closest('[data-perm]'); if (!b) return; closeMenus(); await setPerm(b.dataset.perm); });
// Bypass runs every tool unasked: confirm once per session (and once for a new session).
async function setPerm(v) {
  if (v === 'bypassPermissions' && CFG.perm !== v && !(S.bypassOk || new Set()).has(S.current || '__new')) {
    const ok = await confirmDialog({ title: 'Switch to Bypass?', body: 'Bypass runs every tool without asking, including shell commands and file deletion.', ok: 'Use Bypass', danger: true });
    if (!ok) return false;
    (S.bypassOk = S.bypassOk || new Set()).add(S.current || '__new');
  }
  CFG.perm = v; saveCfg(); syncPills(); return true;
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
  return !!m && !(m.status && m.status.ok === false);
}
function latestUsable(pref) {
  const ok = allModels().filter(m => !(m.status && m.status.ok === false));
  const fam = findModel(pref)?.family || (String(pref).match(/^claude-([a-z]+)-/) || [])[1];
  const same = ok.filter(m => m.family === fam).sort((a, b) => b.version - a.version)[0];
  if (same) return same.id;
  const def = S.models?.defaultModel?.resolvedModel;
  if (def && ok.some(m => m.id === def)) return def;
  return (ok.find(m => m.latest) || ok[0])?.id || '';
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
  return e.use + (CFG.ctx1m && m?.has1m ? '[1m]' : '');
}
const modelMeta = v => { const m = findModel(v || S.models?.settingsModel); return m?.catalog || null; };
const price = p => p == null ? '' : '$' + (p < 1 ? String(p) : p % 1 ? p.toFixed(2) : p);
function statusIcon(m) {
  if (m.checking) return '<span class="spin" title="Checking access..."></span>';
  if (!m.status) return '';
  return m.status.ok ? `<span class="mstat ok" title="Access checked: works">${GL.check}</span>` : `<span class="mstat bad" title="${esc(m.status.error || 'Not available')}">${GL.cross}</span>`;
}
function modelRow(m, cur, isDefault) {
  const fav = CFG.favModels.includes(m.id);
  const pr = m.pricing ? `${price(m.pricing.inputTokens)} / ${price(m.pricing.outputTokens)} per million tokens in / out` : '';
  const bad = m.status && !m.status.ok;
  return `<div class="mi mrowm ${cur ? 'cur' : ''} ${bad ? 'bad' : ''}" data-model="${esc(m.id)}" title="${esc(m.id)}${m.aliases.length ? ` ${GL.dot} alias ` + esc(m.aliases.join(', ')) : ''}">${icon('check', 'i check')}<span class="mt"><b>${esc(m.label)}${m.has1m ? ' <em>1M</em>' : ''}${isDefault ? ' <em class="def" title="Your default model (settings.json, or the latest available if that isn\'t)">default</em>' : ''}${m.catalog && !m.catalog.description ? ' <em class="al" title="Your account offers this model in the CLI, but the desktop app does not list it">unlisted</em>' : ''}</b><small>${esc(m.blurb || '')}${m.blurb && pr ? ` ${GL.dot} ` : ''}${esc(pr)}</small></span>${statusIcon(m)}<button class="star ${fav ? 'on' : ''}" data-fav="${esc(m.id)}" title="${fav ? 'Remove from favourites' : 'Add to favourites'}">${fav ? GL.starOn : GL.starOff}</button></div>`;
}
let modelPoll = null;
async function loadModels(opts = {}) {
  const q = opts.recheck ? '?recheck' : opts.probe ? '?probe' : '';
  try { S.models = await getJSON('/api/models' + q); store.set('prompter.modelsCache', S.models); } catch { return; }
  migrateModelCfg(); syncPills();
  if (menuOpen('modelMenu')) RENDER.modelMenu(true);
  if ($('#advModal').classList.contains('on')) renderAdvanced();
  clearTimeout(modelPoll);
  if (allModels().some(m => m.checking)) modelPoll = setTimeout(() => loadModels(), 2000);
}
RENDER.modelMenu = (fromPoll) => {
  const menu = $('#modelMenu');
  if (!fromPoll && !S.models) loadModels();
  const list = allModels(), cur = CFG.customModel.trim() ? '__custom' : CFG.model;
  const keepScroll = menu.querySelector('.mlist')?.scrollTop;
  const sm = S.models?.settingsModel;
  let html = `<div class="mh">Model <span>${list.length ? `${list.length} on your ${esc(S.models?.account || 'account')}` : 'loading...'}</span></div><div class="mlist">`;
  const favs = list.filter(m => CFG.favModels.includes(m.id));
  const latest = list.filter(m => m.latest && !CFG.favModels.includes(m.id));
  const other = list.filter(m => !m.latest && !CFG.favModels.includes(m.id));
  // The model in use: the explicit pick, else the default (settings.json, or its fallback).
  const inUse = cur && cur !== '__custom' ? cur : (findModel(effectiveModel().use || sm || S.models?.defaultModel?.resolvedModel)?.id || '');
  const defId = findModel(sm && isUsable(sm) ? sm : (sm ? latestUsable(sm) : S.models?.defaultModel?.resolvedModel))?.id;
  const sec = (title, arr) => arr.length ? `<div class="msec">${title}</div>` + arr.map(m => modelRow(m, inUse === m.id, defId === m.id)).join('') : '';
  html += sec('Favourites', favs) + sec('Latest', latest) + sec('Other', other);
  if (CFG.customModel.trim()) html += `<button class="mi mrowm cur" data-model="__custom">${icon('check', 'i check')}<span class="mt"><b>${esc(CFG.customModel)}</b><small>Custom ID (Advanced options)</small></span></button>`;
  html += `</div>`;
  // options for the selected model
  const sel = cur === '__custom' ? null : findModel(effectiveModel().use || cur || sm || S.models?.defaultModel?.resolvedModel);
  const cat = sel?.catalog;
  const levels = cat?.supportedEffortLevels || S.catalog?.efforts || ['low', 'medium', 'high', 'xhigh', 'max'];
  html += `<div class="mopts"><div class="mh">${esc(sel ? sel.label : cur === '__custom' ? CFG.customModel : 'Model')} options${sel && !cat ? ' <span>not in the CLI\'s menu; options may be ignored</span>' : ''}</div>`;
  html += `<div class="mrow"><div class="lbl"><span>Effort</span></div><div class="seg" data-seg="effort">${[['', 'Auto'], ...levels.map(l => [l, l === 'medium' ? 'Med' : l === 'xhigh' ? 'XHigh' : l[0].toUpperCase() + l.slice(1)])].map(([v, t]) => `<button data-v="${v}" class="${CFG.effort === v ? 'on' : ''}" ${cat && cat.supportsEffort === false ? 'disabled' : ''}>${t}</button>`).join('')}</div></div>`;
  const fastOk = cat ? !!cat.supportsFastMode : !!sel?.pricing?.fast;
  if (fastOk) {
    const fp = sel?.pricing?.fast;
    html += `<div class="mrow"><div class="lbl"><span>Fast mode</span><span>${fp ? `${price(fp.inputTokens)} / ${price(fp.outputTokens)} per M` : ''}${S.catalog?.fastModeDisabledReason ? ` ${GL.dot} may be unavailable` : ''}</span></div><div class="seg" data-seg="fast">${[['', 'Auto'], ['on', 'On'], ['off', 'Off']].map(([v, t]) => `<button data-v="${v}" class="${CFG.fast === v ? 'on' : ''}">${t}</button>`).join('')}</div></div>`;
  }
  if (sel?.has1m) html += `<div class="mrow"><div class="lbl"><span>Context window</span></div><div class="seg" data-seg="ctx1m">${[['', 'Standard'], ['1', '1M tokens']].map(([v, t]) => `<button data-v="${v}" class="${(CFG.ctx1m ? '1' : '') === v ? 'on' : ''}">${t}</button>`).join('')}</div></div>`;
  const eff = effectiveModel();
  if (eff.fellBack) html += `<div class="mrow note warn">${esc(prettyModel(eff.pref))} isn't available right now${findModel(eff.pref)?.status?.error ? ` (${esc(findModel(eff.pref).status.error)})` : ''}. Replies use ${esc(prettyModel(eff.use))} instead.</div>`;
  html += `</div><div class="msep"></div>`;
  html += `<button class="mi" data-adv="1">${icon('sliders')}<span class="mt"><b>Advanced options...</b><small>${esc(advSummary() || 'Fallbacks, agent, tools, folders, flags, env')}</small></span></button>`;
  html += `<button class="mi" data-recheck="1">${icon('refresh')}<span class="mt"><b>Check model access</b><small>Optional: sends a tiny request to each model</small></span></button>`;
  menu.innerHTML = html;
  if (keepScroll != null) menu.querySelector('.mlist').scrollTop = keepScroll;
  else menu.querySelector('.mlist .cur')?.scrollIntoView({ block: 'nearest' });
};
$('#modelMenu').addEventListener('click', e => {
  const star = e.target.closest('[data-fav]');
  if (star) { const id = star.dataset.fav; CFG.favModels = CFG.favModels.includes(id) ? CFG.favModels.filter(x => x !== id) : [...CFG.favModels, id]; saveCfg(); RENDER.modelMenu(true); return; }
  const b = e.target.closest('[data-model]');
  if (b) {
    if (b.dataset.model !== '__custom') {
      const sm = S.models?.settingsModel, smId = sm && findModel(sm)?.id;
      CFG.model = smId && b.dataset.model === smId && isUsable(sm) ? '' : b.dataset.model; CFG.customModel = '';
    }
    const lv = modelMeta(CFG.model)?.supportedEffortLevels;
    if (CFG.effort && lv && !lv.includes(CFG.effort)) CFG.effort = '';
    if (!findModel(CFG.model)?.has1m) CFG.ctx1m = false;
    saveCfg(); syncPills(); updateCache(); RENDER.modelMenu(true); return;
  }
  const sb = e.target.closest('[data-seg] button');
  if (sb && !sb.disabled) { const k = sb.parentElement.dataset.seg; CFG[k] = k === 'ctx1m' ? !!sb.dataset.v : sb.dataset.v; saveCfg(); syncPills(); updateCache(); RENDER.modelMenu(true); return; }
  if (e.target.closest('[data-adv]')) { closeMenus(); openAdvanced(); return; }
  if (e.target.closest('[data-recheck]')) loadModels({ recheck: true });
});
function advSummary() {
  const p = [];
  if (CFG.fallback.length) p.push(`${CFG.fallback.length} fallback`);
  if (CFG.agent) p.push('agent ' + CFG.agent.split(':').pop());
  if (CFG.outputStyle) p.push(CFG.outputStyle + ' style');
  if (CFG.budget) p.push('$' + CFG.budget + ' cap');
  const n = Object.values(CFG.flags).filter(f => f.on).length; if (n) p.push(n + ' flag' + (n > 1 ? 's' : ''));
  if (CFG.env.trim()) p.push('env');
  return p.join(` ${GL.dot} `);
}
function syncPills() {
  const eff = effectiveModel();
  const parts = [prettyModel(selModel())];
  if (CFG.effort) parts.push(CFG.effort);
  if (CFG.fast === 'on') parts.push('fast');
  const adv = advSummary();
  $('#modelLabel').innerHTML = esc(parts.join(` ${GL.dot} `)) + (adv ? ` <small>+${adv.split(` ${GL.dot} `).length}</small>` : '');
  $('#modelBtn').title = (eff.fellBack ? `${prettyModel(eff.pref)} isn't available; using ${prettyModel(eff.use)}. ` : '') + (adv ? 'Advanced: ' + adv : 'Model');
  $('#modelBtn').classList.toggle('warn', eff.fellBack);
  $('#permLabel').textContent = permLabel();
  $('#permBtn').classList.toggle('danger', (CFG.perm || S.catalog?.permissionMode) === 'bypassPermissions');
  syncInstr(); syncFolder(); validateSend();
}

// ---------- settings sent with each turn / terminal ----------
function settingsBody() {
  const b = {};
  const m = selModel(); if (m) b.model = m;
  if (CFG.perm) b.permissionMode = CFG.perm;
  if (CFG.effort) b.effort = CFG.effort;
  if (CFG.fast) b.fast = CFG.fast === 'on';
  if (CFG.outputStyle) b.outputStyle = CFG.outputStyle;
  if (CFG.agent) b.agent = CFG.agent;
  if (CFG.fallback.length) b.fallbackModel = CFG.fallback.join(',');
  if (CFG.budget) b.maxBudgetUsd = Number(CFG.budget);
  const ins = instrBody(); if (ins) b.instructions = ins;
  if (CFG.append.trim() && (!S.current || curInstr() !== '__recorded')) b.appendSystemPrompt = CFG.append.trim();
  const env = {};
  for (const line of CFG.env.split('\n')) { const i = line.indexOf('='); if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1); }
  if (Object.keys(env).length) b.env = env;
  const flags = Object.entries(CFG.flags).filter(([, f]) => f.on).map(([flag, f]) => ({ flag, value: f.value || '' }));
  if (flags.length) b.extraFlags = flags;
  return b;
}

// ---------- advanced options modal ----------
// Every CLI flag from `claude --help` gets a control. Common ones get purpose-built widgets;
// the rest fall back to a toggle (no value) or an input (value).
const FLAG_UI = {
  '--allowedTools': { sec: 'tools', type: 'tools', label: 'Allowed tools', hint: 'run without asking, e.g. Bash(git:*)' },
  '--disallowedTools': { sec: 'tools', type: 'tools', label: 'Blocked tools', hint: 'never offered to the model' },
  '--tools': { sec: 'tools', type: 'tools', label: 'Only these built-in tools', hint: 'empty = all' },
  '--add-dir': { sec: 'dirs', type: 'list', label: 'Extra folders Claude can access', ph: '/path/to/folder' },
  '--plugin-dir': { sec: 'dirs', type: 'list', label: 'Plugin folders', ph: '/path/to/plugin' },
  '--plugin-url': { sec: 'dirs', type: 'list', label: 'Plugin .zip URLs', ph: 'https://...' },
  '--file': { sec: 'dirs', type: 'list', label: 'Files to download at startup', ph: 'file spec' },
  '--setting-sources': { sec: 'config', type: 'multi', label: 'Setting sources', options: ['user', 'project', 'local'] },
  '--mcp-config': { sec: 'config', type: 'list', label: 'MCP server configs', ph: 'path or JSON' },
  '--strict-mcp-config': { sec: 'config', type: 'bool', label: 'Only use the MCP configs above' },
  '--agents': { sec: 'config', type: 'json', label: 'Custom agents (JSON)' },
  '--autocompact': { sec: 'context', type: 'text', label: 'Auto-compact window', ph: `auto or ${GL.ge}100000 tokens` },
  '--json-schema': { sec: 'output', type: 'json', label: 'Structured output JSON schema' },
  '--name': { sec: 'output', type: 'text', label: 'Session display name' },
  '--betas': { sec: 'output', type: 'list', label: 'Beta headers (API key users)', ph: 'beta-name' },
  '--debug': { sec: 'debug', type: 'text', label: 'Debug categories', ph: 'empty = all, e.g. api,hooks' },
  '--debug-file': { sec: 'debug', type: 'text', label: 'Debug log file', ph: '/tmp/claude-debug.log' },
};
const SECTIONS = [['tools', 'Tools'], ['dirs', 'Folders & plugins'], ['config', 'Configuration & MCP'], ['context', 'Context'], ['output', 'Output'], ['behavior', 'Behaviour switches'], ['debug', 'Debugging'], ['other', 'Other flags']];
function knownTools() {
  const set = new Set(['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task', 'TodoWrite', 'NotebookEdit', 'Skill']);
  for (const p of S.prompts || []) for (const t of p.tools || []) set.add(t);
  return [...set].sort((a, b) => (a.startsWith('mcp__') - b.startsWith('mcp__')) || a.localeCompare(b));
}
function previewArgs() {
  const b = settingsBody(), a = ['claude', '-p'];
  if (S.current) a.push('--resume', S.current.slice(0, 8) + '...');
  if (b.model) a.push('--model', b.model);
  if (b.permissionMode) a.push('--permission-mode', b.permissionMode);
  if (b.effort) a.push('--effort', b.effort);
  if (b.agent) a.push('--agent', b.agent);
  const st = {}; if (b.fast != null) st.fastMode = b.fast; if (b.outputStyle) st.outputStyle = b.outputStyle;
  if (Object.keys(st).length) a.push('--settings', `'${JSON.stringify(st)}'`);
  if (b.fallbackModel) a.push('--fallback-model', b.fallbackModel);
  if (b.maxBudgetUsd) a.push('--max-budget-usd', b.maxBudgetUsd);
  if (b.instructions && b.instructions.mode !== 'fresh') a.push('--system-prompt', b.instructions.mode === 'custom' ? '"..."' : `<${b.instructions.source}>`);
  if (b.appendSystemPrompt) a.push('--append-system-prompt', '"..."');
  if (S.current && (b.instructions || b.appendSystemPrompt)) a.push('--system-prompt-snapshot', 'off');
  for (const f of b.extraFlags || []) {
    const parts = String(f.value || '').split('\n').map(x => x.trim()).filter(Boolean);
    if (!parts.length) a.push(f.flag); else for (const v of parts) a.push(`${f.flag} ${/\s/.test(v) ? JSON.stringify(v) : v}`);
  }
  if (b.env) a.unshift(...Object.keys(b.env).map(k => `${k}=...`));
  return a.join(' ');
}
function openAdvanced() {
  $('#advModal').classList.add('on');
  renderAdvanced();
  if (!S.flags) getJSON('/api/flags').then(f => { S.flags = f; renderAdvanced(); }).catch(() => {});
  loadPrompts().then(renderAdvanced);
  if (!S.models) loadModels();
}
const flagVal = f => CFG.flags[f]?.value || '';
const flagOn = f => !!CFG.flags[f]?.on;
function setFlag(f, on, value) {
  const cur = CFG.flags[f] || {};
  CFG.flags[f] = { on: on ?? cur.on, value: value ?? cur.value ?? '' };
  if (!CFG.flags[f].on && !CFG.flags[f].value) delete CFG.flags[f];
  saveCfg(); syncPills();
}
function flagWidget(f) {
  const ui = FLAG_UI[f.flag] || {}, on = flagOn(f.flag), v = flagVal(f.flag);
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
  let html = `<input class="fi" id="flagFilter" placeholder="Search options" value="${esc(filt)}" style="margin-top:12px">`;
  // fallback models: draggable order
  html += `<section data-search="fallback models"><h4>Fallback models <span>drag to reorder; tried top to bottom when the main model is busy</span></h4><div class="dlist" id="fbList">`;
  html += CFG.fallback.length ? CFG.fallback.map((v, i) => `<div class="ditem" draggable="true" data-fbi="${i}"><span class="grip">${GL.vdots}${GL.vdots}</span><span class="dn">${i + 1}</span><b>${esc(prettyModel(v))}</b><code>${esc(v)}</code><span class="sp"></span><button class="iconbtn" data-fbdel="${i}" title="Remove">${GL.cross}</button></div>`).join('') : '<div class="note" style="padding:8px">None yet. Add models below.</div>';
  html += `</div><div class="chips small" style="margin-top:8px">${models.filter(m => !CFG.fallback.includes(m.id)).map(m => `<button class="ck ${m.status && !m.status.ok ? 'dim' : ''}" data-fbadd="${esc(m.id)}">+ ${esc(m.label)}</button>`).join('')}</div></section>`;
  html += `<section class="two" data-search="agent output style"><div><h4>Agent</h4><select class="fi" id="aAgent"><option value="">None (main Claude)</option>${(cat?.agents || []).map(a => `<option value="${esc(a.name)}" ${CFG.agent === a.name ? 'selected' : ''}>${esc(a.name)}${a.model ? ` ${GL.dot} ` + esc(a.model) : ''}</option>`).join('')}</select></div>
    <div><h4>Output style</h4><select class="fi" id="aStyle"><option value="">Settings${cat?.outputStyle ? ` (${esc(cat.outputStyle)})` : ''}</option>${(cat?.outputStyles || []).map(s => `<option ${CFG.outputStyle === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div></section>`;
  html += `<section class="two" data-search="spend cap budget custom model id"><div><h4>Spend cap per reply <span>USD</span></h4><input class="fi" id="aBudget" type="number" min="0" step="0.5" placeholder="No cap" value="${esc(CFG.budget)}"></div><div><h4>Custom model ID <span>overrides the picker</span></h4><input class="fi mono" id="aCustom" placeholder="e.g. claude-opus-4-6" value="${esc(CFG.customModel)}" list="modelIds"></div></section>`;
  html += `<section data-search="environment variables env"><h4>Environment variables <span>KEY=value per line</span></h4><textarea class="fi mono" id="aEnv" rows="3" placeholder="MAX_THINKING_TOKENS=32000">${esc(CFG.env)}</textarea></section>`;
  const flags = (S.flags || []).filter(f => !f.managed);
  if (!S.flags) html += `<section><div class="note">Loading CLI flags...</div></section>`;
  for (const [sec, title] of SECTIONS) {
    const inSec = flags.filter(f => (FLAG_UI[f.flag]?.sec || (f.takesValue === 'none' ? 'behavior' : 'other')) === sec);
    if (!inSec.length) continue;
    html += `<section><h4>${title}</h4><div class="flaglist">${inSec.map(flagWidget).join('')}</div></section>`;
  }
  html += `<section data-search="command preview"><h4>Next reply runs</h4><pre class="cmdprev" id="cmdPrev">${esc(previewArgs())}</pre>${S.lastArgs ? `<h4 style="margin-top:10px">Last reply ran</h4><pre class="cmdprev">${esc(['claude', ...S.lastArgs].join(' '))}</pre>` : ''}</section>`;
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
  if (t.closest('[data-fbadd]')) { CFG.fallback.push(t.closest('[data-fbadd]').dataset.fbadd); saveCfg(); syncPills(); renderAdvanced(); return; }
  if (t.closest('[data-fbdel]')) { CFG.fallback.splice(+t.closest('[data-fbdel]').dataset.fbdel, 1); saveCfg(); syncPills(); renderAdvanced(); return; }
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
  if (t.id === 'aAgent') CFG.agent = t.value;
  else if (t.id === 'aStyle') CFG.outputStyle = t.value;
  else if (t.dataset.flag) { setFlag(t.dataset.flag, t.checked); renderAdvanced(); return; }
  else if (t.dataset.multi) { const f = t.dataset.multi, sel = new Set(flagVal(f).split(',').filter(Boolean)); t.checked ? sel.add(t.dataset.val) : sel.delete(t.dataset.val); setFlag(f, true, ['user', 'project', 'local'].filter(x => sel.has(x)).join(',')); renderAdvanced(); return; }
  else if (t.dataset.tagin) { if (t.value.trim()) addTag(t.dataset.tagin, t.value); return; }
  else return;
  saveCfg(); syncPills(); $('#cmdPrev').textContent = previewArgs();
});
$('#advBody').addEventListener('input', e => {
  const t = e.target, map = { aBudget: 'budget', aCustom: 'customModel', aEnv: 'env' };
  if (t.id === 'flagFilter') { applyAdvFilter(); return; }
  if (map[t.id]) CFG[map[t.id]] = t.value;
  else if (t.dataset.fv) setFlag(t.dataset.fv, true, t.value);
  else return;
  saveCfg(); syncPills(); $('#cmdPrev').textContent = previewArgs();
});
// drag to reorder fallback models
let dragFrom = null;
$('#advBody').addEventListener('dragstart', e => { const it = e.target.closest('[data-fbi]'); if (!it) return; dragFrom = +it.dataset.fbi; e.dataTransfer.effectAllowed = 'move'; it.classList.add('dragging'); });
$('#advBody').addEventListener('dragover', e => { const it = e.target.closest('[data-fbi]'); if (!it || dragFrom == null) return; e.preventDefault(); $$('#fbList .ditem').forEach(x => x.classList.toggle('over', x === it)); });
$('#advBody').addEventListener('drop', e => {
  const it = e.target.closest('[data-fbi]'); if (!it || dragFrom == null) return;
  e.preventDefault();
  const to = +it.dataset.fbi, [v] = CFG.fallback.splice(dragFrom, 1);
  CFG.fallback.splice(to, 0, v); dragFrom = null; saveCfg(); renderAdvanced();
});
$('#advBody').addEventListener('dragend', () => { dragFrom = null; $$('#fbList .ditem').forEach(x => x.classList.remove('over', 'dragging')); });
$('#advReset').onclick = () => { Object.assign(CFG, { customModel: '', outputStyle: '', agent: '', fallback: [], budget: '', env: '', flags: {} }); saveCfg(); syncPills(); renderAdvanced(); };
$$('.modal').forEach(m => m.addEventListener('click', e => { if (e.target === m || e.target.closest('[data-close]')) m.classList.remove('on'); }));

// ---------- Claude Code settings (~/.claude/settings.json) ----------
async function openSettings() {
  $('#setModal').classList.add('on');
  try { S.prefs = await getJSON('/api/prefs'); } catch {}
  $('#setBody').innerHTML = '<div class="note" style="padding-top:12px">Loading...</div>';
  try { S.settings = await getJSON('/api/settings'); } catch (e) { $('#setBody').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  if (!S.models) await loadModels();
  renderSettings();
}
function renderSettings() {
  const st = S.settings, j = st.json || {}, cat = S.catalog || {};
  const def = S.models?.defaultModel;
  const sel = (key, val, opts) => `<select class="fi" data-set="${key}">${opts.map(([v, t]) => `<option value="${esc(v)}" ${String(val ?? '') === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  const modelOpts = [['', `CLI default${def ? ` (${(def.description || '').split(` ${GL.dot} `)[0] || def.displayName})` : ''}`]];
  for (const m of allModels()) { modelOpts.push([m.id, `${m.label} ${GL.dot} ${m.id}`]); if (m.has1m) modelOpts.push([m.id + '[1m]', `${m.label} 1M ${GL.dot} ${m.id}[1m]`]); }
  for (const a of ['opus', 'sonnet', 'haiku', 'fable']) modelOpts.push([a, `${a} (always latest)`]);
  if (j.model && !modelOpts.some(o => o[0] === j.model)) modelOpts.push([j.model, j.model]);
  const modes = [['', 'Ask (CLI default)'], ['acceptEdits', 'Accept edits'], ['plan', 'Plan'], ['auto', 'Auto'], ['dontAsk', 'Don\'t ask'], ['bypassPermissions', 'Bypass permissions']];
  const styles = [['', 'default'], ...(cat.outputStyles || []).filter(s => s !== 'default').map(s => [s, s])];
  const a = S.auth?.json;
  $('#setBody').innerHTML = `
    <section><h4>Account</h4><div class="acctrow"><div><b>${esc(a?.email || 'Not signed in')}</b><div class="note">${esc([cat.subscriptionType, a?.authMethod, a?.loginExpiresAt ? 'login valid until ' + new Date(a.loginExpiresAt).toLocaleDateString() : ''].filter(Boolean).join(` ${GL.dot} `))}</div></div><span class="sp"></span><button class="pill" data-acct="login">${icon('login')}Sign in / switch</button><button class="pill" data-acct="logout">${icon('logout')}Sign out</button></div></section>
    <section><h4>Claude Code defaults <span>saved to ${esc(tilde(st.path))}, used by the CLI, desktop app and Prompter</span></h4>
      <div class="sgrid">
        <label>Default model</label>${sel('model', j.model, modelOpts)}
        <label>Default permission mode</label>${sel('permissions.defaultMode', j.permissions?.defaultMode, modes)}
        <label>Output style</label>${sel('outputStyle', j.outputStyle, styles)}
        <label>Fast mode</label>${sel('fastMode', j.fastMode == null ? '' : String(j.fastMode), [['', 'Not set'], ['true', 'On'], ['false', 'Off']])}
        <label>Theme</label>${sel('theme', j.theme, [['', 'Not set'], ['auto', 'auto'], ['dark', 'dark'], ['light', 'light'], ...(j.theme && !['auto', 'dark', 'light'].includes(j.theme) ? [[j.theme, j.theme]] : [])])}
      </div>
      ${j.model ? `<div class="note ${S.models?.settingsModelOffered === false ? 'warn' : ''}" style="margin-top:8px">Your settings pick <code>${esc(j.model)}</code> as the default model${S.models?.settingsModelOffered === false ? ', which your account doesn\'t offer. The CLI lists it only because of this setting' : ''}. Choose "CLI default" or a model your account has.</div>` : ''}
    </section>
    <section><h4>settings.json <span>full file; a backup of the previous version is kept next to it as settings.json.prompter-backup</span></h4><textarea class="fi mono" id="setText" data-ctx-field="settingsText" rows="16" spellcheck="false">${esc(st.text)}</textarea>
      <div style="display:flex;gap:8px;margin-top:8px;align-items:center"><span class="note" id="setMsg"></span><span class="sp"></span><button class="linkbtn" id="setRevert">Revert</button><button class="pill" id="setSave">Save file</button></div></section>
    <section><h4>Prompter</h4>
      <div class="sgrid" style="margin-bottom:10px"><label>Theme</label>${themePicker()}
        <label>Mode</label><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><div class="seg" id="modeSeg" style="width:240px">${[['system', 'System'], ['dark', 'Dark'], ['light', 'Light']].map(([v, t]) => `<button data-modepick="${v}">${t}</button>`).join('')}</div><span class="note" id="modeNote"></span></div>
        <label>Cache warning shows</label><select class="fi" id="cacheWarn" style="max-width:340px">${[['both', '% of plan limit with $ in brackets'], ['pct', '% of plan limit only'], ['usd', '$ (API prices) only'], ['off', 'Off (no warning)']].map(([v, t]) => `<option value="${v}" ${warnMode() === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <label>Conversation cost shows</label><select class="fi" id="costShow" style="max-width:340px">${[['both', '% of plan limit ($)'], ['pct', '% only'], ['usd', '$ only'], ['off', 'Hidden']].map(([v, t]) => `<option value="${v}" ${costMode() === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <label>Ask before sending when over</label><div style="display:flex;gap:8px;align-items:center"><input class="fi" id="confirmTokens" type="number" min="0" step="10000" style="width:130px" value="${esc(confirmThreshold())}"><span class="note">uncached tokens (0 = never ask)</span></div></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Terminal folder trust</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="autoTrust" ${S.prefs?.autoTrust !== false ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Treat folders you open from Prompter as trusted, so the terminal doesn't ask again<br><span class="note">Same as answering "Yes, I trust this folder" in the CLI. Chat already runs there without asking.</span></span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Built-in tools</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="mcpServer" ${S.prefs?.mcpServer !== false ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Give sessions Prompter's tools: browser pane, terminal pane and notifications<br><span class="note">Added to every chat turn and Terminal view as the MCP server "prompter", next to your own MCP servers. Applies to turns started after the change.</span></span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Window control</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="agentWindowControl" ${S.prefs?.agentWindowControl === true ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Let session agents control the Prompter window<br><span class="note">Lets sessions click, type, press keys, navigate and reload in this window (app_* tools), never inside a terminal. Off: only MCP clients you connect with the command below can. Every action shows a notice.</span></span></label></div>
      <div class="sgrid" style="margin-bottom:10px"><label>MCP command</label><div id="mcpInfo" class="note">Loading...</div></div>
      <div class="sgrid" style="margin-bottom:10px"><label>Unpin sessions after</label><div style="display:flex;gap:8px;align-items:center"><input class="fi" id="unpinHours" type="number" min="0" step="1" style="width:110px" value="${esc(S.prefs?.unpinAfterHours ?? 24)}"><span class="note">hours without activity (0 = never)</span></div></div>
      ${window.Resize ? Resize.settingsRow() : ''}
      <div class="acctrow"><div class="note">Prompter's own state (pins, archive, model checks, usage) is in ${esc(APP ? tilde(APP.paths.state) : 'state.json')}. Run options live in this window.</div><span class="sp"></span><button class="pill" id="setRecheck">${icon('refresh')}Check model access</button></div></section>
    ${BRIDGE?.updates ? '<section id="updSection"></section>' : ''}`;
  if (window.renderUpdatesSection) window.renderUpdatesSection();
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
  const status = i.state === 'listening' ? (i.enabled ? 'Running' : 'Running, but turned off above: clients are refused')
    : i.state === 'failed' ? `Not running: ${i.error || 'the socket could not be opened'}. Sessions run without Prompter's tools; restart Prompter to try again.`
    : 'Not running';
  const row = (label, text, act) => `<div style="display:flex;gap:8px;align-items:center;margin-top:6px"><input class="fi mono" readonly value="${esc(text)}" aria-label="${esc(label)}" style="flex:1;min-width:0"><button class="pill" data-mcpcopy="${act}">Copy</button></div>`;
  box.innerHTML = `<div style="color:${i.state === 'failed' ? 'var(--err)' : 'var(--text)'}">${esc(status)}</div>`
    + (i.command ? `<div style="margin-top:6px">For an MCP client outside Prompter (it needs Prompter running). ${i.command.stable ? 'This shim always runs the installed version.' : BRIDGE?.platform === 'win32' ? 'This path changes with every update; copy it again after updating.' : ''}</div>`
      + row('Command', i.command.line, 'line') + row('claude mcp add', i.command.claudeAdd, 'claude') : '');
  box.onclick = e => { const b = e.target.closest('[data-mcpcopy]'); if (b) copyText(b.dataset.mcpcopy === 'claude' ? i.command.claudeAdd : i.command.line, b.dataset.mcpcopy === 'claude' ? 'claude mcp add line' : 'command'); };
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
  if (note) note.textContent = single ? `${THEMES[a.theme].label} has only a ${v[0]} variant` : 'System follows your OS setting';
}
window.addEventListener('prompter-theme', () => { if ($('#themePick')) syncAppearanceUI(); });
async function saveAppearance(change) {
  setAppearance(change);
  syncAppearanceUI();
  try { S.prefs = await postJSON('/api/prefs', change); } catch (err) { toast(err.message); }
}
async function saveSetting(key, raw) {
  let v = raw;
  if (key === 'fastMode') v = raw === '' ? null : raw === 'true';
  if (v === '') v = null;
  try { const r = await postJSON('/api/settings', { set: { [key]: v } }); S.settings.text = r.text; S.settings.json = JSON.parse(r.text); toast('Saved to settings.json'); }
  catch (e) { toast(e.message); }
  renderSettings();
  loadCatalog(true); loadModels();
}
$('#setModal').addEventListener('change', async e => {
  if (e.target.id === 'cacheWarn' || e.target.id === 'confirmTokens' || e.target.id === 'costShow') {
    const body = e.target.id === 'cacheWarn' ? { cacheWarn: e.target.value } : e.target.id === 'costShow' ? { costShow: e.target.value } : { confirmAboveTokens: Number(e.target.value) };
    try { S.prefs = await postJSON('/api/prefs', body); toast('Saved'); updateCache(); renderCost(); } catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'autoTrust') {
    try { S.prefs = await postJSON('/api/prefs', { autoTrust: e.target.checked }); toast(S.prefs.autoTrust ? 'Prompter folders open trusted in the terminal' : 'The terminal will ask about new folders'); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'mcpServer') {
    try { S.prefs = await postJSON('/api/prefs', { mcpServer: e.target.checked }); toast(S.prefs.mcpServer ? 'Sessions get Prompter\'s built-in tools' : 'Built-in tools are off for new turns'); renderMcpInfo(); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'agentWindowControl') {
    try { S.prefs = await postJSON('/api/prefs', { agentWindowControl: e.target.checked }); toast(S.prefs.agentWindowControl ? 'Session agents can control this window' : 'Only MCP clients you connect can control this window'); }
    catch (err) { toast(err.message); }
    return;
  }
  if (e.target.id === 'unpinHours') {
    try { S.prefs = await postJSON('/api/prefs', { unpinAfterHours: Number(e.target.value) }); toast(S.prefs.unpinAfterHours ? `Pins drop after ${S.prefs.unpinAfterHours}h without activity` : 'Pins never expire'); loadSessions(); }
    catch (err) { toast(err.message); }
    return;
  }
  const t = e.target.closest('[data-set]'); if (t) saveSetting(t.dataset.set, t.value);
});
$('#setModal').addEventListener('click', async e => {
  const pick = e.target.closest('#themePick [data-pick]');
  if (pick) { saveAppearance({ theme: pick.dataset.pick }); return; }
  const mode = e.target.closest('#modeSeg [data-modepick]');
  if (mode && !mode.disabled) { saveAppearance({ mode: mode.dataset.modepick }); return; }
  const acct = e.target.closest('[data-acct]');
  if (acct) { $('#setModal').classList.remove('on'); if (acct.dataset.acct === 'login') openTerminal({ kind: 'login', label: 'claude auth login' }); else confirmDialog(CMSignOutConfirm()).then(ok => { if (ok) openTerminal({ kind: 'logout', label: `${PROV().cliName} auth logout` }); }); return; }
  if (e.target.closest('#setRevert')) { $('#setText').value = S.settings.text; $('#setMsg').textContent = 'Reverted'; return; }
  if (e.target.closest('#setRecheck')) { loadModels({ recheck: true }); toast('Checking models in the background'); return; }
  if (e.target.closest('#setSave')) {
    try { const r = await postJSON('/api/settings', { text: $('#setText').value }); S.settings.text = r.text; S.settings.json = JSON.parse(r.text); toast('settings.json saved'); renderSettings(); loadCatalog(true); loadModels(); }
    catch (err) { $('#setMsg').textContent = err.message; $('#setMsg').className = 'note warn'; }
  }
});

// ---------- instructions viewer ----------
async function openViewer(which) {
  await loadPrompts();
  $('#viewModal').classList.add('on');
  const tabs = [];
  if (S.current) tabs.push({ id: 'session', label: 'This session' });
  const names = { cli: 'Claude Code CLI', 'claude-desktop': 'Claude desktop app', 'sdk-cli': 'CLI print mode' };
  for (const p of S.prompts) tabs.push({ id: p.entrypoint, label: names[p.entrypoint] || p.label });
  const active = tabs.some(t => t.id === which) ? which : tabs[0]?.id;
  $('#viewTabs').innerHTML = tabs.map(t => `<button data-tab="${t.id}">${esc(t.label)}</button>`).join('');
  showPrompt(active);
}
$('#viewTabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) showPrompt(b.dataset.tab); });
async function showPrompt(id) {
  $$('#viewTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === id));
  const body = $('#viewBody'); body.innerHTML = '<div class="note" style="padding-top:12px">Loading...</div>';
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
function setCtx(c) {
  const b = $('#ctxBtn');
  if (!c || !S.current) { b.style.display = 'none'; return; }
  b.style.display = '';
  const pct = c.percentage ?? null;
  b.innerHTML = `<span class="ring" style="--p:${pct ?? 0}"></span><span>${pct != null ? pct + '%' : fmtK(c.tokens)}</span>`;
  b.title = pct != null ? `Context ${pct}% ${GL.dot} ${fmtK(c.tokens)} of ${fmtK(c.max)} tokens` : `${fmtK(c.tokens)} tokens in context`;
  b.classList.toggle('hot', (pct || 0) >= 80);
}
async function loadContext(id, refresh) {
  if (!id) return;
  try {
    const d = await getJSON(`/api/session/${id}/usage${refresh ? '?refresh' : ''}`);
    if (S.current !== id) return;
    S.ctx = d;
    if (d.context) setCtx({ percentage: d.context.percentage, tokens: d.context.totalTokens, max: d.context.maxTokens });
    if (d.usage?.rate_limits) loadLimits(); // the server stored them normalized (0..100)
    if (menuOpen('ctxMenu')) RENDER.ctxMenu();
  } catch {}
}
RENDER.ctxMenu = () => {
  const m = $('#ctxMenu'), d = S.ctx;
  if (!d?.context) { m.innerHTML = '<div class="note">Loading context details...</div>'; loadContext(S.current); return; }
  const c = d.context, max = c.maxTokens || 1, cats = c.categories.filter(x => x.tokens > 0);
  let html = `<div class="ph">Context <b>${c.percentage}%</b><span>${fmtK(c.totalTokens)} of ${fmtK(c.maxTokens)} tokens</span></div><div class="stack">${cats.filter(x => x.kind !== 'free' && x.kind !== 'deferred').map(x => `<span style="width:${x.tokens / max * 100}%;background:${CAT_COLORS[x.id] || 'var(--muted)'}"></span>`).join('')}</div><table class="ctab">`;
  html += cats.map(x => `<tr class="${x.kind}"><td><i style="background:${CAT_COLORS[x.id] || 'transparent'}"></i>${esc(x.name)}</td><td>${fmtK(x.tokens)}</td><td>${(x.tokens / max * 100).toFixed(1)}%</td></tr>`).join('') + '</table>';
  const s = d.usage?.session;
  if (s) {
    html += `<div class="ph" style="margin-top:12px">This session<span>${money(s.total_cost_usd)} API-equivalent</span></div><table class="ctab">`;
    for (const [model, u] of Object.entries(s.model_usage || {})) html += `<tr><td><code>${esc(model)}</code></td><td>${fmtK((u.inputTokens || 0) + (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0))} in ${GL.dot} ${fmtK(u.outputTokens)} out</td><td>${money(u.costUSD)}</td></tr>`;
    html += '</table>';
  }
  html += `<div style="display:flex;margin-top:10px"><button class="linkbtn" id="ctxRefresh">Refresh</button><span class="sp"></span><span class="note">from the CLI's /context</span></div>`;
  m.innerHTML = html;
  $('#ctxRefresh').onclick = () => { m.innerHTML = '<div class="note">Refreshing...</div>'; loadContext(S.current, true); };
};

// ---------- conversation cost at API prices ----------
// The chip shows the share of the plan window this conversation used, dollars in brackets
// (Settings: "Conversation cost shows"). API billing or uncalibrated windows show dollars only.
const costMode = () => S.prefs?.costShow || 'both';
const costUsdByModel = c => Object.fromEntries(Object.entries(c?.byModel || {}).map(([m, r]) => [m, r.priced ? r.usd : 0]));
function convShare(c) {
  const p = S.plan;
  if (!c || !p || p.billing !== 'subscription') return null;
  return PLogic.planShare(p.limits, costUsdByModel(c));
}
function renderCost() {
  const b = $('#costBtn'), c = S.cost;
  const chip = S.current && c && c.total > 0 ? PLogic.costChip({ mode: costMode(), usd: c.total, share: convShare(c), billing: S.plan?.billing }) : null;
  if (!chip) { b.style.display = 'none'; b.innerHTML = ''; if (menuOpen('costMenu')) closeMenus(); return; }
  b.style.display = '';
  b.innerHTML = `<span>${esc(chip.text)}</span>`;
  b.title = chip.title;
  if (menuOpen('costMenu')) RENDER.costMenu();
}
RENDER.costMenu = () => {
  const c = S.cost, m = $('#costMenu');
  if (!c) { m.innerHTML = '<div class="note">No cost data.</div>'; return; }
  const share = convShare(c), lim = share?.limit;
  const rowPct = (model, usd) => {
    if (!lim || !(usd > 0)) return '';
    const l = PLogic.countsAgainst(lim, model) ? lim : PLogic.planShare(S.plan.limits, { [model]: usd })?.limit;
    return l ? PLogic.fmtPct3(usd / l.usdPerPercent) + (l !== lim ? ` <small>${esc(l.short || l.label)}</small>` : '') : '';
  };
  const rows = Object.entries(c.byModel).sort((a, b) => b[1].usd - a[1].usd);
  const head = share ? `<b>${PLogic.fmtPct3(share.pct)}</b> <span>of your ${esc(share.label)} limit ${GL.dot} ${PLogic.usd2(c.total)} at API prices</span>`
    : `<b>${PLogic.usd2(c.total)}</b><span>what this conversation would cost with API billing${S.plan?.billing === 'subscription' ? ` ${GL.dot} % still calibrating` : ''}</span>`;
  let html = `<div class="ph">${share ? 'Plan limit' : 'At API prices'} ${head}</div><table class="ctab"><tr class="free"><td>Model</td><td>Replies</td><td>In ${GL.dot} cached ${GL.dot} out</td>${share ? '<td>Limit</td>' : ''}<td>Cost</td></tr>`;
  html += rows.map(([model, r]) => `<tr><td>${esc(prettyModel(model))}</td><td>${r.replies}</td><td>${fmtK(r.inp + r.cw)} ${GL.dot} ${fmtK(r.cr)} ${GL.dot} ${fmtK(r.out)}</td>${share ? `<td>${r.priced ? rowPct(model, r.usd) : ''}</td>` : ''}<td>${r.priced ? PLogic.usd2(r.usd) : 'no price'}</td></tr>`).join('');
  if (rows.length > 1) html += `<tr class="total"><td>Total</td><td>${rows.reduce((n, [, r]) => n + r.replies, 0)}</td><td></td>${share ? `<td>${PLogic.fmtPct3(share.pct)}</td>` : ''}<td>${PLogic.usd2(c.total)}</td></tr>`;
  html += `</table>`;
  if (c.subagentFiles) html += `<div class="note" style="margin-top:8px">Includes ${money(c.subagents)} from ${c.subagentFiles} subagent transcript${c.subagentFiles > 1 ? 's' : ''}.</div>`;
  if (c.unpriced.length) html += `<div class="note warn" style="margin-top:6px">No price data for ${esc(c.unpriced.join(', '))}; not counted.</div>`;
  if (share) html += `<div class="note" style="margin-top:8px">Limit share is estimated from your own replies since the ${esc(share.label)} window started (${GL.approx}${money(lim.usdPerPercent)} per 1%); usage from other devices can make it an overestimate.</div>`;
  html += `<div class="note" style="margin-top:8px">Priced per reply from the CLI's price list (input, cache writes, cache reads, output). On a subscription you aren't billed this; it is the API equivalent.</div>`;
  m.innerHTML = html;
};

// ---------- prompt-cache warning ----------
// A reply re-uses the cache only while it is alive (1h or 5m after the last reply) and the model
// and system prompt are unchanged; otherwise the whole context is written again.
// Price ratios vs a cache read: 1h write = 2x base input = 20x a read; 5m write = 1.25x = 12.5x.
function cacheState() {
  const m = S.meta;
  if (!S.current || !m?.lastApiAt || !m.contextTokens) return null;
  const ttl = m.cacheTtlMs || 300e3, age = Date.now() - m.lastApiAt;
  const sel = selModel(), mm = sel ? modelMeta(sel) : null;
  const resolved = sel ? String(mm?.resolvedModel || sel).replace(/\[1m\]$/, '') : null;
  const switching = resolved && m.model && resolved !== m.model ? { from: m.model, to: resolved } : null;
  const instrChange = curInstr() !== (CFG.instrApplied[S.current] || '__recorded');
  const pr = findModel(resolved || m.model)?.pricing;
  const per = pr ? { write: (ttl >= 3600e3 ? pr.promptCacheWrite1hTokens : pr.promptCacheWriteTokens), read: pr.promptCacheReadTokens } : null;
  const cost = per ? { cold: m.contextTokens * per.write / 1e6, warm: m.contextTokens * per.read / 1e6 } : null;
  return { ttl, age, left: ttl - age, cold: age >= ttl || !!switching || instrChange, switching, instrChange, tokens: m.contextTokens, ratio: ttl >= 3600e3 ? 20 : 12.5, cost };
}
// "Dismiss for this session" hides the bar until the reason changes (e.g. idle -> model switch).
const cacheReason = c => !c.cold ? 'warm' : c.switching ? 'switch:' + c.switching.to : c.instrChange && c.age < c.ttl ? 'instr' : 'idle';
function updateCache() {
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
  bar.innerHTML = `<b>${GL.warn} ${why}</b> The next reply re-sends ${fmtTokens(c.tokens)} tokens: ${coldCostText(c)}.${big ? ' A new session or <code>/compact</code> is cheaper.' : ''}${armed ? ' <b>Press Send again to go ahead.</b>' : ''}`;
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
  if (!c.cost) return `about ${c.ratio}${GL.times} a normal reply`;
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
function confirmSend() {
  const c = cacheState(), thr = confirmThreshold();
  if (!c || !c.cold || !thr || c.tokens < thr || warnMode() === 'off') return true;
  if (S.coldArmed && Date.now() - S.coldArmed < 8000) { S.coldArmed = 0; return true; }
  S.coldArmed = Date.now(); updateCache(); setTimeout(updateCache, 8100);
  return false;
}

// ============================================================ slash commands
const INTERACTIVE = new Set(['login', 'logout', 'config', 'settings', 'model', 'usage', 'context', 'status', 'permissions', 'allowed-tools', 'resume', 'memory', 'mcp',
  'agents', 'hooks', 'doctor', 'ide', 'terminal-setup', 'theme', 'vim', 'export', 'rewind', 'checkpoint', 'plugin', 'plugins', 'color', 'focus', 'reload-plugins', 'add-dir',
  'privacy-settings', 'statusline', 'output-style', 'upgrade', 'extra-usage', 'fast', 'effort', 'release-notes', 'feedback', 'bug', 'cost', 'tasks', 'bashes', 'sandbox',
  'install-github-app', 'install-slack-app', 'keybindings', 'exit', 'quit', 'help', 'clear', 'compact', 'rename', 'branch', 'fork', 'remote-control']);
function slashList() {
  const cmds = (S.catalog?.commands || []).map(c => ({ name: c.name, desc: c.description, hint: c.argumentHint }));
  const have = new Set(cmds.map(c => c.name));
  for (const n of INTERACTIVE) if (!have.has(n)) cmds.push({ name: n, desc: 'Built-in CLI command', hint: '' });
  return cmds;
}
const needsTerminal = name => INTERACTIVE.has(name) || (S.printCmds.length > 0 && !S.printCmds.includes(name) && (S.catalog?.commands || []).some(c => c.name === name));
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
  el.innerHTML = items.map((c, i) => `<div class="mi ${i === S.slash.sel ? 'sel' : ''}" data-i="${i}"><b>/${esc(c.name)}</b><small>${esc(c.hint ? c.hint + ' - ' : '')}${esc((c.desc || '').slice(0, 120))}</small>${needsTerminal(c.name) ? '<span class="tag">terminal</span>' : ''}</div>`).join('');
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
function routeToTerminal(text) {
  const m = text.trim().match(/^\/([\w:.-]+)/);
  if (!m || !needsTerminal(m[1])) return false;
  toast(`/${m[1]} runs in the terminal`);
  openTerminal({ then: text.trim() });
  return true;
}

// ============================================================ send / stream
function setBusy(b) {
  document.body.classList.toggle('busy', b);
  clearInterval(S.timer);
  if (b) { S.startedAt = Date.now(); S.timer = setInterval(() => { const w = $('#workText'); if (w) w.textContent = `Working... ${Math.round((Date.now() - S.startedAt) / 1000)}s`; }, 1000); }
  else hideWorking();
  updateCache();
}
function closeStream() { if (S.es) { S.es.close(); S.es = null; } S.runId = null; }
function attachRun(runId, fromHistory) {
  closeStream();
  S.runId = runId; S.replaying = !!fromHistory; S.live = null;
  setBusy(true); showWorking();
  const es = openStream('/api/run/' + runId); S.es = es;
  es.onmessage = e => {
    const ev = JSON.parse(e.data);
    switch (ev.type) {
      case 'replayed': S.replaying = false; return;
      case 'init':
        S.runModel = ev.model;
        if (!S.current && ev.sessionId) { S.current = ev.sessionId; S.cwd = ev.cwd; CFG.lastSession = ev.sessionId; saveCfg(); loadSessions(); syncPills(); }
        return;
      case 'delta': onDelta(ev); return;
      case 'ratelimit': S.limits = ev.info; renderLimits(); return;
      case 'assistant': case 'user': { const w = $('#working'); addMessage(ev); if (w && !S.replaying) thread().appendChild(w); scrollDown(); return; }
      case 'result': {
        closeAssistant(); hideWorking();
        if (S.replaying) return;
        if (ev.isError) { thread().insertAdjacentHTML('beforeend', `<div class="errbox">${esc(ev.result || ev.subtype || 'Error')}</div>`); checkModelError(ev.result); }
        setTurnMeta(`${esc(prettyModel(S.runModel || ''))}${ev.durationMs ? ` ${GL.dot} ${(ev.durationMs / 1000).toFixed(1)}s` : ''}${ev.cost != null ? ` ${GL.dot} ${money(ev.cost)}` : ''}`);
        scrollDown(); return;
      }
      case 'error': thread().insertAdjacentHTML('beforeend', `<div class="errbox">${esc(ev.text)}</div>`); scrollDown(); checkModelError(ev.text); return;
      case 'end':
        es.close(); S.es = null; S.runId = null; S.replaying = false; S.live = null;
        $$('#thread .pending').forEach(p => p.remove()); $$('#thread .caret').forEach(c => c.classList.remove('caret'));
        setBusy(false); closeAssistant();
        if (ev.sessionId) S.current = ev.sessionId;
        afterTurn();
        if (document.hidden) { try { if (Notification.permission === 'granted') new Notification('Prompter', { body: 'Reply finished: ' + (S.meta?.title || 'session'), icon: '/icon.svg' }); } catch {} }
        return;
    }
  };
  es.onerror = () => { if (S.es === es && es.readyState === openStream.CLOSED) { S.es = null; S.runId = null; setBusy(false); } };
}
async function afterTurn() {
  await loadSessions();
  const m = S.sessions.find(x => x.id === S.current);
  if (m) { S.meta = m; S.cwd = m.cwd; document.title = `${m.title} ${GL.dot} Prompter`; }
  markSeen(S.current);
  loadPrintCmds(); loadLimits(); updateCache(); syncPills();
  setTimeout(() => loadContext(S.current, true), 300);
  const id = S.current; // a late answer must not land on a session opened meanwhile
  if (id) getJSON(`/api/session/${id}/cost`).then(c => { if (S.current !== id) return; S.cost = c; renderCost(); }).catch(() => {});
}
// If a reply fails because the model isn't available, remember it so the next reply falls back.
async function checkModelError(text) {
  const t = String(text || '');
  if (!S.lastRequested || !/model/i.test(t) || !/not (available|found|supported|allowed)|unavailable|does not exist|no access|access to|invalid model|not enabled/i.test(t)) return;
  try { await postJSON('/api/models/mark', { id: S.lastRequested, error: t.slice(0, 200) }); } catch { return; }
  await loadModels();
  const e = effectiveModel();
  if (e.fellBack) toast(`${prettyModel(e.pref)} isn't available; next reply uses ${prettyModel(e.use)}`);
}
function validateSend() { $('#sendBtn').disabled = !$('#input').value.trim() || (!S.current && !CFG.newCwd); }
async function send() {
  const text = $('#input').value;
  if (!text.trim() || S.runId) return;
  if (!S.current && !CFG.newCwd) { toggleMenu('folderMenu', true); return; }
  if (S.current && !confirmSend()) return;
  if (routeToTerminal(text)) { $('#input').value = ''; autosize(); validateSend(); return; }
  const body = { text, ...settingsBody() };
  if (S.current) { body.sessionId = S.current; body.cwd = S.cwd; } else body.cwd = CFG.newCwd;
  try { if (Notification.permission === 'default') Notification.requestPermission(); } catch {}
  let data;
  try { data = await postJSON('/api/send', body); } catch (e) { toast(e.message); return; }
  S.lastArgs = data.args;
  S.lastRequested = body.model || S.models?.settingsModel || null;
  if (S.current) { CFG.instrApplied[S.current] = curInstr(); saveCfg(); }
  $('#input').value = ''; autosize(); validateSend();
  if (!S.current) { document.body.classList.remove('home'); thread().innerHTML = ''; }
  closeAssistant(); thread().appendChild(userBubble(text)); scrollDown(true);
  attachRun(data.runId, false);
}
$('#sendBtn').onclick = send;
$('#stopBtn').onclick = stop;
function stop() { if (S.runId) { postJSON('/api/stop/' + S.runId).catch(() => {}); toast('Stopping...'); } }
function autosize() { const t = $('#input'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, innerHeight * 0.4) + 'px'; }
$('#input').addEventListener('input', () => { autosize(); validateSend(); updateSlash(true); });
$('#input').addEventListener('keydown', e => {
  if (slashKey(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});

// ============================================================ terminal
function setView(v) {
  S.view = v;
  document.body.classList.toggle('termmode', v === 'term');
  $$('#viewSeg button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  if (v === 'term') requestAnimationFrame(() => { S.doFit && S.doFit(); S.xterm && S.xterm.focus(); });
}
$('#viewSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.v === 'term') { if (S.term && !S.term.done && (S.term.sessionId === S.current || S.term.kind !== 'claude')) setView('term'); else openTerminal(); }
  else { setView('chat'); if (S.current && S.term?.sessionId === S.current) openSession(S.current); }
});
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
  t.attachCustomKeyEventHandler(ev => !(window.CMTermKey && window.CMTermKey(ev, null))); // Ctrl+Shift+C/V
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
async function openTerminal({ kind = 'claude', label, then } = {}) {
  const sessionId = kind === 'claude' ? S.current : null;
  const cwd = S.current ? S.cwd : CFG.newCwd;
  if (kind === 'claude' && !sessionId && !cwd) { toast('Choose a folder first'); toggleMenu('folderMenu', true); return; }
  setView('term');
  const t = ensureXterm();
  requestAnimationFrame(S.doFit);
  if (S.term && !S.term.done && S.term.kind === kind && S.term.sessionId === sessionId && (sessionId || S.term.cwd === cwd)) { if (then) sendToTerm(then); return; }
  if (S.term && !S.term.done) await killTerm();
  t.reset();
  const extra = kind === 'claude' ? settingsBody() : {};
  let data;
  try { data = await postJSON('/api/term', { ...extra, kind, sessionId, cwd, cols: t.cols, rows: t.rows }); }
  catch (e) { t.write(`\r\n\x1b[31m${e.message}\x1b[0m\r\n`); return; }
  const term = { id: data.termId, kind, sessionId, cwd: data.cwd || cwd, done: false, gotOutput: false, queued: then || null };
  S.term = term;
  if (sessionId) { CFG.instrApplied[sessionId] = curInstr(); saveCfg(); }
  const full = ['claude', ...(data.args || [])].join(' ');
  $('#termLabel').textContent = label || full.replace(/<\d+ chars>/g, '...') + (term.cwd ? `  ${GL.dot}  ${tilde(term.cwd)}` : '');
  $('#termLabel').title = full;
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
      if (kind !== 'claude') { loadAuth(); loadCatalog(true); loadModels(); }
      loadSessions();
    }
  };
  t.focus();
}
function sendToTerm(text) {
  if (!S.term || S.term.done) return;
  const id = S.term.id;
  postJSON(`/api/term/${id}/input`, { data: text }).then(() => setTimeout(() => postJSON(`/api/term/${id}/input`, { data: '\r' }), 150)).catch(() => {});
}
async function killTerm() { if (!S.term || S.term.done) return; await postJSON(`/api/term/${S.term.id}/kill`).catch(() => {}); S.term.done = true; S.term.es?.close(); }
$('#termRestart').onclick = async () => { const k = S.term?.kind || 'claude'; await killTerm(); S.term = null; openTerminal({ kind: k }); };
$('#termKill').onclick = async () => { const c = window.CMEndConfirm && CMEndConfirm(); if (c && !(await confirmDialog(c))) return; killTerm(); };

// Provider-specific labels, so the UI doesn't hardcode one agent.
function applyProvider() {
  const p = PROV();
  $('#input').placeholder = `Message ${p.assistantName}...  ( / for commands )`;
  const sub = $('#heroSub'); if (sub) sub.innerHTML = `New session ${GL.dot} runs your own <code>${esc(p.cliName)}</code> CLI (${esc(p.displayName)})`;
}

// ============================================================ keyboard + init
document.addEventListener('keydown', e => {
  // Keys typed into a terminal belong to the program running there (Esc in vim, Ctrl+K/B in bash).
  const inTerm = !!(e.target && e.target.closest && e.target.closest('.xterm'));
  if (e.key === 'Escape' && !inTerm) {
    if ($$('.modal.on').length) { $$('.modal.on').forEach(m => m.classList.remove('on')); return; }
    if ($$('.menu.on').length) { closeMenus(); return; }
    if (S.runId) stop();
  }
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !inTerm && e.key.toLowerCase() === 'k') { e.preventDefault(); newSession(); }
  if (mod && !inTerm && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') { e.preventDefault(); setCollapsed(!document.body.classList.contains('collapsed')); }
  if (mod && e.key === '`') { e.preventDefault(); if (S.view === 'term') setView('chat'); else if (S.term && !S.term.done) setView('term'); else openTerminal(); }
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

(async function init() {
  try { APP = await getJSON('/api/app'); } catch {}
  applyProvider();
  // Draw with the last known model list and catalog so labels don't change once they load.
  S.models = store.get('prompter.modelsCache', null);
  S.catalog = store.get('prompter.catalogCache', null);
  S.plan = store.get('prompter.planCache', null);
  syncPills(); renderLimits(); renderAccount();
  await loadSessions();
  const id = CFG.lastSession && S.sessions.some(s => s.id === CFG.lastSession) ? CFG.lastSession : null;
  if (id) openSession(id); else newSession();
  loadPrefs(); loadCatalog(); loadModels(); loadPrompts().then(() => { syncInstr(); renderSetup(); }); loadPrintCmds(); loadLimits(); loadAuth();
  setInterval(loadSessions, 5000);
  setInterval(() => { updateCache(); renderLimits(); }, 20000);
})();

// Desktop shell commands (tray / app menu): New Session.
if (window.prompter && window.prompter.onCommand) window.prompter.onCommand(name => { if (name === 'new-session') newSession(); });
