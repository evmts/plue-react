---
title: Verify zembed asset loading in the browser and CLI tests
status: in-progress
area: sdk
owner: codex-windows-ci
updated: 2026-12-15
links:
  - https://github.com/smithersai/smithers/actions/runs/49598893599/job/152751190972
---

The bundled agent worker requests zembed/zembed-cell.wasm relative to the
worker URL. The browser test server served only SQLite and jj images. Resolve
the image through the same agent and harness as the worker and serve that
asset for the agent suite.

Both agent tests failed with EngineUnavailable before the change. Both
passed after the change, and all 26 browser tests passed in the full suite.
The packaged TUI uses a separate bundler. A minimal Node bundle of zembed
could not open the adjacent zembed-cell.wasm when run from a new directory.
