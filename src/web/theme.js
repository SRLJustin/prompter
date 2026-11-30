// Colour theme: 'system' | 'dark' | 'light' (dark is the default).
// Loaded in <head>, before the stylesheet paints, so the page never flashes the wrong theme.
// The server's prefs are the source of truth (state.json, shared by every window); this file
// mirrors the last choice in browser storage only to paint the first frame correctly.
// <html data-theme> always holds the resolved theme ('dark' or 'light'); app.css keys off it.
'use strict';

const THEME_KEY = 'prompter.theme';
const THEMES = ['system', 'dark', 'light'];
const darkQuery = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
let currentThemePref = (() => { try { const v = JSON.parse(localStorage.getItem(THEME_KEY)); return THEMES.includes(v) ? v : 'dark'; } catch { return 'dark'; } })();

function themePref() { return currentThemePref; }
function resolvedTheme() { return currentThemePref === 'system' ? (darkQuery && !darkQuery.matches ? 'light' : 'dark') : currentThemePref; }
function paintTheme() {
  const t = resolvedTheme(), root = document.documentElement;
  if (root.dataset.theme === t) return;
  root.dataset.theme = t;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = t === 'light' ? '#f3f1ea' : '#0a0807';
  // xterm and other canvas widgets read colours once; tell them to repaint.
  window.dispatchEvent(new CustomEvent('prompter-theme', { detail: t }));
}
function setTheme(pref) {
  if (!THEMES.includes(pref)) return;
  currentThemePref = pref;
  try { localStorage.setItem(THEME_KEY, JSON.stringify(pref)); } catch {}
  paintTheme();
}
if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', () => { if (currentThemePref === 'system') paintTheme(); });
paintTheme();
