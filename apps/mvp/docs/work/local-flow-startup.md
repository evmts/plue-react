---
title: Report a missing local flow project before loading the whole command tree
status: done
area: cli
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/src/cli/Entry.ts
  - ../../../../packages/smithers/test/BinFlowStart.test.ts
---

The isolated source CLI still exceeded ten seconds on a cold Linux worker.
Share the existing project check and response rendering. Leave launches,
configuration errors, remote commands and discovery on the full registry.

A bare local `flow start <name>` with an optional trailing `--json` can
report a missing project without importing every command. A saved install,
explicit root, existing project or malformed configuration still uses normal
dispatch. Both paths share the command arguments and the refusal.

On December 24, 2026, two cold macOS runs with isolated compile caches took
1.57–1.59 seconds for text and 1.56 seconds for JSON. The baseline took
6.53 and 8.63 seconds respectively. Normalized output, exit status and lack
of state writes matched. A Linux arm64 container took 2.34 seconds for text.
The hosted Linux run remains the check for runner contention. Both original
ten-second test limits remain in place.
