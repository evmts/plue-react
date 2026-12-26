---
title: Verify the observed reads declaration against its recorded API
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/build/build-cli/src/internal/ObservedReads.ts
  - .smithers/flows/release/fixtures/public-api-baseline.json
---

Commit 6610c447e8 covers files that remain after an open as well as files
removed later. The comment on possiblyCreated now describes both cases.
The only emitted difference was that comment in internal/ObservedReads.d.ts.
Restoring the words “, then removed” in memory reproduced the old fingerprint
exactly. The field type and exports stay the same.

Updated just that declaration fingerprint. All 12 baseline tests passed,
and a second clean declaration build matched all 54 public packages.
