---
title: Send one stop when a queued flow gets a seat
status: done
area: tui
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - apps/tui/src/flows.ts
  - apps/tui/test/flow-control.test.ts
---

The admission notification can deliver another stop while a restored run
still says requested. The subscriber and prepare both sent a cancellation
for that run. Leave the stop on the saved request and let prepare send it
after attaching the watch.

The local control host received two calls before the fix and one after it.
All three full-pool paths and all 92 flow tests passed, including retry
after a refused stop. The hosted 120-second timeout needs a Linux rerun.
