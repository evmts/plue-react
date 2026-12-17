---
title: Rotate four examples on the CI homepage
status: done
area: sdk
owner: Codex (CI examples)
updated: 2026-12-16
links: [../../../../packages/ci/scripts/site/build.mjs]
---

The homepage cycles through Vitest, type checking, ESLint, and a TypeScript
build every eight seconds while the code panel is in view. Selecting a tab
or clicking the code pauses rotation. Reduced motion starts paused, and the
tabs work without JavaScript.

The browser tests cover a full cycle, stable panel height, pause and resume,
manual selection, reduced motion, and the script-free fallback.
