---
title: Keep anonymous argument fragments with the only open tool call
status: done
area: sdk
owner: Codex model review
updated: 2026-12-25
links: [../../../../packages/smithers/agent/model/test/OpenAIChatCompletions.test.ts]
---

A provider that sends a name once and then sends only argument text used to
trigger a missing-name error. The adapter now accepts that continuation for
one open tool call. It still rejects ambiguous fragments and keeps named or
explicitly identified calls separate.

The two new continuation cases failed on the previous code. The focused
suite passed all 67 cases after the change. A loopback stream also exercised
explicit null fields. The package passed 1,306 tests with nine opt-in skips,
full coverage, type checks, ESLint and formatting.
