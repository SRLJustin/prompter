# Themes

Prompter's colours come from one place: `src/web/themes.css`. Every other UI file (`app.css`,
`index.html`, the scripts) uses theme tokens (`var(--accent)`, `var(--surface)` and so on) and
contains no colour values. `test/themes.test.js` enforces this.

## Settings

- **Theme**: RoeLite (default: neutral near-black surfaces, parchment text and gold, with clearly
  stepped layers for contrast), Claude, Midnight, Paper, High contrast, Nord, Solarized.
- **Mode**: System / Dark / Light. Only themes with both variants (Claude, Solarized) use it; the
  others have one variant and Settings shows the Mode switch as fixed to it.

Both are stored in the back end's prefs (`state.json`: `theme`, `mode`), so every window agrees.
`src/web/theme.js` runs in `<head>` and sets `<html data-theme="<id>" data-mode="dark|light">`
before the first paint (it keeps a copy of the last choice in browser storage for that). In the
desktop app it also tells the main process, which sets the window background and the native title
bar (`nativeTheme.themeSource`) to match. Open terminals are recoloured live.

## Adding a theme

1. In `src/web/theme.js`, add an entry to `THEMES`:

   ```js
   ocean: { label: 'Ocean', note: 'One-line description', variants: { dark: { bg: '#0b1d26' } } },
   ```

   `variants` lists `dark`, `light` or both. Each `bg` must equal that variant's `--bg2`; it paints
   the window before the stylesheet loads.

2. In `src/web/themes.css`, copy a whole existing block and change the values. A theme with one
   variant uses `[data-theme="ocean"] { ... }`; a theme with both uses one block per variant:
   `[data-theme="ocean"][data-mode="dark"] { ... }` and `[data-theme="ocean"][data-mode="light"] { ... }`.
   Set `color-scheme` to the variant.

3. Nothing else to register: the back end validates the Theme setting against `THEMES`
   in `theme.js`, and Settings lists every entry.

4. Run `npm test`. It checks that every variant has a block, the block defines every required
   token, `bg` matches `--bg2`, and that no other file contains colour values.

Use only colours that belong to the new theme. Don't reach into another theme's block.

## Required tokens

| Group | Tokens | Used for |
| --- | --- | --- |
| Scheme | `color-scheme` | `dark` or `light`: native form controls and scrollbars |
| Surfaces | `--bg`, `--bg2`, `--bg-grad`, `--side`, `--surface`, `--inset`, `--raised`, `--overlay` | page (`--bg2` plus optional `--bg-grad`, or `none`), sidebar, cards and bubbles, wells (inputs, code areas, segmented controls), popovers, modal backdrop |
| Text | `--text`, `--text2`, `--muted`, `--placeholder` | body, secondary, meta and hints, input placeholders |
| Lines | `--border`, `--border2` | hairlines; stronger borders (menus, modals, scrollbar thumb, focused composer) |
| Accent | `--accent`, `--accent2`, `--onAccent`, `--accentText` | actions (Send, New session, selected chips, checks, the active-session mark, caret, keyboard focus); hover shade; text on accent fills; accent used as text (must be readable on `--surface`) |
| Highlight | `--gold`, `--gold2`, `--goldText` | favourites, plan-usage bars, step chevrons, pane tab marker; lighter shade; brand name, headings in Settings, step titles, code language label |
| Code | `--code`, `--codeText`, `--codeBar` | code blocks and tool output, their text, code block header bar |
| Status | `--ok`, `--warn`, `--err`, `--info`, `--onErr` | success, warnings (cache bar, plan bars near the limit), errors and danger, info; text on an `--err` fill |
| Diff | `--addFg`, `--delFg` | added and removed line text |
| Shadows | `--shadow-sm`, `--shadow`, `--shadow-lg` | segmented controls; cards and the composer; menus and modals |
| Toast | `--toastBg`, `--toastFg` | the toast at the bottom |
| Logo | `--logoBg` | the inline brand logo's square (its cards use `--logoCard`, default `--accent`) |
| Syntax | `--syn-keyword`, `--syn-string`, `--syn-number`, `--syn-title`, `--syn-comment`, `--syn-type`, `--syn-attr`, `--syn-variable`, `--syn-meta`, `--syn-regexp`, `--syn-symbol` | highlight.js classes in code blocks |
| Terminal | `--term-black` ... `--term-white`, `--term-bright-black` ... `--term-bright-white` (16) | the xterm ANSI palette (terminal view and terminal pane) |
| Context usage | `--cat-system-prompt`, `--cat-system-tools`, `--cat-system-tools-deferred`, `--cat-custom-agents`, `--cat-memory-files`, `--cat-skills`, `--cat-messages`, `--cat-mcp-tools`, `--cat-autocompact-buffer` | the context popover's bar and legend |

## Derived tokens

These are computed from the required ones in the derived block at the top of `themes.css`. A theme
may set any of them to override the formula (for example the Claude theme uses the Claude Deck's
own solid hover and user-bubble colours).

| Token | Default |
| --- | --- |
| `--hover`, `--active` | `--text` at 4.5% / 7.5% (neutral, calm hover and selected rows) |
| `--accentSoft` | `--accent` at 14% (selected chips and theme card) |
| `--userBg`, `--userBorder` | `--surface` tinted 8% with `--accent`; `--accent` at 16% |
| `--selection` | `--accent` at 24% (text selection) |
| `--focus` | 1px ring of `--accent` at 40% (keyboard focus on buttons, rows and menu items; text fields never get a ring) |
| `--addBg`, `--delBg` | `--ok` / `--err` at 13% |
| `--glass` | `--raised` at 94% (menus, behind a backdrop blur) |
| `--link`, `--linkHover` | `--accentText`, `--accent` |
| `--toastHover` | `--toastFg` at 12% (Undo button in the toast) |
| `--paneHi` | `--text` at 3% (top highlight on pane bars) |
| `--term-bg`, `--term-fg`, `--term-cursor`, `--term-selection` | `--code`, `--codeText`, `--accent`, `--selection` |
| `--logoCard`, `--logoInk` | `--accent`, `--logoBg` |

## Interaction states

All themes keep the same calm states (see the end of `app.css`): neutral hover and hairline
borders, the accent only as small marks, no focus ring on text fields, and the composer box only
lightens its border (`--border2`) when focused. High contrast is the exception by design: solid
borders and a 2px focus ring.

## The app icon

`src/web/icon.svg` is the original Claude Deck logo and keeps its own colours in every theme (it is
the favicon, the window and installer icon, and notifications). After changing it, run
`npm run icons` to regenerate `build/icon.png` and `build/icons/`. The logo in the sidebar and on
the new-session screen is an inline copy that takes the theme's `--logoBg` and `--logoCard`.

## Code view

The Code view's editor takes its colours from the theme as well: with "Match Prompter theme"
(Editor settings, Colours) its surface, text and syntax colours are built from the tokens above
(`--bg`, `--codeText`, the `--syn-*` tokens), so a new theme needs nothing extra. Git's status
colours (`--cg-*`) and the file-type badges (`--fic-*`) are derived from the theme's terminal
palette and can be overridden per theme. The JetBrains schemes offered next to it are the
`[data-code-theme]` blocks at the end of `themes.css` (the `--ce-*` tokens); add a block there
and an entry in `THEMES` in `src/web/code/editor.js` for another scheme.
