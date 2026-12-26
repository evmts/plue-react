---
title: Keep the benchmark excerpt and the WebSocket recovery check meaningful
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - .smithers/flows/evals/customer-journeys/sources.ts
  - .smithers/flows/evals/customer-journeys/suite.test.ts
  - packages/smithers/test/faults/case15-ws-drop-reconnect.test.ts
---

The benchmark prompt changed its first sentence. Locate its quoted block in
the CI guide and check for the first-parent history command and warmup.
The original missing-document failure reproduced. All six journey tests
and the root flows suite passed after the change.

The fault run timed out after 180 seconds without reporting a stage. Keep
that deadline. Check that an open connection was cut, bound the close wait
and count only reader connections when verifying replay. If the case fails,
print the stage, elapsed time, connection count and socket state. No client
credentials or event payloads are needed.

The original timeout did not reproduce on Linux arm64. The reconnect case,
the cursor case and the socket harness passed all seven tests together
after integration with the journal changes. A hosted rerun is still needed.
