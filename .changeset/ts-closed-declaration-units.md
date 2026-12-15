---
"@smthrs/targets": minor
"@smthrs/build-cli": minor
---

Add opt-in, sound declaration-boundary early cutoff (`declarationDeps`) for
TypeScript compiler targets (`Typecheck` with `buildMode: false` and
`incremental: false`, `DtsBuild` with `tool.name === "tsc"`, and non-bundling
`TsBuild` with `tool.name === "tsc"`), plus `CacheEvidence` support and
`cache: false` parity for `DtsBuild` and `TsBuild`.

When both producer and consumer satisfy a verified closed declaration boundary
(complete `package.json` manifest hash, no source-first entrypoints or `#imports`
escapes, no incremental/composite `.tsbuildinfo`, no symlinks or stray outputs,
and OS sandbox confinement restricted to exact emitted `.d.{ts,mts,cts}` plus
manifest files), body-only edits that leave transitive emitted declarations
unchanged cut off downstream compile/typecheck targets while dual-channel
runtime keys keep every downstream runtime consumer (`Vitest`, `NodeTest`,
bundlers, etc.) and every unproven or source-first edge complete.
