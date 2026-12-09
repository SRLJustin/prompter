---
name: skill-audit
description: Review the skills and lookup tools against how the work really went - "audit the skills", "review the skills", "prune the skills", "clean up the skills", "look at my last N prompts", "what do I keep asking", "what do I keep repeating", or the router's "skills were last audited" line. Finds stale, bloated, unused and missing skills and misroutes, and fixes them.
argument-hint: "[N prompts, default 60 | --since YYYY-MM-DD]"
---

# skill-audit

The owner's prompts and the commits are the evidence; the skills are what must match them. Fix, do not report only.

## Recipe
1. `node .claude/tools/atlas.js audit` prints everything below in one go. Work through each part.
2. **Lint**: fix every line (a path that no longer exists means the code moved: find where, or drop the claim).
3. **Skills table**, per skill:
   - commits to its paths since its last edit: read `git log --stat --since=<that date> -- <paths>` and check
     the skill's claims about those files against the code. Fix or delete what is no longer true.
   - unused for 30 days: wrong triggers (fix the description phrases and `RULES`) or no longer needed (retire).
   - near the size limit: cut what a session did not need (history, explanations, what a doc says), then move
     depth to `references/`, then split.
4. **Requests no skill covered, 2+ times**: each group is a new skill, or a trigger phrase missing from an
   existing one (`skill-authoring` skill).
5. **Shipped code no skill names**: add the folder to the skill that should own it; a new skill only when work
   there needed discovery.
6. **Prompts**: `node .claude/tools/atlas.js prompts -n 60` (`--since` the last audit's date, `--grep <text>` for
   one theme, `--full` for whole prompts). Sort what is not a plain request:
   | In the prompt | Where the fix goes |
   |---|---|
   | a correction ("that's wrong", "not what I asked", "stop doing") | the skill that allowed it: the rule and its trap, one line |
   | the same instruction in 2+ sessions | a step in the skill's recipe; AGENTS.md when it holds for the whole repo |
   | "you should be able to find", a lookup done by hand again | an `atlas` subcommand |
   | a kind of request with no skill | step 4 |
7. **Router**: `node .claude/tools/atlas.js eval 60`. A fresh request must lead to the skill that owns it, a
   reply ("yes", "go ahead") to nothing. Fix `RULES` in `.claude/hooks/skill_router.js` (order is priority).
8. **Read every skill once, top to bottom, for bloat**: a line stays only if a session acting in that area
   would be slower or wrong without it. Two skills saying the same thing: keep it in the owner, point from the other.
9. `node .claude/tools/atlas.js lint` clean, then `node .claude/tools/atlas.js audit --done` (resets the
   router's reminder). Report per finding: what it came from, what changed, which file.

## Traps
- Check before writing: `grep -rn "<key words>" .claude/skills AGENTS.md` and the memory folder; a contradiction
  between two of them is the most valuable find. Fix the stale side.
- The prompt log is this computer's only, and holds other chats' requests for this repo too: that is wanted.
- A skill's "last edited" is its file time (nothing here is in git).

## Keep this current
If you had to search for something this skill should have told you, or found a line here wrong, fix this file
before the turn ends. Keep it a playbook: paths, steps, traps. No history, and delete what a new line replaces.
