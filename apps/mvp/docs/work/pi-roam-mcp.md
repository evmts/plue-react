---
title: Hand off a failed check between Pi Roam sessions
status: done
area: demos
owner: Claude Code
updated: 2026-12-22
links: [../../../../demos/features/pi-roam-mcp/README.md]
---

The standalone example prints an opt-in project configuration and uses Pi's
MCP client with two Smithers CLI processes. It verifies the saved revision,
failure, next action and tags, and checks that the client cannot approve a
plan or change the store root. The test uses a temporary database and
fictional failure data. No changes to the agent registry or engine.
