---
title: Smithers website and workflow editor UI bug bash
owner: Codex UI bash 1222
status: blocked
updated: 2026-12-22
area: sh
links: [../../../sh/e2e/sh.spec.ts, ../../../patterns-site/Flows-guide.md, ../features/patterns-studio.md]
---

## December 22 bug bash

Checked the public landing site and the linked Flows editor in fresh browser
profiles. Routed reproducible UI failures to fix agents and integrated their
changes. Used the existing DOM editor, the flow engine from the
[`@smthrs/flow` catalog entry](../../../../docs/libraries.md), the local studio
host, Node test runner and Playwright. No new library or deployment change.

## Fixed in the editor

- **Create a workflow** now follows system light and dark mode throughout.
  Manual creation waits for input, hides inactive timers and distinguishes an
  unavailable review from a failed review.
- **Review** reports the approval or tool that stopped the sample path. A real
  validation or execution failure blocks export. A failed dry run can be retried.
  The supplied Friday digest now previews without the exception at Human approval.
- **Walkthrough** leaves room to reach every step in landscape. The step dialog
  keeps its fields and actions reachable. Changing stages, saving, cancelling
  and restoring the creator keep keyboard focus in context. Finish reveals the
  checks on WebKit. An incoming review preserves scrolling and unsaved edits.
- **Canvas** fits below wrapped controls. More scrolls in short windows.
  Dialogs return focus to the invoking control. Resizing the Blocks panel keeps
  the search usable. Obsolete warnings and Undo offers clear, and Edit code
  scrolls the selected instructions into view.
- **Patterns** keeps search available while the filters scroll on short screens.
  References wrap and focused actions stay below the header, including on Shift+Tab.

## Checks

- `node --test --test-concurrency=1 apps/patterns-site/*.test.mjs` passed 482
  tests with no skips. Coverage percentage was not measured. An earlier parallel
  run exposed a timing-sensitive Quorum assertion. Two winning lanes completed
  while lane A still reported “Not started”. Serial runs passed with the original
  assertion and engine.
- The 216 public patterns opened and previewed with Undo and Redo on desktop.
  The local 375px pass also searched every title. The real dry engine completed
  87 sample paths and reported manual stops on the other 129. Later steps on
  those paths remain untested.
- Chromium and WebKit used emulated viewports. Checked 24 descriptions, including
  invalid time and blank input, and both themes. Local agent checks used a real
  studio session. Eight WebKit touch runs kept edits across rotation and reload,
  showed the expected approval stop, exported the edit and returned to the canvas.
  No signed-in customer accounts or paid model calls.
- Four signed-out landing checks passed. On the public Flows build 21 of 25
  selected browser cases passed. The More layout, Delete shortcut, blank name
  fallback and pattern search order failed there and passed locally on main.
  The deployed creator still forced dark mode at the last check. No Flows
  deployment was performed in this session.

## Deployment follow-up

During preflight the browser sometimes blurred a focused block before the
viewport change event reached the editor. In 10 of 36 Chromium runs the
phone layout lost the selected search result. Preserve the focused control
through the layout change, then let the existing sheet handler take over.

The corrected layout kept focus through 36 of 36 resizes in Chromium and
36 of 36 in WebKit. The build and 203 targeted tests passed with no skips.
On both engines, at 1360px and 390px, the local creator followed light,
dark and light again while open. In the same check before deployment, the
public creator stayed dark across all four browser and viewport combinations.

The fixes are on main through `4660f2819ca0`. Publishing is blocked.
Cloudflare rejected the configured deployment token, the existing Wrangler
session could not refresh and the device approval expired. No Worker was
changed. Deploy the Flows site with Alchemy after sign-in and rerun the
public browser checks.
