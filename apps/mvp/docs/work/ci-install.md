---
title: Explain the Smithers CI version pin
status: done
area: ci
owner: Codex (ci-install)
updated: 2026-12-17
links: [../features/ci.md, https://ci.smithers.sh/docs/getting-started/quickstart]
---

The npm bootstrap package at `0.0.0` has no executable. Reproduced the npm
error in an empty directory with `npm exec --ignore-scripts --yes -- smithers-ci@0.0.0 --help`.
The published release candidate has a CLI. Explain the version pin and how to
recover even after npm tags move.

The quickstart now explains the npm error and links to pinned inventory
commands for npx and pnpm. The docs index, command reference, source README
and publication README explain why the version pin matters. See
`packages/ci/test/docs.test.ts` for the regression. The docs test suite,
browser tests, typecheck, formatting and both docs flows passed.
