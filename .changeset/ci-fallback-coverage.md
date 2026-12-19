---
"smithers-ci": patch
---

Smithers CI now lists blocked workflow jobs and their reasons when it falls back to root checks. Re-run `smithers-ci apply` to refresh the notes in existing workspaces. Fresh workspaces also account for generated directories on the first pass, so an immediate `apply --check` can succeed without a second write.
