## What this changes

<!-- What and why. Link issues with "Fixes #123". -->

## How I tested it

<!-- Steps you ran, the OS (Windows, macOS, Linux) and `claude --version`. Screenshots for UI changes, with demo data only. -->

## Checklist

- [ ] `npm run check` and `npm test` pass (`npm run smoke` too for desktop changes).
- [ ] Only the user's own, unmodified CLI is launched; no credentials or tokens are read, stored, logged or sent.
- [ ] Nothing listens on a network port; the UI uses IPC and the MCP socket stays 0600 with a token.
- [ ] Docs and `CHANGELOG.md` (under *Unreleased*) updated where needed.
