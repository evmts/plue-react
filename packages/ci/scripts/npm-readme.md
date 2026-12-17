# smithers-ci

Smithers CI supports TypeScript projects only. Replay a trusted repository on Linux with working bubblewrap.
On macOS or Windows, use a Linux VM. Check the [quickstart](https://ci.smithers.sh/docs/getting-started/quickstart) first.

```sh
bunx smithers-ci@1.0.0-rc.23
```

It reads the CI you have today, replays your recent commits in temporary copies, and prints how long each one took
your way and the Smithers way. It changes nothing in your repository.

```sh
bunx smithers-ci@1.0.0-rc.23 inventory   # Print what your CI runs.
bunx smithers-ci@1.0.0-rc.23 replay      # The replay alone.
bunx smithers-ci@1.0.0-rc.23 apply       # Write the faster CI into the repository.
```

`npx smithers-ci@1.0.0-rc.23` works the same way. Use Git and Node.js 26.4 or newer for the tested setup.

The default replay measures caching. [Predictive test selection](https://github.com/smithersai/smithers/blob/main/packages/ci/docs/fast-mode.md)
is a separate experiment. Compare its missed failures and elapsed time on your own history before changing any checks.

Read the [documentation](https://github.com/smithersai/smithers/blob/main/packages/ci/docs/README.md).
