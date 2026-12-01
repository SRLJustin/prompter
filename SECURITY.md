# Security policy

## Supported versions

Only the newest release and the newest prerelease get fixes. Prompter updates
itself (see [docs/UPDATES.md](docs/UPDATES.md)), so please check that you run
the newest version before reporting.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately:

- Use [Report a vulnerability](https://github.com/roe69/prompter/security/advisories/new)
  on the repository's Security tab, or
- if that is not available, open an issue that only asks the maintainer to
  contact you, without any details.

Include the Prompter version, your OS, how to reproduce it and what an attacker
could do. You should get an answer within a week. Once a fix is released, the
advisory is published and you are credited unless you prefer not to be.

## What counts

Prompter runs a local server for its own window. Examples of what we want to
hear about:

- another process, user or website reaching or driving the local server
  (it binds to `127.0.0.1` and requires a per-launch token, and checks the Host
  and Origin of every request)
- a page in the browser pane escaping its sandbox or reaching Prompter's API
- the built-in MCP server doing more than the session it was granted to
- the updater installing something that is not a verified release asset
- Prompter reading, logging or sending Claude credentials or tokens (it must
  never do this)
- a way to make Prompter run a different program than the user's own `claude`
  CLI, or to inject code into it

Problems in the Claude Code CLI itself belong to Anthropic, not here.

## Never share secrets

Do not paste tokens, API keys, the Prompter sign-in link or the contents of
credential files (such as `~/.claude/.credentials.json`) into a report.
Redact account details from screenshots.
