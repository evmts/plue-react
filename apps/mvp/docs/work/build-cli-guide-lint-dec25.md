---
title: Declare the guides and lint settings read by Build CLI tests
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/PACKAGE.ts
  - packages/repo-targets/contracts/ci-inventory.test.mjs
---

GuidePackageExamples runs examples from five pages in the parent build
package. The CLI's local docs glob misses those pages. LintProgram loads the
real ESLint configuration, two shared rule files and two TypeScript configs.
A confined Linux run failed to open the labels page and locate the ESLint
config. The fallback passed, but Smithers could not reuse either group.

Declare the ten inputs on the test target. Check the inventory contract and
regenerate the target index. Run both groups twice with coverage enabled.
Editing the labels page or ESLint config changed the corresponding key.
Restoring the files restored both keys. The guide group hit on repeat.

The lint test now finds the configuration. Its group still runs a separate
Lifecycle test through the parent CLI, which needs the CLI source entry and
its imports. That group passed on fallback and remains uncached. Keep the
real doctor command and its assertions in the test.
