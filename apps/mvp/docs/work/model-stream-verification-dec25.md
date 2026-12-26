---
title: Verify tool arguments and usage together on the public model stream
status: done
area: sdk
owner: codex-stream-regression
updated: 2026-12-25
links:
  - ../../../../packages/smithers/agent/model/test/OpenAIChatCompletions.test.ts
---

The parser tests covered anonymous tool arguments and partial usage separately.
A complete final argument can hide a lost live fragment. A caller that stops
at settlement can also miss a later cost or token correction.

Exercise the public Chat Completions route against a local HTTP server. The
server waits for the first argument fragment to reach the consumer before
sending a continuation without an index, ID or name. Check the live deltas
and folded message independently, with final usage both inline and trailing.
Incomplete arguments must fail validation even with a final usage report.
Retain the partial input in the aborted transcript and omit it on the next turn.

## Final verification

From `packages/smithers/agent/model`, run `pnpm exec vitest run` with the
workspace dependencies installed. Check for both endings in each of the two
new parameterized tests. A provider key is unnecessary for these four cases.

- With just the adapter restored to the parent of 682f19d252, all four cases
  failed because the parser tried to start a nameless tool.
- With the adapter from the parent of 24bb559f51, both complete calls lost
  the 11 input tokens, 3 cached tokens and 0.002 USD charge.
- On Node 26.15.1, the model suite passed 1,312 tests and skipped nine
  opt-in live cases. Coverage reached 100% for lines, branches, functions
  and statements. The package type check and clean-source lint passed.
- A separate loopback check used the CommonJS and ESM builds. Each sent
  the reassembled Unicode argument and matching tool result in a second
  request. The next response carried no charge from the first turn.
