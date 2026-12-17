---
"@smthrs/build-cli": minor
"@smthrs/targets": minor
"@smthrs/cli": minor
---

Use `S.Pnpm.Install`, `S.Pnpm.Build` and `S.Pnpm.Pack` to declare single-package
pnpm builds. Run `smithers nix export` to generate a graph for native Nix
packages, checks and development shells. Use `smithers nix export --check`
to catch stale declarations. The Nix reader matches the current tracked files
against exported glob patterns. The first version accepts one root importer
with integrity-pinned public npm archives. Export a root `S.Vitest({ env }).provide(pnpmInstall)` check and reuse its environment
in the affected profile by target label. Set `affected = true` to include
`smithers affected` in the dev shell for supported TypeScript projects.
