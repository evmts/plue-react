---
title: Make MCP setup visible in Patterns Studio
status: done
area: patterns
owner: Codex
updated: 2026-12-18
links: [../features/patterns-studio.md]
---

Keep the connection action prominent while the tab waits for an agent. Let people copy setup instructions without expanding the prompt.

The toolbar highlights setup until the agent uses the session. The prompt stays collapsed during copying and opens for manual selection if the browser denies clipboard access. Token rotation restores the highlight.

All 75 tests passed with `node --test apps/patterns-site/*.test.mjs`, including browser coverage for the live connection and narrow screens.
