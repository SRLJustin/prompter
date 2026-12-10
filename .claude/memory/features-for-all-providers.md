---
name: features-for-all-providers
description: Every Prompter feature and bug fix covers all providers (Claude, Codex, Gemini, compat / built-in agent) in the same change, each per its own source - not Claude first
metadata:
  type: feedback
---

Implement every feature, bug fix and behaviour change for every provider equally (claude, codex, gemini, compat / the built-in agent loop), each according to that provider's own CLI or API. Do not build it for Claude and leave the others for later. Where a provider cannot support it, verify that (run its CLI, read its stream or source), then say why.

**Why:** work shipped Claude-only several times (live shell output, auto-compact, the context window), and the owner had to ask for the other providers each time.

**How to apply:**
- At the start, list the providers in `src/server/providers/` and plan each one. Test each before committing.
- A bug reported in a Claude chat is a question about every provider: check what each does for the same behaviour from its source, and fix or expose it for all in that same change.
- "Not affected" needs the source line that shows it, not the absence of Prompter code.
- A value about to be hard-coded for one provider (a window, a threshold) is a setting for all of them.
- Shared code and UI do not special-case a provider id: use capabilities or provider-supplied data.
- Where a provider's CLI is not installed, verify its protocol from the CLI's public source and test against the stand-ins in `test/fixtures`.
- Put this rule in every subagent brief that touches a feature; a report saying "Claude only, others later" is not done, send it back.
