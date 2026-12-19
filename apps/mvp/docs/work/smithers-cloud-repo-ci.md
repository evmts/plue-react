---
title: Check this repository on Smithers Cloud
status: in-progress
area: ci
owner: Codex Flows
updated: 2026-12-19
links: [../features/ci.md]
---

Run the generated workspace check on the exact pushed or proposed commit.
Keep the current checks until Cloud reports a verified result on both event types.
Check native platform coverage separately before retiring platform jobs.

The committed plan comes from the workspace generator in
`packages/ci/src/live/Hosted.ts`. The projection keeps existing flow
bindings. The QuickJS suite checks the plan against the Cloud worker's
command policy, including shard coverage and the events that start it.

[Local plan and test output](evidence/smithers-cloud-repo-ci/plan.png)

Production acceptance requires a matching installed repository, an
invitation under the scoped hosted policy, available capacity and the
pending-launch migration. Preserve the existing GitHub checks until
the Cloud runs are recorded. Do not grant broad custom-flow privileges
to turn on a single generated check.
