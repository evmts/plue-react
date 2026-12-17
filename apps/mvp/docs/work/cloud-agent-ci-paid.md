---
title: Agent checks in prepaid Cloud forks
status: done
area: ci
owner: Codex
updated: 2026-12-16
links:
  - ../../../sh/README.md
  - ../features/compute-billing.md
---

# Agent checks in prepaid Cloud forks

An agent can request all workspace targets from a running paid fork. The Hub
derives team and repository scope, reserves capacity before dispatch and uses
completed checks to prioritize likely failures on later runs. The owner pays
for the fork and a separate plan allowance bounds automated CI. The agent
cannot buy credits, open a paid machine or choose a different tenant.

[Enrollment and pricing](../../../sh/AGENT-CI.md) are operator-managed.
Activation needs a funded period, a measured overhead bound and a compatible
workspace CLI. The per-team classifier affects scheduling only. A retried
request uses the original reservation and cannot train a second time.
