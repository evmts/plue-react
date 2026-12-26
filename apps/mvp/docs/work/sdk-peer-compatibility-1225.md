---
title: Check the published Effect peer range against package guides
status: done
area: sdk
owner: Codex package compatibility review
updated: 2026-12-25
links: [../../../../RELEASE_SUPPORT.md]
---

Compare the Effect ranges in the package manifests and the release policy
with installation instructions. Keep the tested workspace version distinct
from the range available to an application.

Updated 37 packages to distinguish the supported `^4.1.1` range from the
`4.1.1` workspace pin. All 53 published rc.29 manifests and the local rc.30
manifests agree. All 15 release peer checks passed. A clean strict-peer
installation loaded the testing package with Effect 4.1.1 and Vitest 5.
