---
name: dev-instance-testing
description: Test repo changes in a throwaway copy via `node scripts/dev-instance.js start` / `stop <id>`; always stop it, never launch Electron by hand
metadata:
  type: feedback
---

The Prompter a session runs in is the installed copy, so repo edits do not show there and the `app_*` tools see only the installed build. To test repo changes, start a throwaway copy with the launcher, drive it over the DevTools protocol, and stop it when the test is done. Never start Electron by hand (`electron . &`, `nohup`, `npx electron`) and never clean up with `pkill`.

**Why:** copies started by hand were left running and Electron processes and dead Dock icons piled up; the owner complained twice. The launcher ends the whole process tree and deletes the data folder, also on a crash and after a time limit.

**How to apply:**
- `node scripts/dev-instance.js start` prints JSON (`id`, `port`, `dir`; `--ttl <minutes>`, default 30). Test with a small Node script using the built-in WebSocket against `http://127.0.0.1:<port>/json` (Runtime.evaluate, Page.captureScreenshot, Input.dispatchKeyEvent). `node scripts/dev-instance.js stop <id>` is the last step of the test.
- One-shot: `node scripts/dev-instance.js run -- <command>` (gets `PROMPTER_TEST_PORT`, stops on exit).
- Stop only your own id; `stop --all` ends other agents' copies too.
- After every stop, check nothing is left: `node scripts/dev-instance.js list` prints `[]` and no Electron process remains (on macOS also `lsappinfo list | grep node_modules/electron`: a dead entry is a ghost Dock icon).
- Renderer changes need only `location.reload()`; `src/server` and `electron/` changes need stop + start.
- The data folder is deleted on stop: copy out screenshots or logs first.
- Never hide a test copy's Dock icon: a running window the owner cannot click is worse. It shows while it runs and is gone when stopped.

Traps: synthetic keys bypass the macOS menu, so they do not prove a menu-accelerator conflict. Anything a test does to files outside the copy's folder is real: use throwaway files. If terminals fail with "posix_spawnp failed" after an `npm install`, make node-pty's prebuilt `spawn-helper` executable.
