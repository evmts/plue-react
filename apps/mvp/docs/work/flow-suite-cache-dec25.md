---
title: Run the root flows suite from its declared inputs
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - .smithers/flows/PACKAGE.ts
  - .smithers/flows/test/release-operations.test.ts
  - .github/workflows/release.yml
  - .smithers/flows/release/pack-release.test.mjs
---

The suite imports workspace sources and reads registry prompts, manifests,
and the target index. Declare those inputs so the confined run can read
them and a change invalidates the result. The release workflow installs
the native helper in /usr/local/bin. Point subsequent steps there because
the sandbox cannot see the runner's temporary directory.

The lockfile tests now pack a local dependency offline. They run both
package managers, remove node_modules between frozen installs, check the
installed versions, and retain the empty-lock rollback check.

On Linux arm64 with the native helper installed, run
`smithers-build ci //.smithers/flows:suite --jobs 2` twice. The first
measurement took 43.15 seconds with 57 hits and two targets run. The
repeat took 5.71 seconds including startup with 59 hits. This measures
one target and its dependencies. Remote cache publication was off.
