---
title: Validate exported Flows and clarify the first run
status: done
area: flows
owner: Codex Flows
updated: 2026-12-19
links:
  - ../features/patterns-studio.md
---

The generated @smthrs/flow programs now defer computations to the engine.
All 187 general catalog exports type-checked with the published rc.28 SDK
and ran with substitute actions. Denial stopped all 28 tested approval paths.
The live regression test checks actual data, repeated action names, parallel
joins and denial.

The starter now compares two fixed diffs with an executable subtotal check.
Other drafts default to a labeled simulation. The catalog distinguishes
installed examples from drafts. Imported names and descriptions survive edits.
The editor suite passed 129 tests, including mobile and desktop playback.
All 208 catalog exports type-checked on TypeScript 5.9 and 6.0. All 21 installed
examples ran with their implementations and kept them after a title change.
The substitute actions exercise control flow without contacting external tools.

Browser checks open example URLs directly. Loading the homepage first
and then immediately navigating away interrupted its page-load beacon
before the example loaded. The checks still report failed requests and
run the installed examples offline.
