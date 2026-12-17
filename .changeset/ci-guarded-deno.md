---
"smithers-ci": patch
---

Replay jobs that use a matrix version to install Deno conditionally. Rows with an explicit empty version skip that setup. The generated workflow continues to exclude jobs that require conditional setup.
