---
title: Explain when GitHub writes can run again
status: done
area: sdk
owner: Codex integrations replay review
updated: 2026-12-25
links: [../../../../packages/smithers/agent/integrations/docs/quickstart.md, ../../../../packages/smithers/agent/integrations/test/quickstart.test.vibe]
---

The example builds a fresh in-memory engine for each call. The new test
records both POSTs when two calls share an execution ID. Two more tests
show that a truncated comment search can return or update an existing
match. The guides distinguish these cases from a truncated issue search,
explain the two independent retry flags and point to persistent replay.

Cloudflare passed 166 integration tests and 12 documentation redirect
tests. The quickstart matches the VibeLang example. The generated site
reference and full text also refresh three pages that still showed the
old Effect peer ranges.
