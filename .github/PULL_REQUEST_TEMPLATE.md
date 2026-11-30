## What this changes

<!-- A short description of the change and why it's needed. Link related issues (Fixes #123). -->

## Type

- [ ] Bug fix
- [ ] New provider (agent CLI: ______ )
- [ ] Provider improvement
- [ ] UI / UX
- [ ] Desktop app (Electron) / packaging
- [ ] Docs
- [ ] Other:

## How I tested it

<!-- Steps you ran and what you saw. Screenshots for UI changes. -->

Tested on:

- [ ] Windows
- [ ] macOS
- [ ] Linux

CLI(s) and version(s):

## Checklist

- [ ] `npm run check` and `npm test` pass.
- [ ] `npm run smoke` passes (desktop app changes).
- [ ] Works in the desktop app and in web mode (`npm run web`), or the PR says why not.
- [ ] Only the user's own, unmodified CLI is launched, with the user's own login.
- [ ] No credentials or tokens are read, copied, stored, logged, proxied or transmitted.
- [ ] The server still binds to `127.0.0.1` only and still requires the launch token.
- [ ] Paths and process spawning use cross-platform APIs (`path`, `os`, no shell).
- [ ] Docs updated where needed (README, `docs/PROVIDERS.md`, `docs/ARCHITECTURE.md`).
- [ ] `CHANGELOG.md` updated under *Unreleased*.
