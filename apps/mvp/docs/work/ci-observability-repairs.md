---
title: CI and Cloud incident delivery and coverage
status: done
area: ci
owner: codex-ci-observability
updated: 2026-12-17
links: ["../features/ci-monitoring.md"]
---

Repair incident delivery, independent monitoring, coverage checks, private error logging and reporting. Exercise the failure paths and document bounded operator checks.

## Implementation and checks

- Persisted safe mail keys and sender evidence, kept ambiguous attempts for
  reconciliation, and tested incident and recovery using an intercepted adapter.
- Separated aggregate write failures, consent-disabled data and HTTP outcomes.
  The operator reads gaps, continuing latency breaches and recovery evidence.
- Added allowlisted Cloud records, measured stage and publication outcomes, and
  tested restart, duplicate, refused and missing records against SQLite.
- Added ordered per-destination canary retries, durable scheduler state,
  independent heartbeat checks and an exact hosted smoke receipt.
- Ran Cloud typecheck, lint, unit, browser and local Postgres waitlist checks.
  See [operator steps](../features/ci-monitoring.md) and
  [Cloud outcome checks](../../../sh/CLOUD-OBSERVABILITY.md).

Deployment and recipient verification are separate. Confirm production log
ingestion, a remote destination and a completed opted-in hosted smoke before
declaring coverage. Preserve historical ambiguous mail until reconciled.
