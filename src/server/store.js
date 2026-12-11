'use strict';
// Prompter's own persisted state (pins, archive, prefs, model checks, plan usage), kept in
// <dataDir>/state.json. Never inside the app bundle, which is read-only when packaged.

const fs = require('fs');
const path = require('path');

const DEFAULTS = () => ({ rateLimit: null, rateLimits: {}, pins: [], pinnedAt: {}, tops: [], topAt: {}, archived: [], modelStatus: {}, prefs: {}, trash: {}, subchats: {}, usage: {} });
// theme: a colour theme id from src/web/theme.js (THEMES). mode: 'system' | 'dark' | 'light',
// used by themes that have both variants. cacheWarn: what the cold-cache warning shows ('both' =
// % of plan limit with $ in brackets, 'pct', 'usd', 'off'). confirmAboveTokens: ask for a second
// Send when a cold reply re-sends at least this many tokens (0 = never ask).
// compactAtTokens: the size a conversation may reach before the provider compacts it by itself
// (0 = the model's whole context window; each provider applies it its own way, see buildTurn).
// contextWarnTokens: the chat box warns of the price of each step above this size (0 = never).
// editorCommand: argv template for "Open in editor" ({path} {line} {col}); empty = VS Code if
// installed. searchEngineUrl: the query is appended URL-encoded. showDevItems: Inspect element
// and developer tools in context menus of packaged builds. mcpServer: give every agent CLI run
// Prompter's built-in MCP tools (browser pane, terminal pane, notifications; docs/MCP.md).
// agentWindowControl: let session agents (per-run grants) use the app_* input tools too; off by
// default, so only MCP clients the user connects with `prompter --mcp` can drive the window.
// costShow: what the conversation-cost chip shows (same values as cacheWarn). sessionOrder:
// the sidebar's dragged order of session ids per group key. topOrder: the dragged order of Active,
// Favourites and the pinned folders (pinnedFolders: group keys); the other folders go by their number
// of chats. groupOrder: the old group order, no longer read.
// sideWidth / rightWidth: dragged sidebar widths in CSS px (absent = default). rightOpen: the
// right sidebar's last state; rightSidebar: 'last' (restore it), 'show' or 'hide' at startup.
// defaultProvider: the provider new sessions start with (absent = the first one that is on).
// keepAwake: keep the computer from sleeping while a chat turn runs or a wake-up waits (the display
//   may still sleep; it does not count as user activity, so other apps still go idle).
// keepAwakeWarm: with keepAwake, also while a session's prompt cache is warm and auto-compact has
//   yet to compact it (so the compaction is not missed while the machine sleeps).
// autoCompact: compact an idle session shortly before its prompt cache expires (autocompact.js).
// agentDelegation: sessions may hand work to agents of the other providers (agent_run tool).
// statsOtherHomes: the lifetime stats also count the CLIs' chats in other user folders (statsImport.js).
const DEFAULT_PREFS = { keepAwake: true, keepAwakeWarm: true, statsOtherHomes: true, autoCompact: true, autoTitle: true, agentDelegation: true, syncUpstream: true, mcpServer: true, unpinAfterHours: 24, autoTrust: true, theme: 'roelite', mode: 'system', cacheWarn: 'both', costShow: 'both', groupOrder: [], topOrder: [], pinnedFolders: [], sessionOrder: {}, confirmAboveTokens: 50000, compactAtTokens: 0, contextWarnTokens: 400000, editorCommand: '', searchEngineUrl: 'https://duckduckgo.com/?q=', showDevItems: false, agentWindowControl: false, rightOpen: false, rightSidebar: 'last' };

function createStore(dataDir) {
  const file = path.join(dataDir, 'state.json');
  let state = DEFAULTS();
  // No state file yet: Prompter's first start with this data folder (providers/index.js seeds which providers are on).
  const fresh = !fs.existsSync(file);
  try { state = Object.assign(state, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch {}
  state.pinnedAt = state.pinnedAt || {};
  // pins = Favourites (the sidebar's top group); tops = chats pinned to the top of their own folder.
  if (!Array.isArray(state.tops)) state.tops = [];
  state.topAt = state.topAt && typeof state.topAt === 'object' ? state.topAt : {};
  if (!state.trash || typeof state.trash !== 'object' || Array.isArray(state.trash)) state.trash = {};
  state.prefs = state.prefs && typeof state.prefs === 'object' ? state.prefs : {};
  // Before colour themes, prefs.theme held the mode (system / dark / light) of the one palette.
  if (['system', 'dark', 'light'].includes(state.prefs.theme)) { state.prefs.mode = state.prefs.theme; state.prefs.theme = 'roelite'; }
  state.prefs = Object.assign({}, DEFAULT_PREFS, state.prefs);
  // Older versions stored the CLI's raw rate-limit payloads (fractions and integers mixed);
  // only the normalized { windows } shape is understood now.
  if (state.rateLimit && !Array.isArray(state.rateLimit.windows)) state.rateLimit = null;
  if (!state.rateLimits || typeof state.rateLimits !== 'object' || Array.isArray(state.rateLimits)) state.rateLimits = {};
  for (const [k, v] of Object.entries(state.rateLimits)) if (!v || !Array.isArray(v.windows)) delete state.rateLimits[k];
  for (const id of state.pins) if (!state.pinnedAt[id]) state.pinnedAt[id] = Date.now();

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
      fs.renameSync(tmp, file);
    } catch {}
  }

  function setListFlag(key, id, on) {
    const list = state[key].filter(x => x !== id);
    if (on) list.unshift(id);
    state[key] = list;
    if (key === 'pins') { if (on) state.pinnedAt[id] = Date.now(); else delete state.pinnedAt[id]; }
    if (key === 'tops') { if (on) state.topAt[id] = Date.now(); else delete state.topAt[id]; }
    save();
  }

  // Pins drop off after a stretch with no activity (no new messages since the later of the last
  // activity and the pin). 0 hours = never.
  function expirePins(list) {
    const hrs = Number(state.prefs.unpinAfterHours) || 0;
    if (!hrs) return;
    const cutoff = Date.now() - hrs * 3600e3;
    const mtime = new Map(list.map(s => [s.id, s.mtime]));
    const keep = state.pins.filter(id => Math.max(mtime.get(id) || 0, state.pinnedAt[id] || 0) >= cutoff || !mtime.has(id) && (state.pinnedAt[id] || 0) >= cutoff);
    if (keep.length !== state.pins.length) {
      for (const id of state.pins) if (!keep.includes(id)) delete state.pinnedAt[id];
      state.pins = keep; save();
    }
  }

  // Where trashed transcripts went, so Delete can be undone. Only the newest 300 are kept.
  function rememberTrash(id, from, to, provider = null) {
    state.trash[id] = { from, to, at: Date.now(), ...(provider ? { provider } : {}) };
    const ids = Object.keys(state.trash);
    if (ids.length > 300) for (const k of ids.sort((a, b) => state.trash[a].at - state.trash[b].at).slice(0, ids.length - 300)) delete state.trash[k];
    save();
  }
  function forgetTrash(id) { if (state.trash[id]) { delete state.trash[id]; save(); } }

  return { get state() { return state; }, file, fresh, save, setListFlag, expirePins, rememberTrash, forgetTrash };
}

module.exports = { createStore, DEFAULT_PREFS };
