---
title: Check the homepage prompt against public repositories
status: done
area: sh
owner: Codex
updated: 2026-12-19
links: [../features/sh-homepage.md]
---

Evaluate the advice a developer receives and check its evidence and likely impact independently.

The suite uses the catalog’s `@smthrs/flow` actions and `@smthrs/engine`
test runtime to run separate Claude Code sessions. The CLI is the subject
of the test. Public workflow snapshots keep the judge’s reference notes
out of the answer session. The prompt now asks for a follow-up commit,
unchanged inputs and the checks that must still run.
