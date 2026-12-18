---
title: Prepare Smithers 1.0.0 for the next npm publish
status: done
area: maintenance
owner: Codex stable release
updated: 2026-12-18
links: [../../../../RELEASE_SUPPORT.md, ../../../../.smithers/flows/release/release-resume.md]
---

The next publish targets 1.0.0 for all 54 public packages. The release plan
promotes each package to `latest` after verification, with `smthrs` last.
The packed `smithers-ci` README and guides select 1.0.0. Public installation
guides keep their verified pins until npm serves the stable release.

This change prepares the source. Rehearse the exact commit with the Release
workflow and verify the upgrade fixtures before tagging it. If the source
changes, refresh the changelog and rehearse the new commit.
