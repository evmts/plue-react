---
title: Connect a repository and reproduce CI failures
status: done
area: sdk
owner: Codex CI integration
updated: 2026-12-16
links: [../../../../packages/ci/src/live/Check.vibe]
---

Use the catalog's Smithers build CLI for verification and the existing Git
and Effect platform services for local checkout identity. A reproduction
is a diagnostic run and can never publish a required check.

`test/live/Entry.test.ts` exercises preview without writes, conflict and
symlink refusal, ordinary and hosted npm setup, running the generated
graph, an exact failed-target retry, invalid receipt inputs, dirty checkout
refusal and a fresh checkout of the requested SHA. The recorded identity
includes the platform and Node runtime. Dependency installation remains
the checkout owner's responsibility. Release and deployment prerequisites
are tracked with the corresponding GitHub and hosted changes.
