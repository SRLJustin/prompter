---
name: providers
description: Work on the agent providers - "add a provider", "the Codex provider", "the Gemini provider", "an API provider", "Venice models", "OpenRouter", "the model list", "the model picker", "API key", "the built-in agent", a provider's sessions, transcripts, cost or limits. The interface, the reference implementation and what must change together.
argument-hint: "[provider]"
---

# providers

A provider launches the user's own CLI (Claude Code, Codex, Gemini) or, for API services, Prompter's built-in agent.

## Where things live
- `src/server/providers/index.js`: the registry and the interface (its JSDoc is the source of truth);
  `docs/PROVIDERS.md` is the same in prose and changes with it.
- `src/server/providers/claude/`: the reference implementation (turns, transcripts, costs, limits, models).
  `src/server/providers/codex/`, `src/server/providers/gemini/`: the other CLIs; `src/server/providers/cli.js`
  finds and launches a CLI for them.
- `src/server/providers/compat/`: API providers (presets such as Venice, OpenRouter, DeepSeek, and endpoints the
  user adds). `src/server/providers/config.js`: provider settings and API keys.
- `src/server/agent/`: the built-in agent the API providers run (one process per turn, its tools, the
  chat-completions client, transcripts, MCP client).
- `src/web/providers.js`: the Providers page in Settings.
- CLI install commands: `methodsFor` in `src/server/install.js` supplies both the preview and the terminal (`test/install.test.js`). On Windows, bare npm can select a blocked npm.ps1.
- Codex cache expiry depends on login. Await `prepareSessionMeta()` in `codex/index.js` before displaying session metadata or deciding idle compaction. Keep the cached rollout independent of login.
- Codex code-mode calls: `codex/exec.js` parses literal arguments without executing scripts. `codex/tools.js` maps the calls for both saved rollouts (`sessions.js`) and live raw items (`bridge.js`). Only thread/start advertises experimentalRawEvents.
- Codex progress updates: `codex/args.js` picks a fixed note from `config.progressUpdates`. `codex/bridge.js` sends it in `turn/start` application context so the CLI keeps its own developer instructions.
- Codex replay: keep `itemId` on text and thinking blocks in both `codex/bridge.js` and `codex/sessions.js` for `PLogic.blockKey` in `src/web/helpers.js`. Only the saved transcript groups items under a message id.
- Codex steps: a script's tool calls are items of their own (live `item/*`, saved `event_msg item_completed`): `toolUseOf` in `codex/bridge.js` and `itemStep` in `codex/sessions.js` must give the same row for the same item id. The script's row shows only when nothing in it reported (`execs`, `covered`, `scriptStep`).
- What a real Codex CLI sends: `codex app-server generate-ts --experimental --out <dir>` writes the protocol's types; to record a turn, point the provider's CLI path setting at a script that tees `codex app-server`'s stdio. `docs/PROVIDERS.md` (Bridge turns) lists what was tried against CLI 0.177.
- Codex Plan mode, questions, "Always allow": `proposePlan`, `askAsync` and the `availableDecisions` branch in `codex/bridge.js`.
- Tests: `test/providers.test.js`, `test/claude.test.js`, `test/codex.test.js`, `test/gemini.test.js`,
  `test/agent.test.js`, `test/modelCatalog.test.js`.
- The model picker per chat: `src/web/app.js` (`loadRunOpts`, `selModel`, `cacheState`). `adoptSessionModel` moves
  the picker to the model the last reply really came from (a fallback; silent when a chat is opened, a toast when a reply ends); `CFG.sentModel` is what the chat was sent with.
- Default for new chats: `defaultModelId()` (`CFG.defaultModel` from "Make default", per provider, else
  settings.json / the CLI default); `newSession` calls `startOnDefaultModel()`, so the `__new` run options never
  carry a model pick into the next chat. A limit error's buttons: `errBoxHtml` (Fable and Mythos share a limit).

## Recipes
- A new provider: `CONTRIBUTING.md`, "Adding a provider" (module skeleton, registration, mapping the output,
  the testing checklist).
- How a turn of any provider runs and what its parser must emit: the `chat-turns` skill.

## Rules
- Never read, copy, store or send a CLI's credentials: sign-in and sign-out are the CLI's own commands, run in a
  terminal. An API key lives only in `secrets.json` in the data dir and goes only to that provider's base URL.
- A changed interface member changes `docs/PROVIDERS.md` in the same commit.
- Gemini is marked unconfirmed; Codex was tried against CLI 0.177. Say what was really tested against the CLI.
- A live Codex test writes to the user's own Codex home: sessions in `~/.codex/sessions`, "Always allow" rules in `~/.codex/rules/default.rules`, trusted folders in `config.toml`. Back the rules file up first and remove what the test left.

## Keep this current
If you had to search for something this skill should have told you, or found a line here wrong, fix this file
before the turn ends. Keep it a playbook: paths, steps, traps. No history, and delete what a new line replaces.
