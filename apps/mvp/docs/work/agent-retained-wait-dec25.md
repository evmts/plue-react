---
title: Recheck a retained module wait during completion
status: done
area: agent
owner: release-retained-wait-dec25
updated: 2026-12-25
links: []
---

A parked run can briefly lose its event wait between the first read and
the writer transaction. Use the existing polling budget for that gap. Leave
the writer before sleeping and repeat all checks before writing intent.
If the next wait requires approval, completion is still refused.

Both regression cases failed before the change. The two session suites
passed all 279 tests afterwards. They cover pending input, a concurrent
steer, missing waits, terminal runs, approvals and interruption.

BudgetAcrossProcesses and RunawayGuard already close the first host before
starting each successor. Ask for the existing confirmation immediately in
those fixtures. Keep production timing, the live budget clocks, and all
26 restart cases. AgentSessionFailures still checks the default takeover
threshold and the refusal one millisecond before it.
