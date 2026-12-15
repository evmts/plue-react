---
"@smthrs/build-cli": minor
"@smthrs/build": patch
---

Extend Smithers TypeScript dependency resolution and test-unit planning beyond
syntax-only parsing with compiler-backed analysis and an additive Vite module
graph evidence adapter:

- Extend `Resolver` (`smthrs-resolver/7`, row schema v2) to extract and resolve
  import types (`import("...").T`, `typeof import("...")`), JSDoc `@import` and
  `@type {import("...")}`, module augmentations (`declare module "..."`),
  triple-slash directives (`path`, `types` via `typeRoots`/`@types`, `lib`),
  `import.meta.glob` (with `!` exclusions and fail-closed dynamic/root-relative
  handling), `import.meta.resolve`, `createRequire`, and `tsconfig.json`
  `typeRoots`, `rootDirs`, `moduleSuffixes`, `customConditions`, and `${configDir}`.
- Add versioned `ModuleEvidence` (`smthrs-module-evidence/1`) with
  `collectTypeScriptEvidence` (workspace-confined TypeScript 7 compiler analysis
  capturing reverse module augmentations, `declare global` / ambient symbols,
  re-exports, and compiler diagnostics) and `fromViteModuleGraph` (additive Vite
  module graph adapter consuming resolved transform edges, `resolve.alias`,
  plugin-injected imports, and `watchFiles`, while failing closed on unproven
  virtual or dynamic inputs and never pruning static edges on absence).
- Keep heuristic `SelectionPrediction` (`prioritizeByPrediction`) strictly
  separate from verified facts so required checks can only be reordered, never
  skipped, and bump `TestUnits.keyFormat` to `smthrs-test-unit/2` with evidence,
  glob, and diagnostic key/schema invalidation while maintaining prior behavior
  when no evidence is supplied.
