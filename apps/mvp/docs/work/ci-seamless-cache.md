---
title: Local builds warm the shared target cache
status: done
area: sdk
owner: Codex ci-seamless-cache
updated: 2026-12-16
links:
  - ../features/ci-peer-cache.md
  - ../../../../packages/ci/docs/concepts/cache.md
  - ../../../../packages/smithers/build/docs/workspace/remote-caching.md
---

The library catalog's `@smthrs/build-cli` owns action keys, evidence,
output confinement, remote retries, CAS verification and telemetry.
The existing Smithers CLI login, Worker MCP authentication and CiArtifacts
bucket supply account access and storage. The Worker accepts a private
subset of the build protocol. The generic cloud object store does not
implement the CLI's action envelope and missing-digest probe.

The local CLI binds the remote key to the service and repository. On disk
it also partitions metadata by a credential-specific HMAC. A renewed
login incurs a local miss and can hydrate the same remote key. Review
found the initial local account switch could reuse the previous account's
index. A disk regression test now covers original, other, renewed and
repeated logins.

## Local verification on 2026-12-16

- Build CLI ran 334 tests in seven suites. The entry and cache validation
  suites need a physical TMPDIR on macOS. The build CLI and infra
  VibeLang test projects passed type checks.
- CI ran eight tests across the check and cache suites, including 12,288
  combinations of host guards and 1,024 generated cases. The dedicated
  CLI login test passed.
- Two Worker suites passed 22 tests with isolated PostgreSQL and Miniflare R2.
  They cover grant type, role changes, revocation, pins, cross-account
  misses, read-only access, CAS verification, deduplicated probes, account rate limits and immutable publications.
- The infra test runs separate CLI processes in independent Git checkouts
  against the authenticated Worker protocol on loopback. The post-review
  run published 780 bytes from A and restored 780 bytes on B. The next
  check hit disk with no network. A merge check reran locally, and an
  input change missed without publishing from the reader. A refused credential caused one 401 and a local rerun without any upload.
- To collect the same observation from the infra directory, run
  `SMITHERS_BENCH_PEERS=1 node_modules/.bin/vitest run worker/test/peer-cache.test.ts --reporter=verbose --silent=false --coverage.enabled=false --maxWorkers=1`.
  The local sample measured 25 ms of remote work publishing and 20 ms
  restoring. Wall clock depends on compiler load. The gate checks hits,
  bytes and request boundaries.

Production verification needs the deployed route, CiArtifacts binding
and two signed-in machines with access to the same repository.

Two separate CLI processes also passed through the hosted OAuth route
over loopback with PostgreSQL and Miniflare R2. The reader restored the
writer's output, including the encoded action key, with a read-only grant.
