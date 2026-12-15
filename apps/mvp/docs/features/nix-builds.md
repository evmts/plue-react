# Build Smithers targets with Nix

Run `smithers nix export` in a trusted root workspace and commit
`.smithers/nix.json`. Add `smithers nix export --check` to validation.
Nix reads the checked-in graph without a TypeScript runtime. Each public
build or test has its own derivation. Only the declared files and direct
dependency outputs are staged for that action.

The [guide](../../../../packages/smithers/build/targets/docs/guides/nix.md)
includes the pnpm constraints and a working WhatsABI example.
