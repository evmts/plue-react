---
title: Identify the failing file in the run that supplied the verdict
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/docs/cli.md
  - .smithers/flows/evidence/state/CLI.md
---

A final failure can be buried between a test listing and a long coverage
table. Capture the first recognized Vitest failure after redaction. Reset
the fingerprint each time a new attempt starts. Keep discarded attempts
separate, including when the fallback fails in a different file.

The portable reader resolves a fingerprint against a package at the
sampled revision. The operator supplies the approved batch targets.
A missing index leaves the target failure visible without a file link.

The Linux fixture failed before the change. Afterward both the verdict and
discarded-attempt fixtures passed. The reader and CLI passed 122 tests.
The four focused reporter and cache files passed 132 cases. Their partial
coverage still failed the package-wide threshold.
