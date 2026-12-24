---
title: Verify recorded commands on both restricted and ordinary Linux runners
status: done
area: build
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/build/build-cli/test/ObservedRights.test.ts
  - ../../../../.github/workflows/recorder.yml
---

A restricted Linux runner cannot repeat a command that needs file rights
outside its jail. Verify the refusal, and exercise the ordinary rerun on
the recorder workflow's unrestricted child. Keep both recorder paths real.

The original CI assertion failed at line 183 under Linux with
`setpriv --no-new-privs`. The ordinary process passed the same cases.
Both states now check execution counts and the rights the recorder found.
The direct workflow also checks the actual recorder and permission state
so a missing recorder or an unexpected restriction fails the job.

The Linux container reproduced six failures before the change. Both
states passed the ten available checks afterward with strace. It lacks
native observation, private temporary mounts and a file-capable ping.
The recorder workflow covers the native path on GitHub runners.
