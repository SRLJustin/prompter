---
name: no-worktrees-by-default
description: Worktrees are allowed, but the agent merges their work into main and removes them itself; the owner never manages worktrees
metadata:
  type: feedback
---

Git worktrees are fine to use, but the agent brings their work into main itself, unasked: commit, rebase on `origin/main`, push to `main`, then remove the worktree and its branch.

**Why:** the owner found leftover worktrees confusing and never wants to manage them by hand.

**How to apply:** never end a task with finished work sitting in a worktree. Once it is done and tested, merge and push it, delete the worktree and branch, and say it was merged. Related: [[sync-before-work]].
