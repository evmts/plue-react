---
title: Check the integration checkpoints migration in the release smoke test
status: done
area: release
owner: release-checkpoints-dec25
updated: 2026-12-25
links:
  - .smithers/flows/release/fixtures/release-public-api.mjs
  - packages/smithers/agent/integrations/src/core/Migrations.ts
---

The release fixture requires the fourth migration in order. It also checks
that the raw files stay private. Both module modes reproduced the old assertion
failure on local packages and passed with the corrected fixture.
