---
title: Keep the Linux mount listing probe from changing its own input
status: done
area: ci
owner: release-machine-probe-dec26
updated: 2026-12-26
links:
  - packages/smithers/build/build-cli/test/Machine.test.ts
  - packages/smithers/build/build-cli/vitest.config.ts
---

A Node probe listed the private temporary directory, then wrote its own
V8 coverage below it at exit. On Linux with Bubblewrap the original test
failed replay when reports lived in /tmp and passed under /var/tmp.

Use find with NUL delimiters and check for unexpected entries after the
probe. All 84 machine tests passed with V8 coverage under each root,
including invalidation when PATH gains an entry. All 132 Smithers
validation targets passed. Hosted verification remains pending.
