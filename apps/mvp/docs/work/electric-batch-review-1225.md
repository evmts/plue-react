---
title: Refuse ambiguous Electric messages before adopting an offset
status: done
area: sdk
owner: Codex Electric package review
updated: 2026-12-25
links: [../../../../packages/effect-electric/docs/README.md]
---

The original wire checks accepted a complete row carrying a control or
event, and a control carrying an event. The same ambiguity affected
progressive snapshots. Four failing cases reproduced the issue.

The fix in 64b23115 keeps extra metadata valid. The 56 focused batch
checks passed, including the client retry path. The isolated package run
passed 323 tests with full measured coverage. Live services were outside
this run.
