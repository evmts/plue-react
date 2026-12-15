---
title: Repair Smithers CI replay checks
status: blocked
area: sdk
owner: Codex ci_tests
updated: 2026-12-15
links: [https://github.com/smithersai/smithers/actions/runs/49598893599]
---
The testNative and testRest checks still need a full run on macOS and Linux.

Job retries reused a directory before deferred cleanup had finished removing it.
The replay now waits between attempts, excluding teardown from the timed work.
The ordering regression failed before the fix and passed afterward alongside
the real Wave 10 applied and warm replay on macOS. The catalog entry for
Smithers flows remains unchanged. The fix uses the replay's existing Effect scopes.

On macOS, Apple's launcher failed to locate the selected developer directory.
The inventory read then reported a valid checkout as missing. Use the Command
Line Tools executable for both absolute invocations and steps launched by a shell.
The regression checks both paths against a real commit inside the offline replay
profile. It passed on macOS after the change. No filesystem access was added.

The native refusal fixture requests the local operating system. The shell-only
native fixture does not need an Apple SDK or a jj workspace exporter. Its
launcher drops both inputs so an inaccessible host installation cannot force
a cache miss. The cache assertion still requires real reuse. In diagnostics
on macOS with a trusted linked test tool, the build reported "cannot identify SDKROOT" before this change
and reused the unchanged target afterward.

The Linux workers need a fresh run. Native macOS fixtures that link the host
CLI or TypeScript tools from outside the copy still need a self-contained
installation. No production or test confinement setting was relaxed.

The applied-workflow tests also use the host runner and the job's own temporary
directory. Three selected AsApplied tests passed with the macOS offline profile,
including commit identity across steps and the unchanged checkout after apply.
