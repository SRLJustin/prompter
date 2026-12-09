---
name: skill-authoring
description: Make, refine, split or retire a Prompter playbook skill and its lookup tooling - "make a skill for this", "this should be a skill", "we keep doing this", "update the skill", "the skill was wrong", "remove that skill", "the router picked the wrong skill", "add a quick lookup", "add an atlas command", or the router's "No playbook covers this" line. When one is worth having, the format, how it gets triggered, and the lint it must pass.
argument-hint: "[task kind or skill name]"
---

# skill-authoring

A skill is what the next session needs to act at once in one area: paths, steps, traps. Everything else is bloat.

## When
- **New**: a kind of task that took real discovery, or that came up twice (the router says so;
  `node .claude/tools/atlas.js gaps` lists them). Not for a one-off, and not for what a doc in `docs/` already
  says: point at the doc.
- **Refine**: you searched for something the skill should have said, a line was wrong, or the owner stated a rule
  or corrected you. One line per fact; delete the line it replaces.
- **Split**: near 150 lines (lint limit), or two kinds of task the owner asks for separately. Depth that is not a
  step goes to a `references/` file in the skill's folder, named in the skill.
- **Retire**: its subject is gone, or `atlas audit` shows it unused and its triggers were right. Delete the
  folder, its AGENTS.md row and its `RULES` entry.

## Format (`.claude/skills/<name>/SKILL.md`)
- Front matter: `name` (the folder name, kebab-case), `description`, `argument-hint`. The description is all a
  session sees before loading: what it covers, then the owner's real wording in double quotes (2+ words each; the
  router matches them), 900 characters at most.
- Body: one or two lines on what it covers, then "Where things live", "Recipe" (numbered, with the exact
  commands), "Traps", "Verify" as far as each applies, and the "Keep this current" footer copied from any skill.
- Every backticked path must exist (repo-relative). Naming a path is also what makes the skill own it: the router
  names the skill when a session touches that file, and a commit there asks for the skill to be checked.
- Only verified facts: read the code or run the command first. No history, no dates, no quotes of the owner, no
  model names. 7-bit ASCII.

## Wire it in
1. `AGENTS.md` routing table: one row, request and skill name in backticks.
2. `.claude/hooks/skill_router.js` `RULES`: a regex of the distinctive words, placed by priority (tooling first,
   specific areas before general ones, `web-ui` last). Check against real prompts:
   `node .claude/tools/atlas.js eval 60` and `atlas route "<a prompt>"`.
3. A lookup done by hand twice becomes an `atlas` subcommand: a function and a `COMMANDS` line in
   `.claude/tools/atlas.js`, run once on real data, named in the skill that needs it.
4. `node .claude/tools/atlas.js lint` must print OK.

## Traps
- The repository is public: a skill, a hook message or a memory (`.claude/memory/`, shared via `scripts/setup-agents.js`) names no person, email, machine path or session id; 7-bit ASCII only.
- `.claude/` and `AGENTS.md` are local to this machine (`.git/info/exclude`): the repository is public, so
  nothing here is committed and git keeps no history of it.
- The hooks are read at session start; a changed `RULES` takes effect at once (the script is run per prompt),
  a changed `.claude/settings.json` only in a new session.
- Shared helpers for hooks and atlas live in `.claude/tools/lib.js`; a hook must fail open (no output on error).

## Keep this current
If you had to search for something this skill should have told you, or found a line here wrong, fix this file
before the turn ends. Keep it a playbook: paths, steps, traps. No history, and delete what a new line replaces.
