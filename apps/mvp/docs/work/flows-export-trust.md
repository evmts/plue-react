---
title: Validate exported Flows and clarify the first run
status: in-progress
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
joins and denial. Next check the first run and distinguish playback from deployment.
