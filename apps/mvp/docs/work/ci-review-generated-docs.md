---
title: Synchronize the generated skill field reference
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/smithers/flows/core/docs/api.md
  - apps/site/scripts/sync-api-docs.mjs
---

Regenerate the site reference after documenting Unicode field limits and missing values.

The API generator reported drift only in the core reference. After regeneration all 51 managed pages matched, with three maintained by the separate ingestion command.
