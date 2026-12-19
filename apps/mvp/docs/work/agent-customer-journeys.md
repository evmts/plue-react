---
title: Check what agents do with Smithers prompts and documentation
status: done
area: sh
owner: Codex
updated: 2026-12-19
links: [../features/agent-customer-journeys.md]
---

Follow a developer from the first CI question through setup, reporting, recovery and reuse.

The 55 cases reuse the homepage suite’s isolated Claude Code sessions through
the catalog’s `@smthrs/flow` and `@smthrs/engine` test runtime. Six cases call
the CI binary directly to observe what an agent would see in a disposable
checkout. The remaining cases evaluate recommendations against shipped copy.

The first run caught agents choosing plain inventory for JSON, repeating
private information outside a redacted draft and suggesting a manual merge
after a conflicting preview. Updated the cheat sheet, quickstart and CI skill.
Two judges also returned extra fields. Both suites now request the same closed
object shapes their decoders enforce.
