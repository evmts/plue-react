# Smithers for Bun workspaces

Use Bun 1.4.1 or later and Git in a trusted checkout. This is a source preview.
It runs local project commands with your environment. It does not sandbox
untrusted pull requests or upload your checkout.

```sh
bun run smithers-bun init                # inspect the draft
bun run smithers-bun init --write        # create smithers.bun.json once
bun run smithers-bun check --dry-run     # inspect build and lint edges
bun run smithers-bun check
```

`init --write` adds `/.smithers-cache/` to the root ignore file. Check the draft against CI.
Discovery reads Bun workspaces, dependencies and explicit Turbo build edges.
It never executes scripts. A matching [example](examples/index.json) names
its scope and verifies workflow and script digests first. Use `--generic`
to start without it. Generic drafts cover build and lint only.

## Describe work that manifests leave out

```json
{
  "inputs": ["shared/*.json"],
  "env": ["BUILD_MODE"],
  "packages": {
    "packages/browser": {
      "after": ["packages/types"],
      "outputs": ["dist"],
      "prepare": "bundle:fixtures"
    }
  },
  "checks": {
    "exports": {
      "after": ["packages/browser"],
      "run": [["bun", "run", "check:exports"]]
    }
  },
  "tests": {
    "dir": "packages/browser",
    "files": ["tests/*.test.ts"],
    "after": ["exports"],
    "fixtures": ["packages/types/fixtures"]
  }
}
```

- Each build owns its output directories (default `dist`). Use generated
  directories only. Restore replaces their contents. `clean` removes them
  before a miss and refuses tracked outputs. `exclude` removes paths from
  build inputs only. Declare all external reads in root-relative `inputs`
  and environment names in `env`. List extra tools with a `--version`
  probe in `tools`. Use `optional` for a package absent on older revisions.
- Checks run after their listed builds, or all builds if omitted. Each
  `run` array contains independent argument lists that run concurrently.
  Test globs are relative to the package. `testWrapper` is a root-relative
  Bash launcher. Each test gets its own home. `tests.home` names an extra
  home variable. `tests.env` supplies defaults. Keep credentials out of JSON.
- `affected --base=HEAD --dry-run --explain` traces imports, readers and
  fixtures. Unknown inputs broaden selection. Run `affected` after each edit
  for a fast local check. Shard with `--shard=1/4` and limit workers with
  `--jobs=4`. CI never selects a subset with this heuristic.
- `ci` covers builds, lint and **only** the configured checks and suite.
  Preserve other required workflows. `test` runs package test scripts.
  `ci --incremental` on a trusted warm worker additionally permits reuse
  for explicitly offline checks. Declare complete inputs. Never opt in
  network, secret, time or external state dependent checks. The full environment and checkout path key offline results. Different GitHub jobs usually miss. A changed key,
  failed verification or skipped test forces fresh work. Use `--force` to
  bypass results. Delete the local cache between trust boundaries.
- Optional CI compiler adapters change compilation. `tsup` runs with Bun,
  `declarations` verifies TypeScript incremental state and rolls up types,
  `webpack` shares a checked emit across entries, and `react-app-rewired`
  and `webpack` can use esbuild minification. They support specific script
  shapes and can change emitted bytes. Use ordinary `build` for releases.
  Compare tests and exports before enabling adapters. Keep changes to the
  project's compilers, sources and test policy as suggestions.

Run `bun test` in this directory with the package dependencies installed.
