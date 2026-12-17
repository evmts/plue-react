# Replay a single Incur or Viem check

This opt-in diagnostic runs one credential-free command from a pinned
reusable workflow. It measures only that command and `pnpm install`.
The result cannot establish a full CI pass, homepage prompt success,
end-to-end speedup or equivalence to a GitHub runner.

| Source                                                                                                                            | Selected job | Check                               |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------- |
| [wevm/incur at 277215b](https://github.com/wevm/incur/blob/277215b4211daa2ad88aec179ea164b380e1a256/.github/workflows/verify.yml) | `test`       | `pnpm run test --bail=1 --coverage` |
| [wevm/viem at ca54d52](https://github.com/wevm/viem/blob/ca54d52d80d9e320063dfc60d693a91d8f73664d/.github/workflows/verify.yml)   | `vectors`    | `pnpm vectors`                      |

## Run inside a fresh Cloudflare Sandbox

Use **one disposable Linux sandbox per invocation**. Send only the trusted
launcher and tools. Keep credentials, caches, checkouts and mounted host
directories out of the sandbox. Destroy it after collecting the JSON output.
These tests run third-party packages and may access the network.

Use an unprivileged user with Git, bubblewrap, strace and user namespaces.
Run the launcher and the installed Smithers CI entry point with Node 26.
Put Node 24.22.1 and pnpm 12.16.1 first on the check user's PATH. For Incur,
configure the Bash login PATH across the image. Before fetching Incur,
the launcher checks that `bash -lc 'node --version && pnpm --version'`
also prints `v24.22.1` and `12.16.1`. Each replay gets a fresh home, so a PATH set
only in `~/.profile` will be missing during completion tests.
For Viem, include Foundry v1.8.7. Use the actual absolute paths for your image.

```sh
/opt/node26/bin/node /work/replay.mjs incur /opt/ci/node_modules/smithers-ci/bin/smithers-ci.mjs 10
```

Run Viem in its own sandbox.

```sh
/opt/node26/bin/node /work/replay.mjs viem /opt/ci/node_modules/smithers-ci/bin/smithers-ci.mjs 10
```

The last argument counts measured commits. Use `10` for the reviewed range,
`3` for the shorter comparison or `1` for a smoke test (the default).
Each run also warms both modes at the preceding first-parent commit. The launcher fetches public GitHub objects inside a
temporary repository, verifies reviewed workflow and install action blobs
for every revision, and constructs a linear history there. Each synthetic
commit adds one job and expands any pinned submodule trees into regular
files. The original source commits stay intact. Git metadata, checkout
behavior, runner setup and cache state can differ from GitHub Actions.

The launcher invokes `smithers-ci replay --job smithers-wevm.yml:diagnostic`
with JSON output. It emits the upstream and scratch commit IDs, the selected
command and the paired baseline and normal wall times in milliseconds.
When the CLI explains reruns, `normal.notReused` records up to two step
decisions. The first decision for each known step takes priority.
If any entries are dropped, `normal.omittedDecisions` gives their count.
A `kept` value of `false` means the new result was not stored.
The reason labels distinguish a network connection on port 53
(`network-port-53`), other network connections (`network`), a change in a
directory listing (`directory-changed`), another changed input
(`input-changed`) and remaining reasons (`other`). Raw messages, paths
and destinations stay out of the report.
A nonzero exit means the diagnostic failed or could not be verified.
When an install failure blocks a check, the reported run has one failed
step and one skipped step. If no baseline step passes, the CLI can refuse
the replay with exit 3 and no timing data. The launcher then reports
`passed: false` with reason `unsupported`.
The launcher keeps measured pairs but sets `passed` to false when it sees
tool differences, unread inputs or withheld cache credentials. The counts
do not reveal credential names. A zero child exit alone cannot certify the run.
Treat an incomplete result as missing evidence. Never extrapolate the
numbers to omitted jobs.

## What stays in GitHub Actions

Both pull request workflows call `verify.yml` with inherited secrets.
Neither selected job needs an upstream job or a credential for the selected
command. This recipe provisions the tools outside the replay and runs the
install command from the shared pnpm action. It excludes Actions caches,
uploads, publishing and any steps with write access.

- Incur keeps coverage generation. The separate Codecov upload, checks,
  Rust, Python, Zig and Windows jobs are outside the diagnostic.
- Viem enables vectors for full verification. Its check job gates build and
  types. Its core test matrix uses three fork URL secrets, and deployed Tempo
  tests use `VITE_TEMPO_CREDENTIALS`. Those jobs stay in trusted CI along with
  Codecov uploads, local and fuzz Tempo tests, environment tests and the
  separate bundle size report. Do not supply tokens or substitute offline tests.

## Verify the launcher

Run `node --test replay.test.mjs` from this directory. The tests use only
synthetic local Git objects and reports. They fetch no third-party code.
