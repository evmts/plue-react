---
title: Confirm batched file edits from guest reports
status: in-progress
area: flows
owner: Codex release coordination
updated: 2026-12-18
links: [../../../../packages/smithers/flows/sandbox/src/internal/linuxBatch.ts]
---

A clean exit hid missing write confirmations and explicit refusals. Count
confirmed changes in order and report the first unconfirmed change when
a diagnostic is incomplete. Keep the guest lock and version checks.

Four failing response cases now pass. The focused Node and Bun suites
passed on macOS. The real shell returned the expected status for both
held locks and stale versions. Rerun the unchanged Linux two-writer
test on CI before attributing that intermittent failure to the parser.
