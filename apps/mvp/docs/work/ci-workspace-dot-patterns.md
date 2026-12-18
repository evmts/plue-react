---
title: Read workspace names containing consecutive dots
status: done
area: sdk
owner: codex-astra-fuzz
updated: 2026-12-18
links:
  - packages/ci/src/inventory/PackageJson.vibe
---

Inventory skipped `libs/api..v2` and kept the excluded `tools/old..cli`.
It now treats only a complete `..` segment as a parent directory.

Both the real repository regression and the first generated case (`api..v2`)
failed before the fix. The bounded suite pairs inclusions and exclusions
across three prefixes, three suffixes and four segment choices. All 135
source and inventory reader tests passed with full statement, branch,
function and line coverage of `PackageJson.vibe`.
