---
title: Restore release and package checks on main
status: done
area: sdk
owner: codex-windows-ci
updated: 2026-12-15
links:
  - https://github.com/smithersai/smithers/actions/runs/49598893599
---

The planners check the CLI runtime pin independently of the VibeLang compiler.
The errors docs match the published dependency range. The public export checks
cover the two documented Zembed adapters and NixExport, keeping the existing
surface intact. The image-loading test runs a cell in Bun. The board treats
work in review as in progress.

All 70 board and contract tests passed with the matching three Effect adapter
overrides in the release change. The errors suite passed 78 tests with one skip.
All 15 Zembed tests and the harness import rules passed.
