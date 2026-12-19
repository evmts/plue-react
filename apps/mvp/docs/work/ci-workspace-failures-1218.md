---
title: Classify Git and SFS workspace failures
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/smithers/flows/test/RawErrorSites.test.ts
  - packages/smithers/flows/platform-node/src/internal/WorkspaceHostError.ts
---

The scanner found 50 new raw errors in three workspace modules. Each now
carries an internal operation tag. The public mapping, cause and message
remain the same. The reviewed counts did not change.

All four checks for raw errors and 50 workspace tests passed. The occupied
mount case verifies both the public failure and the underlying filesystem
cause. The mount directory and its backing view are preserved.

The declaration check now records the new private WorkspaceHostError module.
The package blocks internal imports. All 163 existing declaration fingerprints
and the public exports are unchanged.
