---
title: Run generated link and subprocess fuzz cases on Windows
status: done
area: sdk
owner: codex-astra-fuzz
updated: 2026-12-18
links:
  - packages/smithers/build/targets/test/TargetsWorkflowAndGen.fuzz.test.ts
  - packages/smithers/build/targets/test/TargetsWave9C.fuzz.test.ts
---

Windows job 155380662204 reported generated link drift at seed 20261127
and two extensionless fixture launch failures. Node stores relative Windows
link targets with native separators. The check accounts for that conversion
and the fuzz case opens the link from each generated directory depth.

The Docker and review CLI fixtures now use Node subprocesses. The Docker
case checks the exact cleanup attempt count for each response. All three
selected cases, both type checks and formatting passed locally on macOS.

The follow-up review exposed a false positive. The Docker refusal test
failed during payload validation. It now checks the intended refusal and
diagnostic. The signal and timeout cases check their failure reasons too.
The review CLI cases passed with the process service advertising Windows
on macOS, including a check that Node launched each module. The generated
link case now checks absolute and relative targets at the same seed.
