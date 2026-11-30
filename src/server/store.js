'use strict';
// Prompter's own persisted state (pins, archive, prefs, model checks, plan usage), kept in
// <dataDir>/state.json. Never inside the app bundle, which is read-only when packaged.

const fs = require('fs');
const path = require('path');

const DEFAULTS = () => ({ rateLimit: null, pins: [], pinnedAt: {}, archived: [], modelStatus: {}, prefs: {} });
const DEFAULT_PREFS = { unpinAfterHours: 24, autoTrust: true };

function createStore(dataDir) {
  const file = path.join(dataDir, 'state.json');
  let state = DEFAULTS();
  try { state = Object.assign(state, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch {}
  state.pinnedAt = state.pinnedAt || {};
  state.prefs = Object.assign({}, DEFAULT_PREFS, state.prefs || {});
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

  return { get state() { return state; }, file, save, setListFlag, expirePins };
}

module.exports = { createStore };
