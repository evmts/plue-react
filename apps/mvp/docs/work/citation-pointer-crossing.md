---
title: Keep inline citation previews open during pointer crossing
status: done
area: ui
owner: astra-coverage
updated: 2026-12-18
links:
  - ../../../../packages/smithers/ui/browser/citation.browser.test.ts
---

Investigate the second citation disappearing under the pointer in Chromium.

The narrow preview closed before the pointer reached its source link when
the pointer paused over paragraph text in the gap. A Chromium regression
advances the browser clock one second there and checks both arrival and
abandonment. The fix keeps a direct crossing open without intercepting text
selection or increasing the normal close delay.

Movement within the gap refreshes a 2.5-second idle limit. Leaving the
path or entering another document restores the normal 300 ms delay.
Escape dismisses immediately. The preview keeps its original position.

The regression failed before the fix on macOS with Playwright Chromium.
After the fix, all seven citation browser tests and 42 focused DOM tests passed.
