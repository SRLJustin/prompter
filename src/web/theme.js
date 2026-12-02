// Colour themes: which themes exist, and applying the Theme + Mode settings to the page.
//
// Theme: one of THEMES below (colours live in themes.css, one block per theme and variant).
// Mode: 'system' | 'dark' | 'light'. It only matters for themes that have both variants;
// a theme with one variant always uses it.
//
// Loaded in <head>, before the stylesheets paint, so the page never flashes the wrong theme.
// The server's prefs are the source of truth (state.json, shared by every window); this file
// mirrors the last choice in browser storage only to paint the first frame correctly.
// <html data-theme="<id>" data-mode="dark|light"> holds the theme and the resolved variant.
//
// Also loaded by Node (electron/main.js for the window colour, the server to validate prefs),
// so everything that touches the DOM only runs in a browser.
'use strict';

// bg: the page background of each variant (themes.css --bg2), used for the native window
// colour and <meta name="theme-color"> before the stylesheet has loaded.
// test/themes.test.js checks that these match themes.css.
const THEMES = {
  roelite: { label: 'RoeLite', note: 'Warm black and gold, from the RoeLite design system', variants: { dark: { bg: '#151412' } } },
  claude: { label: 'Claude', note: 'Warm greys and Claude orange, the original Claude Deck look', variants: { dark: { bg: '#262624' }, light: { bg: '#faf9f5' } } },
  midnight: { label: 'Midnight', note: 'Cool neutral dark with a blue accent', variants: { dark: { bg: '#0e1117' } } },
  paper: { label: 'Paper', note: 'Clean neutral light with ink-blue accents', variants: { light: { bg: '#f7f7f5' } } },
  oled: { label: 'OLED', note: 'True black everywhere (pixels off), RoeLite gold accent', variants: { dark: { bg: '#000000' } } },
  contrast: { label: 'High contrast', note: 'Black and white, strong borders, yellow accent', variants: { dark: { bg: '#000000' } } },
  nord: { label: 'Nord', note: 'The Nord palette: polar night and frost blue', variants: { dark: { bg: '#2e3440' } } },
  solarized: { label: 'Solarized', note: 'Ethan Schoonover\'s Solarized, blue accent', variants: { dark: { bg: '#002b36' }, light: { bg: '#fdf6e3' } } },
};
const THEME_DEFAULT = 'roelite';
const MODES = ['system', 'dark', 'light'];
const MODE_DEFAULT = 'system';

/** The variants a theme has, dark first. */
function themeVariants(id) { return Object.keys((THEMES[id] || THEMES[THEME_DEFAULT]).variants); }
/** Resolve the variant to paint: the Mode when the theme has it, else the theme's only one. */
function resolveVariant(id, mode, systemDark) {
  const v = themeVariants(id);
  if (v.length === 1) return v[0];
  const want = mode === 'system' || !MODES.includes(mode) ? (systemDark ? 'dark' : 'light') : mode;
  return v.includes(want) ? want : v[0];
}
function themeBackground(id, variant) { const t = THEMES[id] || THEMES[THEME_DEFAULT]; return (t.variants[variant] || Object.values(t.variants)[0]).bg; }

if (typeof module === 'object' && module.exports) module.exports = { THEMES, THEME_DEFAULT, MODES, MODE_DEFAULT, themeVariants, resolveVariant, themeBackground };

// ---------------------------------------------------------------- browser only
const APPEARANCE_KEY = 'prompter.appearance';
const darkQuery = typeof window !== 'undefined' && window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
let currentAppearance = (() => {
  const a = { theme: THEME_DEFAULT, mode: MODE_DEFAULT };
  if (typeof localStorage === 'undefined') return a;
  try {
    const v = JSON.parse(localStorage.getItem(APPEARANCE_KEY));
    if (v && THEMES[v.theme]) a.theme = v.theme;
    if (v && MODES.includes(v.mode)) a.mode = v.mode;
    else {
      // Before themes there was only the mode, stored under prompter.theme.
      const old = JSON.parse(localStorage.getItem('prompter.theme'));
      if (MODES.includes(old)) a.mode = old;
    }
  } catch {}
  return a;
})();

/** { theme, mode } as chosen in Settings. */
function appearance() { return { ...currentAppearance }; }
/** The variant being painted ('dark' or 'light'). */
function resolvedVariant() { return resolveVariant(currentAppearance.theme, currentAppearance.mode, !darkQuery || darkQuery.matches); }
function paintTheme() {
  const root = document.documentElement, theme = currentAppearance.theme, mode = resolvedVariant();
  if (root.dataset.theme === theme && root.dataset.mode === mode) return;
  root.dataset.theme = theme;
  root.dataset.mode = mode;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = themeBackground(theme, mode);
  // Desktop app: match the native window background and title bar (electron/main.js).
  if (window.prompter && window.prompter.setTheme) window.prompter.setTheme(currentAppearance).catch(() => {});
  // xterm and other canvas widgets read colours once; tell them to repaint.
  window.dispatchEvent(new CustomEvent('prompter-theme', { detail: { theme, mode } }));
}
/** Apply a theme and/or mode (either may be omitted); unknown values are ignored. */
function setAppearance({ theme, mode } = {}) {
  if (THEMES[theme]) currentAppearance.theme = theme;
  if (MODES.includes(mode)) currentAppearance.mode = mode;
  try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(currentAppearance)); } catch {}
  paintTheme();
}
if (typeof document !== 'undefined') {
  if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', () => paintTheme());
  paintTheme();
}
