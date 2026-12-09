---
name: sync-before-work
description: Before any work in a repo, make sure the checkout is in sync with upstream; never diagnose, fix or release on a stale tree
metadata:
  type: feedback
---

Pull from upstream before doing any work at all. Prompter does this for every repository of a chat before each turn (not per-repo hooks) and says so in a `<prompter-sync>` block.

**Why:** a diagnosis and a release were once made from a checkout far behind `origin/main`; the owner made syncing a rule.

**How to apply:** a `<prompter-sync>` block saying NOT updated or CONFLICTS comes first: park uncommitted edits on a `wip/` branch, fast-forward, re-apply; never stash-pop or reset others' work away. Outside Prompter, `git fetch` and check ahead/behind yourself. See [[relaunch-installed-copy]].
