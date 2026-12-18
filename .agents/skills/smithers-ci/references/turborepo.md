# Migrate an active Turborepo workspace

Confirm a real invocation in a root script or CI job and an installed `turbo`
dependency or active task configuration. Ignore history, documentation,
security deny lists, and transitive packages. For read-only comparisons, leave
the checkout untouched.

## Capture the current contract

- Save the base SHA, package manager, runtime pins, frozen lockfile and required
  job names. Use a disposable checkout. Keep evidence outside the repository.
- Run the installed binary with `--dry=json` for each root task and every filter
  used by Actions and release scripts. Include dependency closures, exclusions,
  packages with no script, and long-running tasks. For example,
  `bun run turbo build --filter=@scope/web... --dry=json`.
- Record package and task IDs, direct edges, commands, outputs, environment
  variables, persistent processes, and inputs outside package directories.
  A matching task count alone cannot establish equivalence.

## Translate the tasks

1. Work on an isolated branch. Preserve custom commands and arguments. Move
   only the reviewed orchestrator invocations out of the way before running
   the normal setup preview. Keep the original plans for comparison.
2. Use native package targets and dependency edges. Map upstream builds to
   dependency builds, same-package prerequisites to the corresponding target,
   and filtered jobs to explicit labels. Verify each exclusion. Keep services
   and side effects uncached. Declare all output directories and shared inputs
   before enabling reuse. Include the actual compiler and runtime versions.
3. Route repository scripts through `all` without calling a root script from
   itself. Keep package tests, private homes, browser checks, working directories,
   and fixtures. Call those same scripts from Actions. Check PRs, merge groups,
   default-branch pushes, and manual dispatch. Never run a release to test a build.
4. Remove the direct dependency, obsolete configuration and unused lock entries
   once the replacement covers every invocation. Keep unrelated safety rules
   and archived release records intact. Check a frozen install from scratch.
5. Compare every old edge to `bun run build --plan --format json` and analogous
   plans. Test a warm build, delete a generated output and check restoration,
   introduce a failure and repair it, and verify shared edits invalidate all
   consumers. A skipped job or unsupported filter is a gap. Report it explicitly.

For the pinned TinyCloud Bun example, see the Smithers repository's
`packages/ci/evals/tinycloud/README.md`. Its adapter encodes that checkout's
reviewed policy. Other workspaces need their own mapping.
