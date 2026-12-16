# Keep Bun workspace setup in configuration

A coding agent should get fast local feedback without maintaining a copy of
Smithers in the project. The Bun host reads a declarative workspace file
and uses Smithers planning keys, scheduling and verified output manifests.
Discovery previews the graph before any project command runs. Named examples
check the source workflow contracts. An unfamiliar project starts with a
build and lint draft. Only the maintainer can decide which other checks
belong in CI and which results are safe to reuse.

Keep the three-commit benchmark read-only. Offer configuration as a separate
action. Preserve release builds and credentialed checks. Report opportunities
that need edits outside the configuration separately.
