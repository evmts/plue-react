---
title: Refresh generated references when cutting a release
status: done
area: release
owner: codex-release
updated: 2026-12-25
links:
  - .smithers/flows/release/cut-release.mjs
  - .smithers/flows/release/cut-release.test.mjs
  - apps/site/scripts/gen-cli-reference.mjs
  - apps/site/scripts/ingest-reference.mjs
---

A version bump changed the CLI help and API source pages. The Site job
failed both reference checks and both tests of clean generation. Rebuilding
those pages changes the full text bundle too.

The release cut now refreshes CLI data, the CLI reference, the package API
pages and the text bundle in that order. It checks each tracked generator
again after writing. The public installation guide keeps its independently
verified pin.

Run the release cut fixture tests with Node and run
`pnpm exec smthrs ci '//apps/site/...'` to verify the generated files.
