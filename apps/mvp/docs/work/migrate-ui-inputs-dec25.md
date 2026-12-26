---
title: Declare the UI modules that migration verification runs with Bun
status: done
area: build
owner: release-migrate-ui-inputs-dec25
updated: 2026-12-25
links:
  - packages/smithers/migrate/test/CurrentUi.test.ts
  - packages/smithers/migrate/PACKAGE.ts
---

Check the current UI fixture inside the migration suite's declared inputs.
Keep the real UI import, the project verification command and all coverage gates.

A temporary project containing only declared UI inputs failed to import
@smthrs/ui/status before the change. With the two style groups and the UI
entry point it returned "ok". The generated index preserves all 2,878 previous
targets. Only migrate:test gained dependencies.

All four CurrentUi cases, 13 workflow tests and 100 selected Smithers targets
passed on macOS. Linux still needs to confirm the confined run and reuse.
