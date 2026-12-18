---
title: Check file replacement against the host's sync capabilities
status: done
area: sdk
owner: codex-astra-outcomes
updated: 2026-12-18
links:
  - https://github.com/smithersai/smithers/actions/runs/50366101970/job/155380662147
---

Windows reports native permissions for confined files and refuses sync on a
raw read-only handle. Check the original mode, enforce the refusal before
rename and on replay, and exercise recovery through the confined host.
POSIX keeps the raw file and directory barriers. The containment example
accepts a runtime path so its test can use the same executable as the host.

The focused Node and Bun suites passed on macOS. A separate local fault
injection exercised the refusal and recovery assertions. Windows still needs
a native run.
