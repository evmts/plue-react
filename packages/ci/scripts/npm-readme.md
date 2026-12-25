# smithers-ci

Smithers CI supports TypeScript projects only. Replay a trusted repository on Linux with working bubblewrap.
On macOS or Windows, use a Linux VM. Check the [quickstart](https://ci.smithers.sh/docs/getting-started/quickstart) first.

```sh
bunx smithers-ci@1.0.0-rc.28 inventory --json
```

Keep the version pin. If npm’s `latest` package has no executable, use the exact package shown here.

Before replay, [verify the build graph](https://ci.smithers.sh/docs/getting-started/quickstart#verify-the-build-graph) and measure onboarding. A full run needs at least 11 first-parent commits. Smithers uses the oldest of those 11
for warmup and measures the next ten.

Replay compares the supported jobs with and without caching in temporary copies.
Check which jobs ran and whether results agree before comparing times. A short
check can take longer to record than to run again.

```sh
bunx smithers-ci@1.0.0-rc.28 inventory             # List jobs and unsupported steps.
bunx smithers-ci@1.0.0-rc.28 replay --commits 1    # Check one pair after warmup before extending to ten.
bunx smithers-ci@1.0.0-rc.28 apply                 # Generate CI files for supported jobs.
```

Review `.smithers/ci/NOT-REPRODUCED.txt` if present. A successful `apply` can
omit jobs and their dependents. Keep existing checks required until you’ve
compared coverage and outcomes.

`npx smithers-ci@1.0.0-rc.28 inventory --json` works the same way. Use Git and Node.js 26.15.1 for the tested setup.

The default replay measures caching. [Predictive test selection](https://github.com/smithersai/smithers/blob/main/packages/ci/docs/fast-mode.md)
is a separate experiment. Compare its missed failures and elapsed time on your own history before changing any checks.

Read the [documentation](https://github.com/smithersai/smithers/blob/main/packages/ci/docs/README.md).
