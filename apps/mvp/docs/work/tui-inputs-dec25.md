---
title: Declare linked workspace inputs for the terminal checks
status: done
area: tui
owner: release-tui-inputs-dec25
updated: 2026-12-25
links:
  - apps/tui/PACKAGE.ts
  - packages/repo-targets/contracts/ci-inventory.test.mjs
---

The typecheck and both Bun suites now share typed lint's workspace source
groups. The unit suite also declares the formatting config and coverage roster.
Keep the terminal suite's additional compiler configs, tests and examples.

The CI inventory tests check dependency coverage. VibeLang loaded 1,727 linked
source files in the audit, all declared. A reduced checkout passed the typecheck
and both fixture tests after restoring the missing inputs. Reuse still requires
a successful confined run. Check the Linux job for fallback before claiming
a time saving.
