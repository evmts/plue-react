---
title: Verify preview lookup and pinned manual installs separately
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-19
links:
  - ../../../../apps/site/scripts/public-install.test.mjs
---

Check both copies of the agent prompt and its source during a projection refresh. Keep the pinned examples in the manual guides and verify the launcher and workflow recommendations separately.

The public install and quickstart suites passed. Refreshing against the published preview leaves the working files unchanged. The regression test also rejects stray tagged installs and pinned agent prompts.
