---
name: concise-ui-text
description: All user-facing text in Prompter (settings, help, notes, tooltips, errors, changelog) is short, plain and easy to scan
metadata:
  type: feedback
---

Write every piece of user-facing text in Prompter in as few words as possible, in plain everyday language: settings labels and help, notes, tooltips, toasts, errors, provider and mode descriptions, changelog entries. Say what it does and what the user gets; leave out how it works, why, caveats and implementation detail unless the user needs them to act. Prefer one short line. No stacked clauses, no parentheticals.

**Why:** the owner found the settings subtext and info text throughout Prompter far too wordy.

**How to apply:** before adding or changing UI text, cut it to the essentials: a short fragment or one sentence. Detail belongs in code comments or docs, not the UI.
