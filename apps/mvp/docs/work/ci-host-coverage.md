---
title: Verify upstream CI services across native hosts
area: infra
status: done
owner: Codex
updated: 2026-12-17
---

The Windows filesystem workflow runs the complete Node host suite on Windows and macOS. Both jobs must pass before the coverage job checks every source file, statement, function and branch arm across the two reports. Normal package runs still enforce all four 100% thresholds independently. The Linux CI suite remains separate.

The tests exercise Git workspace isolation, process tracking, namespace cleanup, daemon failure and mount quarantine. Mount protocol tests supply recorded-style filesystem data and faulting host operations, so they do not require privileged live NFS or FUSE mounts. The public workspace constructor always binds the native host.

The service now respects HTTPS, bounds daemon readiness messages and preserves a backing view when a failed NFS mount leaves a busy directory. Job timeout reports identify surviving processes even without procfs.
