---
name: web-ui
description: Change what Prompter's window looks like or does - "the sidebar", "the message box", "a button for", "context menu", "the settings page", "split view", "the git view", "a tooltip", "looks wrong", "change the colour", themes, icons, layout. Where each part of the UI is in a large file, the rules its source follows, and how to look at the result.
argument-hint: "[the part of the window]"
---

# web-ui

Plain JS and CSS, no build step, served to the window from `src/web/`.

## Where things live
- `src/web/app.js`: the chat, sidebar, composer, settings, queue. Some lines are 1500 characters long: never
  read it whole. `node .claude/tools/atlas.js sections [text]` lists its marked sections with lines,
  `atlas fn <name>` finds a function; then Read with an offset. State is the object `S`; `$` and `$$` query.
- `src/web/helpers.js`: shared helpers and `GL`, the table of glyphs. `src/web/transport.js`: calls to the back
  end (`atlas routes [text]` lists them, in `src/server/routes.js`).
- `src/web/panes.js` (terminal and browser panes; the browser's main-process side is `electron/browserPane.js`), `src/web/git.js` and `src/web/git.css`, `src/web/split.js`,
  `src/web/providers.js` (provider settings), `src/web/resize.js`, `src/web/updates.js`,
  `src/web/contextmenu/` (`docs/CONTEXT-MENUS.md`).
- Provider install buttons: `installHtml` in `providers.js` shows the command from `src/server/install.js`, and `installTool` in `app.js` opens the terminal.
- Terminal copy/paste keys (all xterms): `window.CMTermKey` in `src/web/contextmenu/panes.js`; plain Ctrl+V stays off in agent and shell terminals (the CLI reads it for image paste).
- Tab strips (`#browserTabs`, `#dockTabs`) are redrawn on every state push, so they take clicks through `tabClicks` in `panes.js` (press and release matched by tab id), never a `click` listener. Test with `Input.dispatchMouseEvent` press, wait, release on a page that changes its title on a timer.
- Both panes' top bar is `.panebar` (`index.html`): tabs are `.ptab` with a close button `.px` (drawn in `panes.js`), its buttons `.iconbtn.sm`; sizes in `app.css` ("side panes"), shared by the terminal and browser strips. Trap: in a headless test copy the right sidebar is hidden (rects are 0): read `getComputedStyle` or enlarge the window.
- The browser pane must not take the keyboard on a load: `giveBack` in `electron/browserPane.js` hands focus back to the window's page (deferred: a refocus from inside the `focus` event is lost). To test it the copy's window must hold OS focus (`win.isFocused()` in its main process).
- The Git view's back end: `src/server/git/` (`routes.js` for `/api/git/*`, `service.js` for every git and gh call,
  `parse.js` for their output; `test/git-parse.test.js`).
- A session's repositories: `WS.repos()` in `workspace.js`, from `/api/git/session-repos` (`sessionRepos` in
  `src/server/git/service.js`, which also returns every nested repo). With a session open `repos()` is only
  `inFront()`: the folder's own (`own`), committed in (`S.commits`), edited or `cd`'d into outside the folder
  (`S.edited`) or inside a nested one (`S.touched`; `noteEdit`/`noteCd` in `app.js`). Untouched nested repos are not
  listed (trap: a parent folder can hold many sibling repos); `all()` has them. Order: most commits to push first (`byAhead`); `gitTarget()` opens that one.
  A file opens in the Code view through `CMA.openCode` (`contextmenu/actions.js`); there is no external editor (`/api/open` modes: `default`, `reveal`). Without a session: all, folded behind
  "Show n more". A linked worktree has `worktreeOf`: tagged in the lists and on the folder button (`syncFolder`).
  Trap: `real('')` in service.js must stay null; `realpathSync('')` is the app's own cwd (~), listed as a branchless repo named after the user.
