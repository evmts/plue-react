---
title: Restyle the Smithers CI landing page
status: done
area: sdk
owner: Codex (CI landing page)
updated: 2026-12-16
links: [../../../../packages/ci/scripts/site/build.mjs]
---

The landing page takes its dark palette, centered type and isometric layout from
[HashiCorp in April 2016](https://web.archive.org/web/20160426164242/https://www.hashicorp.com/).
The existing `@effect/ui` renderer in the library catalog embeds the Smithers
emblem and pipeline artwork at build time. The demo, prompt and benchmark
controls still work with a keyboard. Docs and blog pages retain their own styles.
