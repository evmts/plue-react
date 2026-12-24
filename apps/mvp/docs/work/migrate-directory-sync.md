---
title: Write migration recovery records on Windows
status: done
area: sdk
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/migrate/src/internal/Fs.ts
  - ../../../../packages/smithers/migrate/test/Fs.test.ts
---

A Windows migration can report a failed checkpoint after the manifest was
renamed. Check the directory sync against the execution snapshot writer’s
policy. Keep file flushes and directory opens mandatory on every platform.

A simulated permission denial reproduced the failed write. The writer now
tolerates it only for the final sync on an open Windows directory. The
directory entry can be lost on power failure when that flush is unavailable.
The same error on a file, a directory open or a POSIX directory still fails.

On macOS all 65 migration test files passed with coverage enabled. The run
passed 1,128 tests and skipped 11. Formatting, type checking, lint and the
declaration check for all 54 packages passed. Native Windows results are pending.
