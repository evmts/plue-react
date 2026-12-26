---
title: Keep mounted output directories usable in confined library builds
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/repo-targets/scripts/build-library.mjs
  - packages/smithers/build/build-cli/scripts/build.mjs
---

Smithers mounts declared outputs during confined builds. Removing the dist
mount failed with EBUSY and forced a second build whose result could not be
cached. The four custom library scripts now use the shared cleanup function.
It removes stale files and links without traversing a linked output root.

On Linux, all 18 BuildLibrary tests passed, including the nested mount test.
A confined build of the Build CLI and Targets libraries stored both results.
An unchanged repeat reused all 69 targets, including both libraries. The cold
and warm checks used the same declarations and retained confinement.
