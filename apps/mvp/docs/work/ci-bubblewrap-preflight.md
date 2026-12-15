---
title: Check bubblewrap before installing the CI replay
status: done
area: ci
owner: ci-onboarding
updated: 2026-12-14
links:
  - packages/ci/docs/getting-started/quickstart.md
---

Verify the quickstart inside Docker and a Linux VM with a small pnpm workspace.

The quickstart now checks bubblewrap before downloading the CLI. The probe and
the pinned rc.23 replay both failed to create a namespace in a Docker container
with SYS_PTRACE. The same probe succeeded in an isolated Debian VM. All 16 site
pages rendered and the landing page remained byte-identical.
