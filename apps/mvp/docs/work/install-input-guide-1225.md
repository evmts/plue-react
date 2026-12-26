---
title: Document measured install inputs
status: done
area: sdk
owner: Codex documentation review
updated: 2026-12-25
links: [../../../../packages/smithers/build/docs/README.md, ../../../../packages/smithers/build/test/Docs.test.ts]
---

Check which manager-specific files the measurement reads and verify the
package overview against the names used by the implementation.

The overview now lists both pnpm hook paths, workspace configuration,
Bun configuration and patches. It distinguishes store reuse from action
caching. The docs and install suites passed 104 tests. Removing the
fallback hook name from a scratch copy failed the new check as expected.
