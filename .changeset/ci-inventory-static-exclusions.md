---
"smithers-ci": patch
---

Show which jobs cannot replay before checking the runner, including jobs that depend on an excluded prerequisite. The inventory keeps the original jobs. JSON consumers can read the optional `staticExclusions` list for job IDs and reasons. Older inventories without that field still decode.

Recognize supported setup-node steps that read exact Node versions from regular `.nvmrc` files in the checked-out project, including nested projects. Linked files and ambiguous version declarations remain excluded.
