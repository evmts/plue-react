---
title: Clarify matrix examples and check remaining workflow decisions
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-19
links:
  - ../../../../packages/ci/test/words.test.ts
  - ../../../../packages/ci/test/inventory/GithubActions.test.ts
---

Use the same term for a matrix variant in the guides and the agent prompt. Check repeated conditions and malformed filter inputs in the importer.

Repeated workflow calls now retain the original job mapping and the credential-free copy together. Both callers of the expression resolver already exclude plain text. The six focused suites passed 228 cases, and all ten site, browser and install cases passed.
