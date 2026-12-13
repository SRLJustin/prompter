# Context menus

Every object in Prompter that you can act on has a right-click menu. The first item is usually the object's click action, so right-clicking never leads nowhere. This page describes how the menus are built, so contributors can add items or surfaces.

## Opening a menu

| How | Where |
| --- | --- |
| Right-click | Everywhere |
| Shift+F10 or the ContextMenu key | The focused element: sidebar sessions, messages (`role="article"`), code blocks, tool rows, tabs |
| Long-press | Touch screens (Chromium's own long-press, with a 550 ms fallback timer) |
| `...` / `+` buttons | Sidebar sessions (`...`), the composer's insert menu (`+`) |
| Shift+right-click | Escape hatch: Inspect element in development builds or with the `showDevItems` pref |

Inside a menu: Up/Down, Home/End, Right opens a submenu, Left closes it, Enter/Space activates, Escape closes one level (focus returns to the invoking element), Tab closes, letters jump to the next item that starts with them.

## Structure (`src/web/contextmenu/`)

| File | Contents |
| --- | --- |
| `menu.js` | `CM`: item model, provider registry, resolver, DOM renderer (reuses `#cmenu` and the `.mi`/`.msep` styles), keyboard, touch, positioning, native routing, editable-field extras. |
| `actions.js` | `CMA`: shared item groups (selection, link, path), quoting into the composer, forking, opening files, the path-existence cache. Also the global link and selection overlays, the image menu (images in messages, image attachments, the image inspector: Open, Copy image, Copy path, Save image as, Show in folder) and Ctrl/Cmd+Shift+L. |
| `sidebar.js` | Sessions (single and bulk), group headers, Show more, blank sidebar, Chat/Terminal toggle, plan usage, account. Keyboard model of the session list. |
| `thread.js` | User messages, replies, code blocks, inline code and paths, tool rows, step groups, diffs, thinking, notices, errors, reply footers. Reply details dialog, Edit and resend. |
| `../dictation.js` | Right-clicking the microphone opens the local model picker directly. |
| `composer.js` | Composer extras, the pills under the composer, the cache warning, the search box, settings and advanced-options dialogs, the instructions viewer, the new-session screen. |
| `panes.js` | Session terminal, terminal-pane tabs and shells, browser-pane tabs, URL bar and navigation buttons. |

### Items

```js
{ id, type: 'normal'|'checkbox'|'radio'|'separator'|'header', label, sub, icon, accel,
  enabled, hint, visible, checked, danger, electronOnly, confirm, submenu, run(ctx) }
```

- Items that make no sense for the object are hidden (`visible: false`); items that apply but can't run right now are disabled with a `hint` (shown as the tooltip, and as a toast when chosen).
- `electronOnly` items need the desktop bridge (`window.prompter`); they are hidden, never shown disabled, if it is missing.
- `accel` is display only and must name a shortcut that really works in that place. `Mod` is Ctrl, or Cmd on macOS.
- `submenu` can be a function (built when opened, may be async).
- `confirm` (object or function returning one, or null for no confirmation) shows the in-app confirmation dialog first.
- Separators are collapsed automatically (leading, trailing, doubled).

### Providers

```js
CM.register('codeblock', {
  match: target => target.closest('#thread pre.codeblock'),
  kind: 'surface',      // or 'overlay' (link, inline path, selection)
  priority: 60,
  label: 'Code block',  // menu aria-label, and the title when used as a submenu
  build: ctx => [ /* items */ ],
});
```

On right-click every provider whose `match` returns an element takes part. Overlays come first (link, inline code/path, selection). The innermost surface gives the main items; the next enclosing surface is added as one trailing submenu (for example a code block's menu ends with `Message >`). When an overlay applies, the surface's own items move into a trailing submenu too, so menus stay short. Set `ancestor: false` on a surface that should never be offered that way.

`ctx` holds `target`, `el` (what `match` returned), `x`, `y`, `source` (`mouse`, `keyboard`, `touch`, `button`), `selection`, `link` and `session`.

### Native menus (desktop app)

The DOM menu is used everywhere it can be drawn. Native Electron menus are used only where it can't:

- **Editable fields** (`#input`, `#search`, `#setText`, `#browserUrl`): the renderer doesn't handle them, so Chromium's own context-menu event reaches the main process with spelling suggestions. `electron/contextMenu.js` builds spelling, Add to dictionary, the edit roles, and the field's extras. Fields mark themselves with `data-ctx-field` and register extras with `CM.field(id, build)`; the renderer pushes them on focus and as the field changes, and runs the chosen one.
- **Browser-pane pages**: built in `electron/browserPane.js` from Chromium's parameters (link, image, media, selection, editable, page, developer sections). "Ask Claude about..." is sent to the app window and quoted into the composer.
- **Menus over the browser pane**: the pane's native view paints above the app's DOM, so a DOM menu whose rectangle would overlap it is serialized and shown with `prompter.menu.popup()` instead.

Items cross the bridge as plain data and are validated in the main process (types, label and id length, accelerator characters, depth 3, 80 items per level). The main process never runs an action named by the page: it returns the chosen item's id and the renderer runs it.

## Safety

| Action | Treatment |
| --- | --- |
| Delete session(s) | Confirm, then Undo (restore from Prompter's trash) |
| Archive, unpin all, clear draft | No confirm; Undo toast |
| Archive all in a folder (2+) | Confirm with count; Undo |
| Run in terminal (code block, Bash tool) | Always confirm, showing the command and folder; red when it looks destructive (`rm -rf`, `sudo`, `git push --force`, `curl ... \| sh`, ...) |
| Paste into terminal | Uses bracketed paste; several lines into a shell ask first |
| Close or kill a terminal tab with a program running | Confirm naming the program |
| Switch to Bypass permissions, or make it the default | Confirm |
| Open with default app | Never for executables or scripts (exec bit, or `.exe .bat .cmd .ps1 .js .sh .app .desktop ...`): the back end's `/api/open` and the main process's shell calls both refuse and reveal the file instead |
| Open links | Only http(s) and mailto leave the app; other schemes only offer Copy |
| Save code, pages, images | Always through a save dialog |
| Inspect element / developer tools | Development builds, or with the `showDevItems` pref |

## Server endpoints used by the menus

| Endpoint | Purpose |
| --- | --- |
| `GET /api/session/<id>` | Messages now include `uuid`, `parentUuid`, `requestId`. |
| `POST /api/session/<id>/fork { atUuid?, title? }` | Copy a session (optionally only up to one message: its parentUuid chain, stopping at a compact boundary) into a new session file. 409 while the session is busy. |
| `POST /api/session/<id>/restore` | Undo Delete: moves the transcript back from Prompter's trash. Both paths are checked. |
| `GET /api/session/<id>/export?format=md\|jsonl` | Transcript as Markdown or the raw JSON lines. |
| `GET /api/session/<id>/file` | Transcript path (Show transcript file, desktop). |
| `POST /api/sessions/bulk { ids, action }` | pin, unpin, archive, unarchive, trash, restore for up to 500 sessions. |
| `POST /api/open { path \| special, cwd?, mode, line?, col? }` | `default`, `reveal` or `editor`. `special`: `trash`, `settings`, `settingsBackup`, `dataDir`. Relative paths need a `cwd`. |
| `POST /api/paths/stat { cwd, paths }` | Metadata for up to 200 paths (exists, directory, executable, under the folder); no contents. |
| `GET /api/term/<id>/info`, `POST /api/term/<id>/signal { signal }` | Terminal tab details (pid, foreground program, folder); SIGINT (sent as Ctrl+C), SIGTERM, SIGKILL. |
| `POST /api/prefs` | Adds `editorCommand` (argv template with `{path}`, `{line}`, `{col}`; default VS Code when installed), `searchEngineUrl` (http(s)), `showDevItems`. |

## Not done yet

- Terminal Find and clickable links in terminals (needs `@xterm/addon-search` and `@xterm/addon-web-links`).
- Preview of HTML/SVG code blocks in the browser pane (the pane only loads http(s) pages on purpose).
- Split terminals, reverting a single edit, media controls in browser-pane pages, read-only subagent transcripts.
- F6 to cycle focus between regions.
- `POST /api/paths/locate` (line numbers for Edit diffs) and `GET /api/session/<id>/subagent/<agentId>`: both optional in the spec; diff menus open the file without a line, and subagent transcripts have no viewer yet.
- Mod+W to close a terminal or browser tab: on macOS the app menu's Cmd+W closes the window, so the shortcut would clash. Tabs close from their menus and buttons.
- Mod+Shift+F (terminal Find): waits for the search addon above.
- Forked sessions don't carry over the CLI's file-history backups (they are stored per session id), so the CLI's own `/rewind` in a fork can restore the conversation but not file contents from before the fork. The original session is unchanged.
