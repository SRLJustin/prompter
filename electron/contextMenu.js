'use strict';
// Native context menus, used only where the page's own DOM menu can't work:
//  - editable fields in the app window (only the main process gets spellcheck suggestions),
//  - pages inside the browser pane (a separate webContents the app's DOM can't draw over),
//  - app menus that would overlap the browser pane (its view paints above the app's DOM).
//
// Items from the renderer arrive as plain data ({ id, type, label, enabled, checked, accel,
// submenu }) and are validated here; the renderer runs the chosen item itself, so nothing the
// page sends becomes a main-process action.

const { Menu, clipboard } = require('electron');

const TYPES = new Set(['normal', 'checkbox', 'radio', 'separator', 'submenu']);
const MAX_ITEMS = 80, MAX_DEPTH = 3;
const ACCEL_RE = /^[A-Za-z0-9+`\-=[\];',./\\ ]{1,40}$/;

function accelerator(a) {
  if (typeof a !== 'string' || !ACCEL_RE.test(a)) return undefined;
  return a.replace(/\bMod\b/g, 'CmdOrCtrl');
}

/** Validate renderer items into an Electron template; onPick(id) runs when one is chosen. */
function toTemplate(items, onPick, depth = 0) {
  if (!Array.isArray(items) || depth > MAX_DEPTH) return [];
  const out = [];
  for (const raw of items.slice(0, MAX_ITEMS)) {
    if (!raw || typeof raw !== 'object') continue;
    const type = TYPES.has(raw.type) ? raw.type : 'normal';
    if (type === 'separator') { out.push({ type: 'separator' }); continue; }
    const label = String(raw.label || '').slice(0, 200);
    const id = String(raw.id || '').slice(0, 120);
    if (!label) continue;
    const it = { label, enabled: raw.enabled !== false };
    if (type === 'submenu' || Array.isArray(raw.submenu)) {
      const sub = toTemplate(raw.submenu, onPick, depth + 1);
      if (!sub.length) continue;
      it.submenu = sub;
    } else {
      it.type = type;
      if (type === 'checkbox' || type === 'radio') it.checked = !!raw.checked;
      const acc = accelerator(raw.accel);
      if (acc) { it.accelerator = acc; it.registerAccelerator = false; } // display only
      it.click = () => onPick(id);
    }
    out.push(it);
  }
  // Collapse leading, trailing and doubled separators.
  return out.filter((it, i, a) => it.type !== 'separator' || (i > 0 && i < a.length - 1 && a[i - 1].type !== 'separator'));
}

function clampPos(pos, zoom) {
  const x = Number(pos && pos.x), y = Number(pos && pos.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e5 || Math.abs(y) > 1e5) return {};
  return { x: Math.round(x * zoom), y: Math.round(y * zoom) };
}

/** Show items as a native menu; resolves with the chosen id, or null when dismissed. */
function popup(win, items, pos) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    const template = toTemplate(items, id => finish(id));
    if (!template.length) return finish(null);
    const menu = Menu.buildFromTemplate(template);
    // The close callback can arrive before the click handler; give the click a moment to win.
    menu.popup({ window: win, ...clampPos(pos, win.webContents.getZoomFactor() || 1), callback: () => setTimeout(() => finish(null), 60) });
  });
}

/** Spelling + edit roles for an editable field, shared by the app window and browser-pane pages. */
function editSection(wc, p) {
  const out = [];
  if (p.misspelledWord) {
    const sugg = (p.dictionarySuggestions || []).slice(0, 5);
    for (const s of sugg) out.push({ label: s, click: () => wc.replaceMisspelling(s) });
    if (!sugg.length) out.push({ label: 'No suggestions', enabled: false });
    out.push({ label: `Add "${String(p.misspelledWord).slice(0, 40)}" to dictionary`, click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
    out.push({ type: 'separator' });
  }
  const f = p.editFlags || {};
  out.push(
    { label: 'Undo', role: 'undo', enabled: f.canUndo !== false },
    { label: 'Redo', role: 'redo', enabled: f.canRedo !== false },
    { type: 'separator' },
    { label: 'Cut', role: 'cut', enabled: !!f.canCut },
    { label: 'Copy', role: 'copy', enabled: !!f.canCopy },
    { label: 'Paste', role: 'paste', enabled: !!f.canPaste },
    { label: 'Paste as plain text', role: 'pasteAndMatchStyle', enabled: !!f.canPaste },
    { label: 'Select all', role: 'selectAll', enabled: f.canSelectAll !== false },
  );
  return out;
}

/**
 * The app window's own native menu: editable fields get spelling, edit roles and the field's
 * "app extras" (registered by the renderer on focus); with developer items allowed, any other
 * unhandled right-click (Shift+right-click) offers Inspect element.
 * @param {{ win, devAllowed: () => boolean }} o
 */
function attachAppMenus({ win, devAllowed }) {
  const wc = win.webContents;
  let extras = { fieldId: null, items: [] };
  wc.on('context-menu', (_e, p) => {
    const tpl = [];
    if (p.isEditable) {
      tpl.push(...editSection(wc, p));
      const ex = extras.fieldId ? toTemplate(extras.items, id => wc.send('prompter:ctxmenu-invoke', { fieldId: extras.fieldId, itemId: id })) : [];
      if (ex.length) tpl.push({ type: 'separator' }, ...ex);
    }
    if (devAllowed()) {
      if (tpl.length) tpl.push({ type: 'separator' });
      tpl.push({ label: 'Inspect element', click: () => wc.inspectElement(p.x, p.y) });
    }
    if (tpl.length) Menu.buildFromTemplate(tpl).popup({ window: win });
  });
  return {
    setExtras(fieldId, items) {
      extras = { fieldId: typeof fieldId === 'string' && fieldId.length <= 64 ? fieldId : null, items: Array.isArray(items) ? items.slice(0, MAX_ITEMS) : [] };
    },
  };
}

module.exports = { toTemplate, popup, editSection, attachAppMenus, accelerator, clipboard };
