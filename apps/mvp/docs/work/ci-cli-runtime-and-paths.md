---
title: Report unsupported worker runtimes and clarify project paths
status: done
area: cli
owner: Codex release coordination
updated: 2026-12-18
links:
  - ../../../../packages/smithers/test/BuildSession.test.ts
  - ../../../../packages/smithers/test/NodeVersion.test.ts
  - ../../../../packages/smithers/test/RawErrorSites.test.ts
  - ../../../../packages/smithers/test/SkillsPaths.test.ts
---

The CLI checks found an untyped worker startup error and two project paths
that read like repository files. The worker now reports a dependency refusal
with the same Node version advice. Both setup guides name the target
repository. All 11 focused checks passed after three failed before the fix.