- The session sidebar hides itself in a session's Code/Git views (`syncViewSide` in `app.js`, called from `setMode` in `git.js` and `place` in `workspace.js`); `setCollapsed` there does not save `CFG.collapsed`.
- Git view state is per repository: `perRepo()` keys of `G` are swapped by `swapRepo` into `repoCache`; fetch/pull/push in flight are in `busy` (path -> label), and `applySynced` writes the answer to `G` or the cached snapshot, `G.repos` and the session's rows (`WS.patch`). Trap: anything awaited must write to the repository it was started for, not to whatever `G.repo` is by then.
- Trap: a status arrives with every file an agent writes; a button replaced between the press and release of a click loses it. `renderToolbar` and the clean tree of `renderChanges` in `git.js` set `innerHTML` only when it changed: keep new buttons there under the same check.
- The Changes list survives restarts: `saveLast`/`seedLast` in `git.js` (localStorage `prompter.git.lastStatus`, small lists only) draw it with `status.stale` (Commit off, tab count spinner) until the fresh status.
- A local path's GitHub URL: `GET /api/git/web-url?path=` (`webUrl` in `src/server/git/service.js`); in `git.js` `ghUrl`/`blobUrl` build them from a repo record.
- New session folders in `app.js`: `RENDER.folderMenu` filters `S.sessions` through `PLogic.folderMatches`; `CFG.hiddenFolders` hides paths only here, and `pickFolder` restores an explicit choice.
- Sidebar group order: `sidebarGroups` in `app.js`: Active, Favourites, pinned folders (`prefs.pinnedFolders`, `setPinnedFolder`), dragged among themselves (`prefs.topOrder`, `isTopGroup`; only they drag), the rest by chat count (`folderCounts`), Archived.
- Drag to favourite: `favDrop(top, can, drop)` in `app.js` lays "Add to favourites" over a sidebar's top row (`.sidetop`, `.gside-top`) while a row is dragged and no Favourites group exists; nothing in the list may move for a drag. Repos: `dragRepo` in `git.js` (`renderSide` waits while it is set). A repo is made a favourite from its menu (`repoItems`) or a drag, never by a click on its icon.
- Sidebar multi-select: `toggleBulk`/`clearBulk` in `app.js` (`S.bulk`, `.item.sel`); the first Ctrl/Shift+click takes the open chat in too; bulk menu `bulkItems` in `contextmenu/sidebar.js` (an item of `sessionItems` that makes sense for many belongs there too).
- Every git/gh process starts through `run()` in `src/server/git/run.js`, from a helper process (`spawnHelper.js`, Electron `utilityProcess`; the RunAsNode fuse is off): a start from the 800 MB main process blocked it 8-40 ms. Outside Electron it starts directly, `paced()`. Tree walks (`status`, `ls-files --ignored`) pass `walk: 'high'|'low'` and get one of two slots (several at once on a FUSE drive are slower than in turn).
- The Git view's status (`statusRaw`/`statusFsm` in `service.js`) uses git's fsmonitor on a private index copy (`<dataDir>/git-index/`, hook `fsmonitor.sh`, answers from the watcher's `journal()` in `watch.js`): 4 s -> 0.07 s on 14k files. Primed again when the real index changes, the journal overflows or 5 min pass; never written to the owner's index. Proof: `test/git-fsmonitor.test.js`. Repos on `fuseblk` also get `core.preloadIndex=false` (`mounts.js`).
- Watchers are shared per repo by the Git and Code views (`watchShared` in `watch.js`), up to 30k folders, half of `max_user_watches` in all. Session repo lists: `repoSummary` caches one status per repo for 15 s (dropped by a watch event or `exclusive`); with a chat open only its front repos get one (`touched` from `workspace.js`), the rest read `.git/HEAD` (`headOf`).
- Trap: never run `git update-index --test-untracked-cache` in the owner's repos (it leaves an `mtime-test-*` folder when it fails, as on NTFS).
- Undo/redo (Ctrl+Z, Ctrl+Y): `UNDO`, `did(label, undo, redo)`, `undoStep`, `undoKey` in `app.js`; a reversible sidebar action records one entry (`contextmenu/sidebar.js`: `setPin`... record, the `*Raw` ones do not) and `toast(text, { act })` gives it an Undo button. Trap: undo/redo closures look the session up by id (the list's objects are replaced on every reload) and never call `did`.
- The view and pane buttons are `#paneToggles`, a 42px flex column of `body` placed before `#right` by `git.js` (`viewTogs`); rules in `app.css` ("side panes") and `git.css`. The chat's side margins are `--gutter` and the `max-width` of `.msg.assistant`/`.errbox` (`app.css`, "full width").
- Notifications are one element, `#toast` (top centre of `#main`, set by `placeToast`: the browser pane's native view would cover anything over `#right`): `toast(text, o)` at the top of `app.js`, rules in `app.css` (`#toast`, `.hasundo`, `.tundo`), colours `--toastBg`/`--toastFg` per theme in `themes.css`. Trap: a faded toast stays in place; it takes clicks only as `.hasundo.on`, never without `.on`.
- Images: `mediaEl`/`showLocalMedia` draw them (`MEDIA` maps an `<img>` to its file), `openLightbox` is the viewer, `imageAt`/`imageSrc`/`copyImage`/`saveImage` in `app.js` serve the `image` menu in `contextmenu/actions.js`. A layer shown over the viewer needs a z-index above `#lightbox` (95).
- The clipboard on the desktop goes through `prompter:clipboard` in `electron/main.js`. Trap: Electron's `clipboard` is the async web-style one (`write([new ClipboardItem({ mime: text or Blob })])`, no `writeImage`): read `node_modules/electron/electron.d.ts` before using it. Trap: a test copy's window has no focus, so what it copies is replaced by the desktop's clipboard within a second; read it back at once, in its own main process (`--inspect` on a port no other copy uses).
- Menus (`src/web/contextmenu/menu.js`) close on a scroll only around the element they were opened from: the chat
  scrolls with every line an agent writes.
- Links in replies: `md` in `app.js`; a link to a local file (`PLink.localHref` in `helpers.js`: paths, `file:`, Codex's `sandbox:`) is opened by the click handler above `rel` through `CMA.openPath`, a web link by `routeLink` in `electron/main.js`. `PLink.keepLocal` runs before DOMPurify, which drops those schemes.
- The composer's bottom row (`.brow` in `index.html`) adapts to the box's width, not the window's: a ResizeObserver in `app.js` (beside the `#input` one) sets `.box.narrow` (< 560px: no cost in `#ctxBtn`, short placeholder from `setPlaceholder`) `.box.tight` (< 400px: folder icon only) and `.box.tworow` (< 375px: two fixed rows by `order`, `.sp` as the line break); rules in `app.css` ("composer"). Trap: no `@media` or container query for it (a container on `.box` would trap its menus in a stacking context); a wrapping flex row wraps before its labels shrink, so a row that must stay whole gets small flex bases (`flex: 1 1 0`, `max-width` in %). Trap: `.stack` is taken (the usage bar), check a new state class with grep first. Test by setting `#composer .wrap` to a width with `body.busy` on (Stop shown) and checking every `.brow` child is inside the box.
- The send button is grey (`.noenter`) where Enter will not send: `enterSends` in `app.js` mirrors the `#input` keydown handler. Trap: a new key path that takes Enter there must be added to it.
- Chat tool rows in `app.js`: `toolInfo` names the step, `toolBody` draws its input, `updateSteps` groups by the displayed verb.
- Run a command from a reply: `runnable` (code blocks, Run in the bar) and `inlineRunnable`/`enhanceInlineCode` (inline code, `.irun` play button) in `app.js`, both into `runInTerminal` (status line `.termrun`; inline ones under their `li`/`p`, `RUNROW`).
- Background-task notices: `sysNotice`/`addNotice` in `app.js`; inside an open reply as `.sysnote.inreply`, after a closed one a `.sysnote.tasknote` line of its own (never reopen a closed reply: that drops its footer).
  A repeat of the line before it is merged with a count (`mergeNotice`, `data-nkey`); a reply holding only notices gets `.notesonly` in `closeAssistant` (lines, no bubble). The stop line is `stoppedLine` (`.stopnote`): a stop arrives twice live (the CLI's marker message and the `result`), drawn once.
- Sidebar plan usage (`#limits` in `.limwrap`, `renderLimits`): hidden by `CFG.showLimits === false`, set from its right-click
  menu (`contextmenu/sidebar.js`) or Settings, Prompter, Plan usage (`#showLimits`). Any hide switch needs a way back.
- Running agents and workflows above the composer: `#agentRow` (`renderTasks`, `toggleTask` in `app.js`); an open workflow's list is `.afeed.wfprog` (`wfDraw`), heights in `app.css` (`.arun.full` = Show all).
  An agent's state, step line, summary and log rows are worked out in `PAgent` (`helpers.js`, `test/agent-view.test.js`) from its feed (`S.feeds`, `S.feedStats`; items made in `addSubagentMessage`, timed by the `sub` event's `ts`/`at`); `panelSync` fills the open row's head, `feedAppend` folds like steps. Trap: a state class on `.wmark` needs the `s-` prefix (`.working` is the status line's).
- To draw agent rows in a test copy without a turn: in the page call `addMessage` with an assistant message holding an `Agent` tool_use, then `onTask({ id, status: 'started', tool, kind: 'local_agent', at })`, `addSubagentMessage({ type: 'sub', parent: tool, at, message })` and `renderTasks()`. A DevTools size override (`Emulation.setDeviceMetricsOverride`) lasts only for the socket that set it.
- A reply's footer (`.bfoot`): built in `closeAssistant` (Copy, `replyTime`), filled by `turnFootHtml`/`setTurnMeta` (models, duration, cost).
- `src/web/app.css`, `src/web/themes.css`, `src/web/theme.js`: colours come from theme tokens (`docs/THEMES.md`).
- `src/web/agent.js`: what the `app_*` MCP tools call in the window.

## Rules
- Source is 7-bit ASCII (the pre-commit hook rejects the rest, escapes included): a glyph goes into `GL`, built
  from its code point.
- No edge stripes: no left bar, no gold underline on a selected or active item (owner rule).
- Buttons side by side are one size: same height, padding and border, set by one rule for all of them (owner rule:
  never buttons of different heights; a link-styled button beside a pill gets the pill's box).
- No vendor logos or branding of an agent maker.
- An animation that runs as long as a chat works animates only `transform` or `opacity` (the compositor runs it,
  no frame on the page's main thread). Any other property, also with `steps()`, draws a main-thread frame at the
  screen's rate for hours: drive it from a timer instead (`flashTick` in `app.js`, 20 a second, off when hidden).
- `#thread > .msg` has `content-visibility: auto` (off-screen messages are not laid out or painted): nothing inside a
  message may be drawn outside its box (it is clipped), and popups stay top-level elements.
- UI text is plain and short; the docs that describe a changed feature (`README.md`, `docs/GUIDE.md`) and
  `CHANGELOG.md` under Unreleased change with it.

## Look at the result
- Unit tests cover only the helpers: `test/helpers.test.js`, `test/themes.test.js`, `test/resize.test.js`,
  `test/contextmenu-api.test.js`. `npm run check` catches syntax.
- Start a throwaway copy with `node scripts/dev-instance.js start` (headless: append `-- --no-sandbox --ozone-platform=headless --disable-gpu`). Use its printed DevTools URL, then `node scripts/dev-instance.js stop <id>` and check `list`.
- Dictation: `src/web/dictation.js` (picker and live draft), `dictation-audio.js` (16 kHz worklet), `dictation-stream.js` (phrase previews), `src/server/dictation/` (catalog and Whisper process). Append `--use-fake-device-for-media-stream --use-file-for-fake-audio-capture=/absolute/path.wav` to the Electron flags to test with a clip.
- Test background dictation with the test copy's main-process inspector (`--inspect=127.0.0.1:0`). Call `BrowserWindow.minimize()` and `restore()` on that window. The draft should update while `document.hidden` is true and the meter is paused.
- A run's log is gone when its turn ends: to draw a state that needs stream events, write the CLI lines to a file,
  put them through `createTurnParser` and call the handler (`onTask`, `addMessage`) in the page with `Runtime.evaluate`.
  Edits to `src/web/` need a page reload there.
- The `@` file list: `updateAt`/`atAsk` in `app.js` ask `/api/files/search`, answered by
  `src/server/fileSearch.js` (`test/fileSearch.test.js`). Its first answer in a folder is tracked files only,
  with `more: true` until the full index is built.
- `src/server/` runs in Electron's main process, which also carries the window's keystrokes: a sync fs call or a
  long loop there freezes typing. Use `fs.promises` and yield (`setImmediate`) in loops over thousands of rows.
  A provider's `transcript(h)` and `sessionCost(h)` run in a worker thread (`src/server/offload.js`, `offThread` in
  `routes.js`, `test/offload.test.js`); a new route that needs a whole session goes through it too.
- "Lag when switching chats or typing" is the main process blocked, not the page: start a test copy with
  `node scripts/dev-instance.js start -- --inspect=9339`, take a CPU profile of the main process over that port
  (`Profiler.start`/`stop` on the socket from `http://127.0.0.1:9339/json`) while switching chats, and read the
  inclusive times. Session folders are often on a slow drive: `statSync`/`realpathSync` cost milliseconds each there.
- A chat opens from its end: `GET /api/session/<id>?tail=1` gives the recent part (`src/server/sessionView.js`: `recentStart`, keys `k`, `older.scan`), `renderOlder` in `app.js` fetches the rest from `/api/session/<id>/older?token=&from=` in pieces. Trap: anything at open that needs every message gets it from `older.scan` or waits for `renderOlder`; never fetch the whole record on a switch.
- A running reply's replay (`attachRun`) skips events older than the drawn part (`S.tailAt`): drawn there they land below the newest messages.
- A JSON answer over 64 KB crosses to the page as text (`BIG_JSON` in `electron/main.js`, parsed in `transport.js`); stream events of one tick go as one `batch` message (`preload.js`).
- `src/server/offload.js` has two threads: `chat` (transcript, older; keeps parsed session files, `providers/recordCache.js`, Claude only: a reader that changes its records cannot use it) and `figures` (sessionCost, the statistics).
- The Git view's repository scan (`scanSteps` in `src/server/git/service.js`) asks each folder once and a rescan runs in 5 ms slices; `scan()` (whole, sync) is for the first list and explicit refreshes only.
- A test copy with real state: `node scripts/dev-instance.js start --seed <dir>` copies `<dir>` into its data dir first. A running reply to replay: `<dir>/runs/<id>.json` and `.out` copied from `~/.config/Prompter/runs/`, with `pid` of a placeholder process (`sleep`) and `startedAt` now.
- DevTools targets: pick the one whose url starts `app://`; the browser pane's pages are listed too.
- For browser shortcuts in headless Electron, enlarge the window with BrowserWindow.setSize(1500, 900) first. At 640px the sidebar is hidden and the page view is detached. Send keys to the page webContents for page focus and the host for the address bar.
- Whole transcripts on the main process are read with `eachRecord` (`providers/claude/transcripts.js`, in slices) or
  through `usageOf`/`offThread` in `routes.js`; starting a process (`execFile`) is itself a ~5 ms pause, so few at a time.
- Measure, do not guess: in a test copy (`scripts/dev-instance.js`) over DevTools, `Tracing.start` with
  `devtools.timeline` and sum the `X` events by name (PrePaint, Layout, BeginMainFrame) for what a frame costs;
  time `getJSON('/api/prefs')` in a loop while another request runs for how long that one blocks the main process.
- The installed copy is a build: an edit shows there only after a release is installed (AGENTS.md; never
  `npm run use:local` unasked). The `app_screenshot`, `app_dom` and `app_state` tools show the installed copy.
- Screenshots for a pull request never show real session titles or paths: use a throwaway data dir.

## Keep this current
If you had to search for something this skill should have told you, or found a line here wrong, fix this file
before the turn ends. Keep it a playbook: paths, steps, traps. No history, and delete what a new line replaces.
