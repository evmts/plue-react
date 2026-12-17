---
title: Verify the Smithers CI TypeScript preview
status: done
area: maintenance
owner: Codex CI preview review
updated: 2026-12-17
links: [../../../../packages/ci/README.md, ../../../../.smithers/flows/README.md]
---

Keep existing checks required while comparing Smithers CI on trusted repositories.
Check failed runs as well as successful runs, including an unchanged downstream
declaration, a changed runtime input, missing warmup history and a canceled cache
write. Exercise the packed CLI separately from the source checkout.

The [dry run](https://github.com/smithersai/smithers/actions/runs/50133520646)
on b43e8690 passed the four installed CLI jobs. The follow-up covers coordinator
recovery, platform selection and cache invalidation for environment reads added
after that revision. This review does not publish packages.

The recorder fixture ran, hit after an unrelated change, and failed when
the variable it read changed. Both cache paths retire earlier entries. The
preview still requires explicit declarations for dynamic environment reads.
