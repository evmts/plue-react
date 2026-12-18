---
title: Make repository target checks portable on Windows
status: done
area: sdk
owner: codex-astra-fuzz
updated: 2026-12-18
links:
  - packages/repo-targets/test-utils/source-readers.mjs
---

Windows job 155380662336 failed to launch the VibeLang launcher and the
matrix fixture's Vitest entry point. The source reader uses VibeLang's
compiler command. The matrix links the installed tools directly. The input
check compares native absolute paths and the ESM fixture now reproduces
the two encodings of a tilde even on macOS.

Ten selected Vitest tests and the matrix entry point check passed on
Node 26.5.0 and 26.15.1. The package type check passed. The full matrix
needs PostgreSQL's initdb, unavailable locally. The discovery timeout did
not reproduce in a sparse checkout. Its query and deadline are unchanged.
