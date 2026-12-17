---
title: Match the packaged Flows quickstart to its release
status: done
area: sdk
owner: Codex (Flows quickstart packaging)
updated: 2026-12-17
links: [../../../../.smithers/flows/release/pack-release.mjs, ../../../../.smithers/flows/release/release-consumers.mjs]
---

Keep the public install commands on the verified version. Stage the npm and
pnpm instructions for the package being tested and verify the complete guide
before running it against the candidate registry.

All 70 pack tests and 26 consumer tests passed. The archive checks cover a
stale pin, an altered dependency or command, a changed source page and a
missing guide.
