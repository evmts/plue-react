---
title: Verify the process namespace before starting CI replay
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/ci/src/replay/Jail.ts
  - packages/ci/docs/getting-started/quickstart.md
---

A Debian container passed the read-only bind check and then refused
the private proc mount that replay requires. Exercise the actual
namespace setup before asking a user to install tools or run jobs.

The generated comparison workflow, quickstarts and onboarding prompt
now check a private PID namespace and proc mount as the replay user.
Keep the initial bind check for environments without bubblewrap.

The second check failed in a Debian 12 container where the first
passed. Both checks passed in an isolated Debian 12 arm64 VM with
bubblewrap 0.12.0. The new shell regression exercises both paths.
The comparison and docs suites passed 36 tests. The site and browser
suites passed 10 tests including command pins and the waitlist.
