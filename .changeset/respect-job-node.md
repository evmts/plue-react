---
"smithers-ci": patch
---

Generated CI now recognizes a single numeric `nodejs` pin in `.tool-versions` when the job does not specify its own Node version. Smithers leaves duplicate, fallback and nonnumeric Node entries out of automatic setup. A failed version check or a known directory-sensitive shim now reports an unknown Node version for pinned jobs. Put the actual Node binary first on PATH before replay.
