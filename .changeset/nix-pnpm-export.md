---
"@smthrs/build-cli": minor
"@smthrs/targets": minor
"@smthrs/cli": minor
---

Use `S.Pnpm.Install`, `S.Pnpm.Build` and `S.Pnpm.Pack` to declare single-package
pnpm builds. Run `smithers nix export` to generate a graph for native Nix
packages, checks and development shells. Use `smithers nix export --check`
to catch stale declarations and changed file lists. The first version accepts
one root importer with integrity-pinned public npm archives.
