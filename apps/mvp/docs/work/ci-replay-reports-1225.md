---
title: Save one user-facing run for a replay
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/ci/src/replay/Replay.vibe
  - packages/ci/src/cli/Saved.ts
---

Each disposable build was saving a second report for a checkout that
replay removes. That path can spend five seconds checking Git state.
Set `SMITHERS_CI_SUPPRESS_SAVED_REPORT` on the child CLI only. The child
still writes its results file, the step sees no extra variable and the
parent still saves the replay report.

## Local measurement

Create two commits in a temporary Git repository. The first adds a
`macos-latest` job that runs `sh check.sh` and a script that exits zero.
The second changes only an unrelated note. From that repository run
`node "$checkout/packages/ci/bin/smithers-ci.mjs" --commits 2 --no-apply-check --json`
with the same temporary home and warm Node and VibeLang caches. Time
the entire command. Compare the saved report with stdout and compare
per-commit outcomes, counts and mismatches between revisions.

On macOS with Node 26.15.1 the original took 26.6 and 29.4 seconds.
The revision took 18.4, 15.1 and 18.1 seconds. Restoring the original
between the second and third revised runs brought back the delay.
Median elapsed time fell from 28.0 to 18.1 seconds. Each run saved a
report matching its JSON output. All five agreed on job outcomes and
counts with zero mismatches. This small workload measures local replay
overhead. Hosted workflow duration and queue time need separate checks.
