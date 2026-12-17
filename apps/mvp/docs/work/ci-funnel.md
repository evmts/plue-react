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

The six local workerd and browser evaluations passed alongside the six
inquiry and splash tests. Seed 1217 with 256 events at concurrency eight
measured 10.4 ms p95 for local writes. Sharing a voluntary answer took
56.8 ms to confirm. With measurement requests held open, navigating to
the quickstart and copying its prompt took 109.9 ms. These are local
observations. TypeScript passed in strict mode. Both Smithers docs-sync
flows passed with the configured native helper, including 54 tarball checks.
