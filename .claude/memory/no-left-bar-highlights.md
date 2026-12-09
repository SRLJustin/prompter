---
name: no-left-bar-highlights
description: Prompter UI never marks selected or active items with coloured edge stripes or glows (left bars, gold underlines); the owner calls these AI tells
metadata:
  type: feedback
---

Never mark a selected or active item in Prompter's UI with a coloured edge accent: no left-edge bar (a `::before` stripe, an accent `border-left`), no accent underline or underglow (an inset box-shadow line, an accent `border-bottom`) on tabs, rows or pills. Use the background (and a normal shadow) only.

**Why:** the owner reads these as obvious signs of AI-made UI and has had them removed more than once (sidebar rows, browser-pane tabs).

**How to apply:** when adding or restyling a selection or active state, check `src/web/app.css`, `themes.css` and `git.css` for stripes and edge glows and add none. Functional marks are fine (drag-and-drop insertion lines, favourite stars).
