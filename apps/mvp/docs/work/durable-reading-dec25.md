---
title: Require service-free encoding and decoding for journaled readings
status: done
area: agent
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/agent/harness/src/EngineLike.ts
  - packages/smithers/agent/harness/test/Judgement.test.ts
---

A journaled action needs its codec when recording the live result as
well as on replay. Make both requirements explicit on DurableSchema.
A transformed reading now checks that 42 round-trips through the stored
string without an ambient service. The root flows typecheck passed,
as did 28 judgement tests and 122 engine tests using the packaged helper.
