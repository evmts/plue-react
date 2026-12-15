---
title: Restore jj installation on Windows runners
status: in-progress
area: sdk
owner: codex-windows-ci
updated: 2026-12-15
links:
  - https://github.com/smithersai/smithers/actions/runs/49598893599/job/152751191012
---

Windows failed before tests when the tool installer tried to run unzip.
The CI generator and the other installer consumers now pin
[install-action v2.91.2](https://github.com/taiki-e/install-action/releases/tag/v2.91.2).
It keeps checksum verification and falls back to 7-Zip on Windows.
The jj and ripgrep versions are unchanged.

The generated workflow passes `smthrs lint //:ci`. All 152 generator tests
passed and all 34 installer calls in five parsed workflows use the new pin.
The next Windows run must verify the installation on the hosted image.
