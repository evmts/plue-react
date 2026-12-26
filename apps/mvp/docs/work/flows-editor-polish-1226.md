---
title: Polish the Flows editor and pattern picker
status: done
area: patterns-site
owner: Codex Flows UI
updated: 2026-12-26
links: [../features/patterns-studio.md]
---

Keep the first result actionable on a phone. Collapse topic and trigger
filters on narrow or short screens, align actions before source links, and
support moving between search and its first result with the arrow keys.
Keep library search visible while scrolling. Preserve the camera across
Code and fit the last step above the timeline when a run closes in landscape.

Run `node --test picker-polish-browser.test.mjs` from `apps/patterns-site`.
Repeat with `SMITHERS_FLOWS_PUBLIC=1` after deployment. These checks use
fresh browser contexts and a sessionless preview. The Worker needs the
workspace harness and its QuickJS Wasm module for agent authoring, even
when the editor assets and the browser runtime were built separately.
