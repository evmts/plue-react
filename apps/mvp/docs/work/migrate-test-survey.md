---
title: Separate migration surveys from command verification in tests
status: done
area: sdk
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/migrate/test/flow/MigrateFlow.scripted.test.ts
  - ../../../../packages/smithers/migrate/test/flow/Layers.test.ts
  - ../../../../packages/smithers/migrate/test/MigrateApplyAndAst.fuzz.test.ts
---

The Windows runner reported a missing process sandbox before the tests could
exercise version control, checkpoint recovery or the project lock. Surveying
a project only needs the filesystem and path services. Building the full
migration layer for that read also scanned the project twice.

Use the real Node services for the survey. The apply step still selects its
verification policy through the scripted layer. Keep both the refusal and
explicit opt-in cases on a host without a sandbox.

On macOS the full suite passed with coverage enabled. All 65 files passed,
with 1,129 tests passed and 11 skipped. The scripted and fuzz files ran all
36 cases. A separate test compares the verification commands and plan seal
from both service configurations and checks that the project stays unchanged.
The Windows runner still needs to confirm the result.
