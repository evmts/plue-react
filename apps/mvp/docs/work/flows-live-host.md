---
title: Run catalog flows in the browser and Smithers Cloud
status: in-progress
area: patterns-site
owner: Codex Flows
updated: 2026-12-19
links: [../features/flows-live-host.md]
---

Use one definition for browser and Cloud execution. Verify each example with real inputs and keep evidence with its pull request.

The browser tests caught a pending inspector resize overwriting a newer zoom
command. At 1400 × 880 the canvas narrowed from 1132 to 826 px. A requested
120% zoom snapped back to 100% [before](../features/flows-evidence/zoom/before.png)
and stayed at 120% [after](../features/flows-evidence/zoom/after.png).
A later viewport resize still fits the whole flow. Run the "zoom after opening"
case in `browser.test.mjs` and the live agent test in `mcp-browser.test.mjs`.
