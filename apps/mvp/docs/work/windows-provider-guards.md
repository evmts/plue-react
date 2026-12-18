---
title: Run the offline model provider guards on Windows
status: done
area: sdk
owner: codex-astra-fuzz
updated: 2026-12-18
links:
  - packages/smithers/agent/model/scripts/provider-live.test.mjs

All eight checks in Windows job 155380662207 returned a null child status.
The offline harness selects Git Bash on Windows, sets its fixture path in
Bash and checks both command locations before invoking the runner.
Spawn errors now surface directly.

All eight cases passed on macOS with Node 26.15.1 and an isolated
environment. The fixtures include a directory name with a space.
No live provider or installed provider CLI ran.
