---
title: Keep lifecycle and integration tests aligned with declared interfaces
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/smithers/flows/engine-store/test/RunLifecycleModel.test.ts
  - packages/smithers/agent/integrations/test/GitHubForks.test.ts
  - packages/smithers/flows/platform-browser/src/BrowserLanguageServer.ts
  - packages/smithers/flows/engine/src/FlowEngine/layerMemory.ts
---

Use fast-check 5's assertion and completion callback to retain the shrunk
case and replay path before a failed run rejects. The lifecycle check passed
24 histories, 949 commands and 36 restarts. A deliberate failure preserved
the replay artifact and failed the test.

The fork fixture passes the current client options and an explicit empty
environment. The three fork tests passed against their local HTTP fixture.

Both lint checks and all four package type checks passed. Removing the
two unnecessary casts left the JavaScript and declaration bytes identical.
