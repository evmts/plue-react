---
title: CI and Cloud incident delivery and coverage
status: done
area: ci
owner: codex-ci-observability
updated: 2026-12-18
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

## Waitlist notification evidence

Tracked tagged invitations from list metadata through internal inquiry batches
and signed delivery or failure. Preserved sender behavior, existing alert keys
and all public probes. Tested mixed batches, duplicate intake, wrong recipients,
late failures, observer gaps and the status page's human support links locally.
See [waitlist checks](../features/ci-monitoring.md#waitlist-notice-checks).
Deployment, a matched live invitation receipt and a human reply remain unverified.

## Receipt coverage review

Separated ambiguous and expired history from active webhook deadlines. Verified
API mode, simultaneous incident and inquiry collection, source changes,
historical subject formats, expiry and retained failures with offline fixtures.
The launch owner sets the free local and self-hosted policy and Cloud waitlist
wording. Keep the status page aligned with the [access page](../../../../packages/ci/scripts/site/pricing.md).

Verified that an older unverifiable notice no longer hides recovery of a
separate overdue delivery. The collector keeps one coverage finding open
through repeated observations and gaps without repeating notifications.
