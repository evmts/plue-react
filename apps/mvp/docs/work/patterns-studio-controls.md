---
title: Edit, share and test skills in Patterns Studio
status: done
area: patterns-site
owner: Codex Patterns Studio controls
updated: 2026-12-18
links: [../features/patterns-studio.md]
---

Connected the static editor to skill import and export, named inputs, structured
outputs, pattern filters, shared links and the Smithers playback modes. The
catalog's static site uses native controls and the existing Smithers engine.
No UI dependency or alternative runtime was added.

Verified the local build, catalog links, flow tests and Chromium interactions
in both themes at 320, 390, 980, 1100 and 1400 pixels. Also ran real on-device
inference and exercised the API and connected agent interfaces with a local
Qwen host. The catalog JSON stayed byte-identical.
