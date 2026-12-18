---
title: Check free local access and the Cloud waitlist on the public pages
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - apps/sh/src/canary/probes.ts
  - packages/ci/scripts/site/pricing.md
---

Check the waitlist, local preview and absence of public purchase offers. Keep the probe identifiers stable so monitoring history survives the change.

The previous probe required a pricing heading and a trial. It failed on the
published waitlist page. Check the access disclaimer, invitation link, free
local use and the privacy link on the form. Reject explicit offers and
checkout links without interpreting a shell variable or inline image as a
price. The public-page probes preserve the independent npm and Cloud API
results.

The updated suite passed 30 tests, both type checks, lint and eight live
page checks on December 18. Repeat after any offer change. A successful
page read does not establish delivery or customer access.
