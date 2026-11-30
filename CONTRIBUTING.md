# Contributing to Prompter

Thanks for helping! Prompter is meant to work with any coding-agent CLI. Only Claude Code is supported today, and **providers for other agents are the most welcome contribution**: Codex CLI, Gemini CLI, Aider, OpenCode, Goose, Cline CLI, or anything else you use.

## Adding a provider

1. Create `src/server/providers/<id>/index.js` exporting a `ProviderModule` (`{ id, displayName, create(ctx) }`). The interface is documented with JSDoc in [`src/server/providers/index.js`](src/server/providers/index.js); `src/server/providers/claude/` is the reference implementation.
2. Register it in the `MODULES` list in `src/server/providers/index.js`.
3. Implement what your CLI supports. Required: `detect`, `isValidSessionId`, `listSessions`, `findSession`, `sessionMeta`, `transcript`, `buildTurn`, `createTurnParser`. Everything else is optional; set the matching `capabilities` flag to `false` so the UI can hide it.
4. `createTurnParser()` turns your CLI's streaming output into Prompter's UI events (`init`, `delta`, `assistant`, `user`, `result`). Message content uses Anthropic-style content blocks (`text`, `thinking`, `tool_use`, `tool_result`); map your CLI's format to them.
5. Add tests under `test/` and run `npm run check && npm test`.

The UI currently uses the default provider only. If your provider needs UI changes (a provider picker, different settings), include them in the same PR, or open an issue to discuss first.

### Rules for every provider

- Launch only the user's own installed, unmodified CLI, signed in with the user's own account.
- Never read, copy, store, proxy or transmit the CLI's credentials or tokens. Use the CLI's own login commands.
- Everything runs locally, for the one user of the machine.

## Development

```bash
npm install
npm start       # desktop app
npm run smoke   # desktop app self-test (prints a JSON report and quits)
npm run web     # headless web mode: prints a sign-in link
npm run check   # syntax-check all JS
npm test        # unit tests
```

Keep modules small, comment the *why* of non-obvious decisions, and keep features working on Windows, macOS and Linux (use `path`/`os` APIs; see `providers/claude/bin.js` for spawning CLIs on Windows).
