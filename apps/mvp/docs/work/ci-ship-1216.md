---
title: Verify the Smithers CI package and replay before launch
status: blocked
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

The follow-up review covered eight updated declarations and two new
internal modules for baseline progress and report timing. The export map
and the signature of `ReplayReport.comparisonOf` are unchanged. Older reports
can omit comparison and elapsed time. The report now keeps raw timings
for passing pairs and withholds speedup claims when coverage, tool versions
or verdicts disagree. The new `observedTimings` helper is internal.

On Linux, the rebuilt tarball replayed three commits under Node 26.10.0 and
22.19.0. The fixture reused a check twice and reran it on an input edit.
Both verdicts passed for each pair. Repeated apply and apply --check passed.
The lower runtime can still see an engine warning from the terminal UI
dependency. Use Node 26.4 or newer for strict installs.

Strict installs and replay also passed with Node 26.4 and npm 11.16.0.
The native suite passed 160 tests with full coverage. The full rest run
missed its threshold. Its timeouts passed on retry. Focused MCP, worktree,
ranking and report tests address the missing coverage. Hosted checks still
need to verify the combined release.

The registry serves 0.0.0 as latest and rc.23 under staging at preflight.
The maintainer confirmed trusted publishing and dist-tag permissions for
smithers-ci on release.yml in npm-publish. The release uses npm 11.21.3
for these writes. Verify both tags from the registry after publication.
Other packages still use the repository token for tag writes.
Keep public install examples on rc.23 until the promoted artifacts and
matching CLI pass clean install and replay checks.
