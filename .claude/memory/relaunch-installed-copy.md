---
name: relaunch-installed-copy
description: After changing shipped code, install it with npm run use:local, but only when no other agent turn is at work; end with one Prompter window on that build
metadata:
  type: feedback
---

The owner runs an installed copy, not the checkout, so leave them with exactly one Prompter window, running the build that has the session's changes: `npm run use:local` after changing shipped code, `npm run use:live -- --refresh` after a release with the work is out. Say which build is left in use.

**Why:** edits were invisible to the owner until installed, and a restart once relaunched the wrong build. Restarting while other chats were at work was also blamed for killed agents; the real cause turned out to be elsewhere (a closed input pipe), and turns now survive a restart.

**How to apply:** check before restarting: `ps -eo pid,etimes,args | grep -E 'claude|codex|gemini|agent-turn'`. If only this session's own turn runs, install unasked. If other turns run, say the build is not installed yet and end the turn, or install when the owner asks; never park a wait on another chat's process (it can live for hours). After the restart, verify the line says "local build" and that exactly one app process runs. Never copy files into the install by hand.
