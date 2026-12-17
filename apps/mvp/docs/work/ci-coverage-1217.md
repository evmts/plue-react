---
title: Strengthen Smithers CI verification
status: done
area: sdk
owner: Codex (CI coverage)
updated: 2026-12-17
links: [../../../../packages/ci/README.md]
---

Added behavioral tests for portable workflows, predictive selection, saved runs, publication recovery and worktree
cleanup. The coordinator now handles a split CRLF at the byte limit and discards the remainder of a rejected stream.

Control frames can arrive before the worker finishes loading. A cancelled queued request receives exit code 143
without running. Shutdown seals the queue, and closing a client releases a caller waiting on an interrupted
output callback. Saved benchmarks reject an attempt number the worker cannot read before creating a directory.

The [Lean lifecycle models](../../../../packages/ci/spec/lean/lifecycle/README.md) document the safety properties,
their boundaries and how to reproduce the checks. The regular tests consume the checked-in reference tables.
The production language and test configurations both typechecked. All 149 named proofs and the focused suite passed,
including 15 generated properties at 1,000 runs each. The twelve synthetic benchmarks check their results outside
the timed sections. The 400-target graph now has 400 distinct labels.

Two local V8 runs covered every branch, function, line and statement of the coordinator protocol, replay activity,
worktree host and MCP server. Full local replay stopped at the free-space guard. The four package jobs still enforce the existing
coverage thresholds. Remaining verification work includes distributed worker leases, cache publication races,
job cancellation during command execution and the full replay loop across processes.
