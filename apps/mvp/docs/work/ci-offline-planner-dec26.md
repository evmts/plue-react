---
title: Keep offline CI planning independent of DNS
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/build/targets/src/SecretProxy.ts
  - packages/smithers/flows/platform-node/src/DestinationProxy.ts
  - packages/smithers/flows/platform-node/src/EgressHttpClient.ts
  - packages/smithers/test/BuildBundleFastPath.test.ts
---

Three local replay planners stalled while Node initialized the macOS DNS
resolver. Defer loading the resolver until an HTTP request or proxy needs
a hostname. Keep destination checks and address selection unchanged.

A module observer caught eager DNS imports on both the source and packaged
CLI paths before the fix. Both now plan a local shell target without loading
DNS. On macOS the build bundle, proxy and HTTP suites passed 250 tests with
five existing skips. RunnerExpression, RunnerSoftware and ResultActions
passed 11 tests with two existing skips. The hosted macOS spawn error
still needs separate confirmation.
