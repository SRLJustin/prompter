---
name: relaunch-installed-copy
description: Never run a local build (npm run use:local) unless the owner asks for one; shipped changes reach them through a release
metadata:
  type: feedback
---

Do not run `npm run use:local` unasked, and do not offer it at the end of a turn. The owner runs an installed copy and gets changed code through a release: when they say deploy, run the whole `release` skill, then `npm run use:live -- --refresh`. Say which build is left in use.

**Why:** the owner said to stop trying to run local builds unless specifically asked, and to deploy instead (stated after a turn that ended with an offer to install a local build).

**How to apply:** after changing shipped code, commit it and say it is committed and not released. Before `use:live` restarts the app, check for other turns: `ps -eo pid,etimes,args | grep -E 'claude|codex|gemini|agent-turn'`; if others run, say the release is not installed yet, unless the owner asked for the live build in the prompt. Never park a wait on another chat's process. Never copy files into the install by hand.
