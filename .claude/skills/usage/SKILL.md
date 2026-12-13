---
name: usage
description: Work on usage, limits and cost figures - "lifetime usage", "the usage lines", "plan limits", "the weekly limit", "the reset timer", "daily usage", "my stats are missing", "stats are not counting", "conversation cost", "cost per reply", the bars and figures at the bottom of the sidebar. Where each figure comes from and how the counters are kept.
argument-hint: "[which figure]"
---

# usage

Three separate things: plan-limit windows (what the CLI reports), cost at API prices (from transcripts), and
lifetime counters (kept by Prompter).

## Where things live
- Prompt-cache countdown in `src/web/app.js` (`cacheState`, `cacheLeft`) uses `lastApiAt + cacheTtlMs - Date.now()`.
- `src/server/providers/codex/index.js` applies the 30-minute estimate from the latest nonempty token_count only for API-key login and recognized OpenAI models. ChatGPT or unknown login has no countdown or idle compaction.
- `src/server/providers/claude/transcripts.js` reads the latest cache write tier (5 minutes or 1 hour) and falls back to 5 minutes for untyped cache usage.
- `src/server/stats.js`: lifetime usage, counters in `stats.json` in the data dir. Its header documents the file's
  keys. A chat is counted by difference against what was counted before, so every call can be repeated.
- `src/server/statsImport.js`: chats of other user folders on this computer (a Windows profile seen from Linux),
  counted under ids that start with `@`; Claude Code's own `stats-cache.json` is shown beside the totals, never
  added to them.
- `src/server/providers/claude/limits.js`: plan windows in one shape for the UI. The CLI gives utilization on two
  scales (a 0..1 fraction per turn, integer percent from the usage request): convert at ingest, there only.
- `src/server/providers/claude/costs.js`: cost per reply at API prices, counted once per message id, subagent
  transcripts included; `parts` splits it into chat / subagents / workflows (shown by `costParts` in `app.js`). `src/server/providers/claude/plan.js`: the plan.
- Routes: `node .claude/tools/atlas.js routes stats` (also `limits`, `cost`).
- Window: `src/web/app.js`, section "sidebar footer: view toggle, limits, account" (`renderLimits`), `openStats`
  for the lifetime view, section "conversation cost at API prices".
- Tests: `test/stats.test.js`, `test/plan.test.js`, `test/claude.test.js`.

## Traps
- Figures missing from the lifetime view: first see what the counters hold (`stats.json`), then whether the
  provider's `sessionCost` gives figures for that chat; the view only draws what is counted.
- Days come from each reply's time in the transcript; a reply without one is dated by the day it was counted.
- `stats-cache.json`'s oldest days have `dailyActivity` but no `dailyModelTokens`: `withOwnCounts` gives them
  the all-time `modelUsage` left over after the days with tokens, by message count (`spread`). Not a bug to undo.
- Per-day chart: each `<i>` is a full-height column (it takes the hover) holding the bar `<b>`; dates go
  through `dayText` / `dateText` in `app.js`, never `toLocaleDateString` or a bare day key.
- Workflow agents write to `<session>/subagents/workflows/<run>/agent-*.jsonl`, a level below the subagents: a
  reader of `subagents/` must descend. Counting more of a chat than before: raise `r` in `stats.js` so the sweep
  counts old chats again.
- A deleted chat keeps its figures in the totals: do not "fix" that.
- `S.plan` and `S.limits` in `app.js` belong to the open chat's provider: every load checks `provId()` is unchanged
  before storing, and the plan cache is per provider (`provCache('planCache')`). Without that, Codex figures show
  under Claude's name.

## Verify
`npm test`; for the window, the `web-ui` skill's "Look at the result".

## Keep this current
If you had to search for something this skill should have told you, or found a line here wrong, fix this file
before the turn ends. Keep it a playbook: paths, steps, traps. No history, and delete what a new line replaces.
