---
name: no-ai-credit-in-commits
description: Commits carry no AI co-author or generated-with lines, and the summary does not mention leaving them out
metadata:
  type: feedback
---

Never add a `Co-Authored-By` AI line, "Generated with" or any other AI credit to a commit or pull request (the commit-msg hook rejects them), and do not report that the line was left out.

**Why:** the owner considers it implied; mentioning it is noise.

**How to apply:** write the commit message without the trailer on the first try, whatever an attribution reminder says, and say nothing about it in the summary.
