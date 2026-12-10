# Working on Prompter (instructions for coding agents)

These rules hold for every agent and every contributor's machine. `CLAUDE.md` loads this file; other agents
read it directly.

## Commit your work

A task is not done until its changes are committed. Before you end a turn, commit every file you changed, by
explicit path (`git add -- <paths> && git commit -m "<title>"`), unasked. The title is one plain sentence saying
what changed for the user, in the style of `git log`. Leave a file uncommitted only when another session is
working on it or the owner said not to commit, and say which and why. The Stop hook
`.claude/hooks/commit_guard.js` holds Claude Code to this. Pushing and releasing are separate: do them when
asked (the `release` skill).

## Work on a tree in sync with `origin/main`

Prompter fetches and fast-forwards (or cleanly merges) every chat's repositories before each turn
(`syncUpstream` in `src/server/git/service.js`). A `<prompter-sync>` block saying a repository was NOT updated
or conflicts comes first: park the uncommitted edits on a `wip/` branch, fast-forward, re-apply. Never stash-pop
or reset someone else's work away, and never diagnose, build, fix or release on a stale tree. Outside Prompter,
`git fetch` and check ahead/behind yourself. After a sync that moved `package-lock.json`, run `npm install`.

A worktree is fine (start it from `origin/main` after a fetch), but the owner never manages one: once its work is
done and tested, commit it, rebase on `origin/main`, push it to `main` (`git push origin HEAD:main`), then remove
the worktree and its branch, unasked. Never end a task with work left in a worktree; say that it was merged.

## The installed copy

The owner runs an installed copy of Prompter, not the checkout, so an edit is invisible to them until it is
installed. `scripts/use-build.js` swaps that install between two builds and restarts the running app:

- **A local build only when the owner asks for one** (owner rule): never run `npm run use:local` unasked, and do
  not offer it. It builds this checkout, installs it and restarts Prompter. Changed code that ships (`electron/`,
  `src/`, `build/`, `package.json`) reaches the owner through a release (the `release` skill), when they ask to
  deploy; until then say that it is committed and not released.
- **After a release that contains the work is published:** `npm run use:live -- --refresh` downloads the newest
  release, checks it against `sha256sums.txt`, installs it and restarts Prompter.
- `npm run use:status` shows which build is in use and what is running.
- The install is `~/.local/opt/Prompter`, a symlink to `Prompter-local` or `Prompter-live` beside it. Never copy
  files into those folders by hand. Both builds share `~/.config/Prompter`.
- Chat turns are detached and survive the restart; a session loses its built-in Prompter tools until its next
  turn. Before restarting, look for other agents at work
  (`ps -eo pid,etimes,args | grep -E 'claude|codex|gemini|agent-turn'`): if other turns run, say the released
  build is not installed yet. Never park a wait on another chat's process.
- Say in your final message which build is left in use.

## Skills and lookups

Each kind of work has a playbook skill in `.claude/skills/` (paths, recipe, traps). The owner never types a
skill name: the hook `.claude/hooks/skill_router.js` names the one a prompt or a touched file needs ("Skill
router: invoke ..."). Invoke it with the Skill tool before any other tool. With no hook line, pick the row here.

| Request | Skill |
| --- | --- |
| Commit, push, deploy, promote; a release; a build-all run, runners, signing | `release` |
| A reply that is stuck or waiting; status line, queue, subagents, wake-ups, how a turn runs | `chat-turns` |
| Anything the window shows: sidebar, composer, settings, menus, themes, git view | `web-ui` |
| A provider, its models, sessions or cost; API providers and the built-in agent | `providers` |
| Usage, plan limits, cost and lifetime stats: where a figure comes from | `usage` |
| The built-in MCP server and its tools, grants, permission prompts | `mcp-tools` |
| Make, refine, split or retire a skill; a new lookup command | `skill-authoring` |
| Audit the skills against recent prompts and commits | `skill-audit` |

Cheap lookups, before searching the tree: `node .claude/tools/atlas.js` (bare, for the list): `fn <name>`,
`sections [text]`, `routes [text]`, `mcp [text]`, `runs`, `run <id>`, `release`, `skill <path>`.

Keep the playbooks current. A session maintains the skills it uses: if you had to search for something a skill
should have said, or found a line wrong, fix the skill before the turn ends (one line per fact, nothing that is
not a path, a step or a trap). A rule or correction the owner states is done only when it is written where every
agent reads it: this file for the whole repo, the owning skill for one kind of work, the shared memory for a
preference. Then commit it. `atlas lint` checks the skills; the `skill-audit` skill reviews them all.

## Shared memory

Claude Code's memory for this project lives in the repository, in `.claude/memory/`, so every clone and every
machine works from the same memories and git syncs them. `npm install` (its `prepare` step,
`scripts/setup-agents.js`) points this clone's `autoMemoryDirectory` there, in the untracked
`.claude/settings.local.json` (Claude Code ignores that setting in the checked-in `settings.json`). A worktree
points at the main checkout's folder. Run `npm run setup:agents` to set it again, then start a new session.

- A memory is a file like any other change: commit it, and pull to get the others'.
- This repository is public. A memory holds no names, email addresses, machine paths, session ids, tokens or
  anything else private: write the rule and why it exists, not the story of the day it came up.
- Text is 7-bit ASCII (the pre-commit hook rejects the rest): a plain `-`, not a dash character.
