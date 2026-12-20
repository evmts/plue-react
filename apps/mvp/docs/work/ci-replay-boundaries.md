---
title: Check replay decisions for filters, permissions and job ordering
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-19
links:
  - ../../../../packages/ci/test/inventory/GithubActions.test.ts
  - ../../../../packages/ci/test/generate/ScheduleAndOverhead.test.ts
---

Added workflow examples for conditional retries, missing outputs, path filters, write permissions and mixed runner matrices. Tests also check overlapping script text, ordering for unranked labels, unquoted package paths and empty revision arguments.

The importer now passes the validated step list to the gate check. A successful output match always captures a dotted or quoted key. The reproduce command validates the same revision it passes to replay.

The focused suites passed 170 cases. The package type checks and scoped lint and formatting passed. The complete testRest partition still owns the 100% coverage decision.
