---
title: Bound skill field validation
status: done
area: flows
owner: astra-clarity
updated: 2026-12-18
links:
  - packages/smithers/flows/core/src/Markdown.ts
---

Keep the Agent Skills Unicode limits while removing duplicate scans and temporary arrays.

The registry calls `Markdown.parseSkill`, which delegates to the same validator as callers with parsed fields. Both paths now stop counting at the first excess code point. All 171 core tests passed with full coverage.
