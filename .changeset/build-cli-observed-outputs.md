---
"@smthrs/build-cli": patch
---

The runner now skips the ordinary target cache for an observed `Shell.Test` that declares `outFiles` or `outDirs` and for its dependents. This keeps private files and empty directories intact and prevents stale results when an input changes. The runner refuses this combination with `S.Overlay` because it cannot preserve the outputs from the temporary workspace.
