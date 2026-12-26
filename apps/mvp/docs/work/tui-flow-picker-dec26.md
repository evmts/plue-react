---
title: Observe the completed chat redraw after closing the flow picker
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - apps/tui/e2e/tui-extensions.test.ts
  - https://github.com/smithersai/smithers/actions/runs/51945608030/job/160606566530
---

The composer can be visible while the picker still owns the footer.
Check a single terminal frame after Escape for both the composer and its
keyboard hints, with the previously selected description gone.

On a local PTY the prompt appeared with the picker and without the chat
footer 8 ms after sending Escape. The footer appeared in the next sample.
All 13 tests in the terminal extensions file passed after the change.
The 60-second case limit and key delivery behavior are unchanged.
