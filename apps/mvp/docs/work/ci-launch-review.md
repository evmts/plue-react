---
title: Smithers CI launch review
status: done
area: sdk
owner: Codex (ci-launch-review)
updated: 2026-12-15
links: [../../../../docs/blog/smithers-ci-launch.md, ci-rc24-effect-peers.md]
---

The site uses the library catalog’s Effect UI entry. The new static build
includes the public page index for agents and the launch article. The
homepage distinguishes the predictive preview from the pinned replay.
The benchmark page separates four-commit replay, warm local validation
and simulated scheduling. Recompute the WhatsABI ratio from the 15 stored
pairs in the site test.

The site and offline deployment checks passed (14 tests), as did the 14
CLI documentation tests. The pinned rc.23 help command launched with npm.
An unversioned invocation still resolves to a bootstrap package without a
binary. Keep the pin until the consumer version has been verified.
