---
title: Refresh the Patterns link check inputs in the target index
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-18
links:
  - ../../../../apps/patterns-site/PACKAGE.ts
  - ../../../../.smithers/target-index.json
---

Only the Patterns link check changed. The catalog and MCP updates added
46 tracked file inputs. A fresh whole-workspace listing rendered all 2,850
rows byte-for-byte with TargetIndex.render. The 36 Patterns tests and
eight target index tests passed locally. The full drift job runs separately
in CI.
