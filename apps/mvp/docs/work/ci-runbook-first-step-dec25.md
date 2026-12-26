---
title: Accept an absent predecessor on the first release step
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - .smithers/flows/release/runbook/flow.ts
  - .smithers/flows/release/runbook/flow.test.ts
---

The planner drops fields with an undefined value. The first step has no
previous result, so requiring that key prevented the release graph from
reaching the first approval. The step envelope now accepts the missing key.
The runbook tests check the order of the two approvals, the directory
passed to each module and the typed denial when either approval is refused.
The tests use recording implementations for both approvals and releases.
