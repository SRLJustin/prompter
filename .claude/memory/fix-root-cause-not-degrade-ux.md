---
name: fix-root-cause-not-degrade-ux
description: When something blocks a feature, find exactly what triggers it and change that; never strip the feature as the workaround
metadata:
  type: feedback
---

When a blocker (browser extension, filter, browser policy) breaks a feature, find the exact rule that fires and change what trips it. Keep the feature.

**Why:** a content blocker's rule blocked the docs site's Copy button; replacing Copy with "select and press the copy shortcut" was rejected as not a valid solution. The real fix was changing the install command's download path, which is what the rule's pattern matched. The owner wants features that work, not workarounds that push effort onto visitors.

**How to apply:** read the blocker's actual source or rule, test the change against it, then fix the same issue wherever else the same text is used.
