---
title: Check compatibility of cache timings and checkpoint deadlines
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/src/internal/RemoteCacheTelemetry.ts
  - packages/smithers/build/build-cli/src/internal/OutputCas.ts
  - packages/smithers/agent/std/src/internal/CommandDeadline.ts
  - .smithers/flows/release/fixtures/public-api-baseline.json
---

The cache summary adds six optional timings within verificationAndWriteMs.
Existing stores can keep returning the combined timer. A missing component
means the store did not report that measurement. The built-in store returns
all six when telemetry is enabled.

The blob writer accepts an optional timing callback. The checkpoint watchdog
now shares a private deadline helper with tree fingerprinting. Neither helper
is a new public entry point.

Rebuilding declarations for all 54 packages showed unchanged export maps
and no removed declarations. Before and after these changes, all 94 public
imports from the two affected packages compiled, the old snapshot shape
type-checked and four private import attempts stayed blocked.
