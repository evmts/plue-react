---
title: Automatic distributed execution for hosted CI
status: done
area: ci
owner: codex-distributed
updated: 2026-12-16
links: []
---

## Execution

`smithers-ci setup --hosted` generates a repository workflow and a push and pull request manifest. A customer selects neither a fleet nor a worker count. Root package checks become independent jobs. Existing Smithers workspaces use the build CLI's zero-based shard contract and dependency closure. The generated machine count is bounded at eight and each machine gets the triggering SHA.

The host reuses the existing durable `@smthrs/flow` dispatch and `@smthrs/sandbox` job graph. The App reads the files through `@smthrs/integrations`, `@smthrs/crypto` binds the default-branch workflow and execution identity, and QuickJS returns data checked against a bounded command policy. The extra admission checks belong in the host because it owns the GitHub installation, Postgres transaction, machine selection and deployment quota. See [the operator guide](../features/ci.md#generated-hosted-ci).

## Verification

- Generator unit tests cover package-manager selection, invalid manifests, inert script names and every partition width over seeded Unicode labels.
- The 20 real build CLI shard tests passed, including dependency closure and partial planning.
- The generated QuickJS workflows ran through the real job engine against isolated local directories. Two npm processes ran offline. A barrier required both checkouts before continuing. One job failed as intended, the other passed and both released their machines. Transport metrics and spans distinguished a lost checkout from a failed command.
- The five worker suites passed 86 tests. Postgres tests cover simultaneous push and pull request admission, only one new start, quota exhaustion, removal of an installation, default-branch source binding and named-machine refusal.
- `Hosted.benchmark.test.ts` measured ten warm samples after one warmup at 1,000, 10,000 and 100,000 paths. The largest input generated eight jobs and a 2,209-byte serialized result. Local planning took 7.6 to 19.3 ms at that size. The regression gate bounds output size and graph width independently of host load.
- `infra/deploy/HostedImage.test.mjs` checks the image recipe installs and verifies bubblewrap, git, npm, pnpm, Bun and the CLI. No live Container, customer repository, paid benchmark or production webhook was used by these tests. Nested sandbox enforcement still needs a deployment check. The host passes no shared-cache credentials to untrusted package scripts.

The [deployment smoke test](../features/ci.md#hosted-deployment-smoke-test) supports a dedicated scratch repository. Playwright discovery passed locally. A production result requires an installed scratch repository and a deployment session.

## Launch recovery

A lost RPC acknowledgement cannot release a hosted quota slot. Migration `0143_hosted_ci_pending` keeps the private launch fields outside the run projection. The first transaction stores those fields and the run before delivery. A committed lease serializes delivery without holding a lock across the RPC. Acknowledged entries count toward the installation quota until settled and older than one hour. The next admission then removes them. Regression cases exercise failure before and after acceptance, quota refusal of a competing commit and identical replay from a different event.

A per-installation advisory lock protects the shared hourly limit and the four-working-run cap. Job machines also pass through the deployment-wide sandbox budget. Postgres tests race seven repositories, exercise removal and settlement, and lock the claim from a second connection while the start is in progress.

The durable `triggers/StartHosted` action keeps ownership after the ordinary 30-minute dispatch budget expires. Its backoff stops growing at five minutes. The outage regression compares both SDK retry policies after two hours and recovers four unacknowledged reservations without admitting a competing execution until settlement.

Revoked installation and deployment permissions trigger cancellation of unacknowledged starts. The durable owner retries a failed cancellation. After the receiver records its cancellation marker, an absent engine run can settle as stopped. The regression keeps a previously accepted working run charged and preserves hourly usage for stopped runs.
