---
title: Profile Bun onboarding and verify reuse on the first run
status: done
area: ci
owner: Codex (bun-opt-1217)
updated: 2026-12-17
links: [../features/bun-workspaces.md]
---

A warm SDK run rebuilt nothing but still scanned the workspace for Node
compatibility and rechecked exports. The Bun setup now recognizes the two
reviewed revisions of the SDK workflow inputs. Incremental runs can reuse
both checks on the same trusted worker. The ordinary invocation runs them.

The onboarding prompt and both skill entry points use the same preview.
Run the trial in a disposable checkout. Compare measured wall times with
the longest dependency path, investigate remaining work, change one safe
configuration choice and measure again. Keep all required workflows intact.

## Reproduce

- From the Bun preview directory run `bun test ./workspace.test.mjs ./impact.test.mjs`.
  Cover repair, invalidation, mismatched results and deliberate failure recovery.
- From the repository root run `node --test packages/ci/scripts/splash.browser.mjs`
  to check the rendered prompt and clipboard, then
  `node --test packages/ci/evals/bun-onboarding.test.mjs` to verify both skill
  commands and the SDK configuration.
- On an isolated worker use the SDK command in the
  [skill](../../../../.agents/skills/smithers-ci/SKILL.md#optimize-bun-onboarding).
  For the 154-file revision, set `SMITHERS_SDK_PROFILE` to the absolute path
  of the resulting profile when running the onboarding test. It checks
  reuse, file outcomes, edit coverage, failure detection and the change
  in elapsed time. Investigate slow repeats on the same runner.

## Fork measurement on December 17

The [isolated rehearsal](https://github.com/roninjin10/js-sdk/actions/runs/50187015926)
on SDK f11e8c52 used Ubuntu ARM, Bun 1.4.1, Node 20.19.4 and four workers.
On this runner the forced ordinary pass took 340.776 seconds. Preparation
took 118.954 seconds. A warm control forcing all four standalone checks took
6.156 seconds, including the CLI smoke test on the longest path. The warm
repeat took 1.053 seconds. Node compatibility went from 3839 ms to 52 ms
and export validation from 930 ms to 8 ms. The control also forced two
checks already eligible for reuse, so the difference includes their cost.

All four runs accounted for 154 Web files, 2044 passes and four skips. The
repeat reused 153 files. A test edit took 8.949 seconds including Web lint
and 20 test files. The injected error was detected and recovery passed.
A Web source edit took 172.395 seconds with three tasks rerun and 66 test
files. The shared edit took 235.097 seconds with 13 tasks rerun and 146
test files. Web bundling and the downstream example build still dominate
these edits. All probes appended temporary code and restored the files.
These are single-run observations for the configured scope.
