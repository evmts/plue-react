---
title: Optional Boat compute for CI jobs
status: done
area: sdk
owner: Codex Astra (ci-boat)
updated: 2026-12-14
links: [../features/ci.md, ../decisions/0181-ci-compute-placement.md]
---

The execution host can place a reviewed public CI job on Boat. Cloudflare remains the default.
The tests exercise the durable job and Postgres with scripted HTTP to avoid provisioning paid machines.
A network-controls account is needed for live verification. No deployment or account change is part of this work.
