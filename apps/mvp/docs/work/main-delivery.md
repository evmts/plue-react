---
title: Deliver production changes through a deployment PR
status: in-progress
area: ci
owner: Codex Main delivery
updated: 2026-12-19
links: [../infrastructure.md, ../features/ci.md]
---

Ordinary merges update the proposal. A merged deployment PR authorizes
the matching Git tree and advances the durable Smithers queue. The
[runbook](../../../../.smithers/flows/rollout/delivery.md) covers all
11 production stacks and release candidates on npm.

[Local tests and a read-only GitHub plan](evidence/main-delivery/checks.png)
cover proposal refresh, exact-tree matching, refusal of stable publication,
SQLite recovery, rollback and tag replay. The integration tests use local
Git remotes and recorded GitHub and provider responses. The
[draft rehearsal](evidence/main-delivery/draft.png) covers GitHub source
selection, local review tests and the formatting gate. The review command
can open the deployment PR independently. Production still requires a
private lease and verification adapter, an enabled timer and live provider
and npm receipts.
