---
title: Verify CI verdicts across grouped retries and incomplete evidence
status: done
area: evidence
owner: codex-ci-verdict
updated: 2026-12-25
links:
  - .smithers/flows/evidence/state/state.test.mjs
  - .smithers/flows/evidence/state/cli.test.mjs
---

Two shards can share a batch label while one recovers and the other fails.
Keep the discarded file and timer separate from the final failure. Check
both ingestion orders and remove the final fingerprint to exercise older
reports. A clean head must also preserve earlier replay disputes, matching
failures, omissions and the reported flaky count.

Drive one MCP session through a push, failure, recovery and loss of the
latest receipt. The old reader before 5b83b36575 showed 2/2 passes for
different revisions. The reader before 32741963f1 lost the discarded
group. Both regressions failed there. Removing the replay dispute count
in a temporary copy also failed the new test.

On macOS arm64 with Node 26, all 127 evidence binding, state and CLI tests
passed. The 18 cold and warm scenarios passed. A separate check fed the
Build CLI parser's failure keys into the workspace reader and verified both
files. These checks use local evidence and make no hosted release claim.
