---
title: Avoid redundant file removals when restoring CI results
status: done
area: build
owner: ci-tenfold-uGEKoB
updated: 2026-12-23
links: []
---

A restored step must leave every path it removed absent. A package install may have created and removed many temporary files itself. A clean checkout has none of those files. Check for an entry before asking the worker pool to remove it. Look at the link itself so dangling links are still removed. Keep the archive checks, extraction, file times and fallback to execution unchanged.

The focused restore suite also exposed a failure of the source error check in the TypeScript module resolver. Use the existing fallback library set directly when the optional platform package is missing.

The regression replays setup after changing only an input to the next step. The setup is reused, the next step runs, and both a tracked file and a scratch file remain absent. The Linux run passed 730 tests across 19 files with four host-dependent skips. Type checking, lint and the public declaration comparison passed.

On a local temporary file system, removing 10,000 missing entries took 236 ms before and 12 ms after, using the medians of eleven paired trials. This measures the cleanup loop alone. A workflow without a restored step has no opportunity to save that time. No repository-wide speedup is claimed.
