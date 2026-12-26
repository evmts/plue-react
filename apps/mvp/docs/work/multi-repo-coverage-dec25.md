---
title: Bound child CLI coverage collection per Vitest worker
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/test/MultiRepo.test.ts
  - packages/smithers/build/build-cli/test/MultiRepoExecution.test.ts
  - packages/smithers/build/build-cli/test/MultiRepoPolicy.test.ts
  - packages/smithers/build/build-cli/test/helpers/MultiRepoWorkspace.ts
---

The Linux worker exhausted its heap collecting child-process coverage
after all 22 MultiRepo tests passed. Vitest reads a file's child reports
together. Separating discovery, execution and policy cases gives each
worker fewer child processes to collect.

The split preserves all 22 cases, their assertions and timeouts. The real
child CLIs, automatic coverage collection and coverage gates remain enabled.
With the existing heap limit, the affected group passed 109 tests in eight
files and the repeat used its cached result.
