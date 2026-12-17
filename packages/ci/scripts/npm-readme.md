# smithers-ci

Smithers CI supports TypeScript projects only. Replay a trusted repository on Linux with working bubblewrap.
On macOS or Windows, use a Linux VM. Check the [quickstart](https://ci.smithers.sh/docs/getting-started/quickstart) first.

```sh
bunx smithers-ci@1.0.0-rc.23 --commits 10
```

Keep the version pin. If npm’s `latest` tag points to `0.0.0`, that bootstrap
package has no executable.

A full run needs at least 11 first-parent commits. Smithers uses the oldest of those 11
for warmup and measures the next ten.

Replay compares the supported jobs with and without caching in temporary copies.
Check which jobs ran and whether results agree before comparing times. A short
check can take longer to record than to run again.

```sh
bunx smithers-ci@1.0.0-rc.23 inventory             # List jobs and unsupported steps.
bunx smithers-ci@1.0.0-rc.23 replay --commits 10   # The replay alone.
bunx smithers-ci@1.0.0-rc.23 apply                 # Generate CI files for supported jobs.
```

Review `.smithers/ci/NOT-REPRODUCED.txt` if present. A successful `apply` can
omit jobs and their dependents. Keep existing checks required until you’ve
compared coverage and outcomes.

`npx smithers-ci@1.0.0-rc.23 --commits 10` works the same way. Use Git and Node.js 26.4 or newer for the tested setup.

The default replay measures caching. [Predictive test selection](https://github.com/smithersai/smithers/blob/main/packages/ci/docs/fast-mode.md)
is a separate experiment. Compare its missed failures and elapsed time on your own history before changing any checks.

Read the [documentation](https://github.com/smithersai/smithers/blob/main/packages/ci/docs/README.md).
