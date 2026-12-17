---
title: Measure the Smithers CI site funnel
status: done
area: ci
owner: Codex (ci-funnel)
updated: 2026-12-17
links: [../features/ci-site-measurement.md]
---

The site uses the existing Effect UI renderer from the library catalog
and browser APIs. Voluntary quickstart feedback and browser return
measurement are separate opt-ins. A SQLite-backed Durable Object stores
counts. The site Worker and daily Smithers workflow must bind the collector
and report reader at deployment.

The five local workerd and browser evaluations passed alongside the six
inquiry and splash tests. Seed 1217 with 256 events at concurrency eight
measured 8.8 ms p95 for local writes. Clicking to share a voluntary answer
took 54.3 ms to confirm locally. Neither number describes a deployed service.
TypeScript passed in strict mode. The docs projection and 54 tarball checks
passed directly. The docs-sync flow launcher could not locate the native
smithers-jj-export helper in the test workspace.
