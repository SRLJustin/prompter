'use strict';
// Remembers the app window's size, position and maximized state between launches, in
// <userData>/desktop.json.

const fs = require('fs');
const path = require('path');
const { screen } = require('electron');

function createDesktopState(dir) {
  const file = path.join(dir, 'desktop.json');
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { data = {}; }
  // Versions with a local HTTP server kept its port here; the UI's browser storage lived under
  // http://127.0.0.1:<port>. Handed out once (main.js copies that storage over), then dropped.
  const legacyPort = Number(data.port) > 1024 && Number(data.port) < 65536 ? Number(data.port) : null;

  function save() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, file);
    } catch {}
  }

  /** Saved bounds, if they still land on a connected display. */
  function windowBounds(defaults) {
    const b = data.window;
    if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return { ...defaults };
    const out = { width: Math.max(640, b.width), height: Math.max(440, b.height) };
    if (Number.isFinite(b.x) && Number.isFinite(b.y)) {
      const visible = screen.getAllDisplays().some(d => {
        const a = d.workArea;
        return b.x + 80 > a.x && b.x < a.x + a.width - 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 40;
      });
      if (visible) { out.x = b.x; out.y = b.y; }
    }
    return out;
  }

  function track(win) {
    let t = null;
    const capture = () => {
      if (win.isDestroyed()) return;
      const maximized = win.isMaximized() || win.isFullScreen();
      const b = maximized ? (data.window || win.getNormalBounds()) : win.getBounds();
      data.window = { x: b.x, y: b.y, width: b.width, height: b.height, maximized };
    };
    const later = () => { clearTimeout(t); t = setTimeout(() => { capture(); save(); }, 400); };
    for (const ev of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, later);
    win.on('close', () => { clearTimeout(t); capture(); save(); });
  }

  return {
    windowBounds,
    legacyPort,
    forgetLegacyPort: () => { if ('port' in data) { delete data.port; save(); } },
    wasMaximized: () => !!(data.window && data.window.maximized),
    track,
    get: k => data[k],
    set: (k, v) => { data[k] = v; save(); },
  };
}

module.exports = { createDesktopState };
