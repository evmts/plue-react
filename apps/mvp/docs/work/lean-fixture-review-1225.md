---
title: Verify Lean fixtures after a proof change
status: done
area: sdk
owner: Codex documentation review
updated: 2026-12-25
links: [../../../../docs/architecture/lean-projects.md]
---

Check the fixture verification commands after the latest proof changes.
Distinguish proof audits, table comparisons and fixture-only runs.

Lean 4.32.0 audited 401 proofs and regenerated 24 reference tables across
the six models. All tables matched. With Lean absent, all six checkers
accepted the original fixtures in `--test` mode and rejected stale inputs.
