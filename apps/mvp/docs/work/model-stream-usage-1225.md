---
title: Preserve partial usage across Chat Completions chunks
status: done
area: sdk
owner: Codex model usage review
updated: 2026-12-25
links: [../../../../packages/smithers/agent/model/test/OpenAIChatCompletions.test.ts, ../../../../packages/smithers/agent/model/docs/guides/read-the-stream.md]
---

The adapter replaced earlier input counts, cached tokens and cost when a
provider sent only an output count and total at the end of a response.
It now merges the fields it receives. Explicit zero corrections still win.
A finish chunk carrying usage still closes the connection. A finish without
usage still allows the trailing report through.

Both regression cases failed before the change. A loopback HTTP stream
reproduced the loss and verified that the final report retains all four
token counts and the provider charge. The model suite passed 1,308 tests
with nine skips and full coverage. The package build, type checks, ESLint
and formatting passed.
