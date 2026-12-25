---
title: Check that every app docs page is listed and every screenshot is an image
status: done
area: site
owner: Claude
updated: 2026-12-25
links:
  - https://github.com/smithersai/smithers/issues/4330
  - legacy-removal.md
  - ../../../site/docs/UI-DOCS.md
---

`apps/app`'s `Docs.test.ts` held each docs page to one entry in `toc.ts`. It was
removed with the old app, and the pages moved to `apps/site/docs/app` without it.
A page left out of `toc.ts` never published, a page listed twice repeated in the
sidebar, and a screenshot only had to exist, so an empty or cut-short file passed.

`apps/site/scripts/check-docs.mjs` now fails on all three (rules 14 and 15). The
screenshot rule covers every file the build publishes, shown on a page or not, and
reads only the file's header: it does not decode pixels or compare
`captures.json`.

Not covered: `evals/docs`, which scored pages with a model, went with the old app
([legacy removal](legacy-removal.md)). Nothing on `main` scores these pages, and
this change adds no judge, calibration set or baseline.

Validation:

- The two new tests fail without the checks and pass with them.
- Through the real gate, in copied trees with the projection rerun: an unlisted
  page, a page listed twice, and a truncated, empty or renamed-PNG screenshot each
  passed before and fail now. New lossy, lossless and transparent screenshots on a
  new page pass.
