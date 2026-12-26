---
title: Verify Smithers package examples and setup instructions
status: done
area: sdk
owner: Codex SDK documentation review
updated: 2026-12-25
links: [../../../../docs/libraries.md]
---

Verified the target graph from a clean install. The published build CLI
reported `//:pnpmInstall` as the single prerequisite of `//:test`. The
explicit pnpm constructor accepts the workspace runtime declared by the
revised examples. Registry releases can lag behind source version pins.

Checked 22 build declarations and 71 public namespace exports. The local
evaluation printed a greeting, the registry listed the sample flow, and two
executions on one in-memory engine ran the action once. Both Maintainer
browser suites passed with the Chromium build installed through the MVP app.
