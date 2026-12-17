---
title: Live Smithers CI feedback on GitHub
status: blocked
area: ci
owner: codex-ci-github
updated: 2026-12-16
links:
  - ../features/ci-live-checks.md
  - ../../../../packages/ci/docs/getting-started/quickstart.md#one-report-per-pull-request
---

The CLI uses the library catalog's `@smthrs/integrations` GitHub client
through Effect HTTP. The durable CheckRun action lacks annotation support.
The CLI reconciles with the SDK client using the Actions app, commit, run
and attempt. It leaves the hosted status publisher unchanged.

A single comment and check follow trusted verification. The generated
workflow isolates the two writers from the read-only project job. It runs
the start writer alongside verification. The finish writer requires the
job result and a matching receipt. Only relative source coordinates and
bounded counts cross jobs. No target text, log or command is accepted as
Markdown. In a trusted single job the reporter also streams intermediate
counts and first failure. The final verified receipt remains authoritative.

## Evidence

Run Vitest from `packages/ci` with `--maxWorkers=1 --coverage.enabled=false`
and the following files under `test/live/`. All 18 tests passed.

- `Workflow.test.ts` parses generated YAML and shell for all managers, runs
  the CLI in a new Git repo with a plain npm project, and checks success,
  failure and exported coordinates. No project installation of Smithers.
  The generated checkout and both writers use the event head. A merge
  receipt cannot pass for a different head. Pushes select the default branch.
  Shell tests cover Yarn Classic and modern flags with and without a lockfile.
- `GitHub.test.ts`, `Reporting.test.ts` and `Progress.test.ts` exercise real
  subprocesses, the SDK over loopback HTTP and failure paths. Exhaustive
  enumeration covers 6,250 short status sequences and verdict combinations.
- `Feedback.fuzz.test.ts` uses the catalog's `@smthrs/fuzz`, seed 20261216,
  512 cases. Checks reject accidental pass verdicts and leaked diagnostics.

`vitest run --config vitest.benchmark.config.ts test/live/Feedback.benchmark.test.ts`
passed. Run one warmup and ten reductions of 100,000 synthetic rows. Each
result must conserve counts and fit ten annotations within 8 KiB. Measured
warm times in milliseconds on the shared development machine were 7.94,
0.97, 0.93, 0.93, 1.42, 2.07, 1.28, 1.96, 3.85 and 16.24. This excludes
subprocess and network time and makes no production performance claim.

## Release dependency

The generated workflow pins `smithers-ci@1.0.0-rc.24`. The registry returned
404 for this version. It needs publication with the new commands before
a production workflow smoke test. No external PR was modified. A hard kill
can leave an in-progress report until the next attempt.
