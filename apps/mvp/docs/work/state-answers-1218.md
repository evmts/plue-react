---
title: Answer operational questions with dated evidence
status: done
area: observability
owner: codex-release
updated: 2026-12-18
links:
  - .smithers/flows/evidence
  - docs/libraries.md
---

Add a read-only evidence query to the release workspace. Compare the version under test with the version users can install. Evaluate correctness and answer latency together.

The reader handles overlapping queries, deadlines, stale observations and
differences between the tested and installed versions. The package declares
both new test files in the evidence binding checks. The [guide](../features/system-state.md)
links to the local example. See the [design decision](../decisions/operational-evidence.md).
