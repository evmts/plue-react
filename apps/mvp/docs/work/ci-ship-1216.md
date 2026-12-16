---
title: Verify the Smithers CI package and replay before launch
status: in-progress
area: sdk
owner: Codex (CI release coordination)
updated: 2026-12-16
links: [ci-rc24-effect-peers.md, ../../../../packages/ci/docs/about/benchmarks.md]
---

Check the release plan against the publisher. A prerelease of smithers-ci
takes both next and latest. Other prereleases take next. Keep all changes
to tags behind the release workflow.

Track omissions on each revision of a replay, exercise the generated Linux
workflow and test the packed client outside the workspace. Keep predictive
ordering in preview and report the SDK integration separately from local
cache replays. The agent SDK example uses dedicated build settings.

Library catalog entries used here include the Smithers build graph, the
release flows, Effect Schema for report validation and Effect UI for the
public site.

Reviewed seven declaration changes for rc.24. The generated GitHub Actions
tool pin now supports Windows. Smithers CI adds the macOS Git resolver,
an optional cleanup argument to settle, a renderer for interrupted progress,
and a reusable bubblewrap installation script. Replay reports accept optional
per-commit coverage and the summary collects exclusions across all revisions.
Keep the new fields optional so older reports still decode. Comparison
requires evidence for every pair.

On Linux, the rebuilt tarball replayed three commits under Node 26.10.0 and
22.19.0. The fixture reused a check twice and reran it on an input edit.
Both verdicts passed for each pair. Repeated apply and apply --check passed.
The lower runtime can still see an engine warning from the optional terminal
UI dependency. Use Node 26.4 or newer for strict installs.
