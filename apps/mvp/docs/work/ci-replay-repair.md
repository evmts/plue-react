---
title: Repair Smithers CI replay checks
status: in-progress
area: sdk
owner: Codex ci_tests
updated: 2026-12-15
links: [https://github.com/smithersai/smithers/actions/runs/49598893599]
---
Investigating testNative and testRest failures on macOS and Linux.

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
