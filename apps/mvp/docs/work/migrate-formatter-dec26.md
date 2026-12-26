---
title: Supply the migration generator's formatter on its first attempt
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/migrate/PACKAGE.ts
  - packages/smithers/migrate/test/Generated.test.ts
---

A confined attempt failed at Generated.test.ts line 120. The fallback
passed, but the target took 762.9 seconds overall. A clean fixture
reproduced the missing dprint.json error. Declaring the config and
preparing the pinned plugins produced identical output with a fresh home.

All 65 migration files passed on macOS with coverage enabled and the
existing deadlines. Formatter setup took 2.3 seconds and the suite took
226.6 seconds. Regenerating the target index added only dprint.json.
The subsequent index and lint run passed all 94 targets. Verify the
first attempt under Linux confinement before claiming a cache hit.
