---
title: "Run CI on other machines"
description: "Declare machines with S.Remotes, run ci --remote to split one run across them, read the merged results, and know what a run ships and what it does not support yet."
sidebar:
  order: 4
---

`ci --remote <name>` runs one CI selection on several machines from one
coordinator. It splits the selected roots across the machines a workspace
declares, runs one part on each at the same time, and merges their results
into one summary. No machine needs a runner script of its own.

## Declare the machines

The machines are an `S.Remotes` entry in the workspace declaration:

```ts
import { Smithers as S } from "@smthrs/targets"

export const Workspace = S.Workspace("demo", {
  repository: "git+https://example.invalid/demo.git",
  cache: S.Cache({ directory: ".flows" }),
  remotes: S.Remotes({
    boxes: S.Remote.Command({
      machines: [["ssh", "ci-1"], ["ssh", "ci-2"], ["docker", "exec", "-i", "ci"]],
      workdir: "/var/tmp/smthrs-ci",
      setup: ["pnpm install --frozen-lockfile"]
    })
  })
  // the rest of the declaration
})
```

| Option     | Required | Meaning                                                                                                                                                                  |
| ---------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `machines` | yes      | One argv prefix per machine, as `@smthrs/sandbox`'s `CommandSandbox` takes it: `["ssh", "<host>"]`, `["docker", "exec", "-i", "<container>"]`, or `[]` for this machine. |
| `workdir`  | yes      | An absolute directory on each machine. Every run works in a fresh subdirectory of it per part and removes it after reading the results.                                  |
| `setup`    | no       | Shell commands run in order in the shipped tree before the targets, such as the dependency install. Default: none.                                                       |
| `cli`      | no       | The words that start the CLI on the machine. Default: `["npx", "--no", "smthrs"]`, the workspace's own installed CLI, which `setup` installs.                            |

A run has one part per machine. `S.Remote.Command` refuses an unknown option,
an empty `machines`, a relative `workdir`, and an empty `setup` command or
`cli` word.

## Machines behind an HTTP service

`S.Remote.Http` reaches machines that a service starts on demand, such as a
Worker holding Cloudflare containers. The service answers the protocol of
`@smthrs/sandbox`'s `HttpSandbox.serve`; see
[Reach sandboxes behind an HTTP service](../../../../flows/sandbox/docs/guides/reach-sandboxes-behind-an-http-service.md).

```ts
remotes: S.Remotes({
  cloudflare: S.Remote.Http({
    url: "https://machines.example.com",
    token: S.Secret("SMITHERS_MACHINES_TOKEN"),
    machines: 16,
    limits: { cpus: 4, memoryMib: 12288 },
    workdir: "/workspace/ci",
    setup: ["pnpm install --frozen-lockfile"]
  })
})
```

| Option     | Required | Meaning                                                                                                                                |
| ---------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `url`      | yes      | The service's base URL. `https:`, or `http:` only to `localhost`, `127.0.0.1` or `[::1]`, because every request carries the token.     |
| `token`    | yes      | An `S.Secret` naming the variable that holds the service's bearer token. Only the coordinator reads it; no machine receives it.        |
| `machines` | yes      | How many machines one run starts, one part each, from 1 to 1024. Each part asks the service for a fresh machine and destroys it after. |
| `limits`   | no       | `cpus`, `memoryMib` and `timeoutSecs` each machine is asked for; the service picks a machine that holds them.                          |
| `workdir`  | yes      | An absolute directory on each machine, as for `S.Remote.Command`.                                                                      |
| `setup`    | no       | As for `S.Remote.Command`.                                                                                                             |
| `cli`      | no       | As for `S.Remote.Command`.                                                                                                             |

`ci --remote` refuses an HTTP remote whose token variable is unset or empty
(and whose secret declares no fallback) before it packs the tree or contacts
the service. `--plan` needs no token.

## Run it

```sh
smthrs ci //... --remote boxes --timings last-run.json --results-file this-run.json
```

The coordinator:

1. Plans the selection locally, as `ci` always does.
2. Splits the plan's roots across the machines by the durations `--timings`
   measured: longest first, each on the lightest machine so far. A root no
   file measured weighs the median of the measured roots.
3. Lists the workspace's files, packs them into one tar archive, and sends it to
   every machine that has roots.
4. On each machine, unpacks the tree, runs `setup`, then runs
   `<cli> ci <its roots> --results-file <file>` and reads that file back.
5. Merges the parts into one summary in the local plan's order and writes it to
   its own `--results-file`.

Each machine's output arrives as it prints, every line prefixed with its
machine, such as `machine 2: //:lint  ran  1.2s`. A machine runs with
`--audience human --ui plain`, and gets the coordinator's `--no-cache`,
`--cache-dir`, `--jobs` and `--fail-fast`.

A dependency two parts need runs on both machines. A label several machines
report keeps its worst status (`failed`, then `cancelled`, `skipped`, `ran`,
`hit`) and its longest duration, and the counts and `ok` are recomputed from
the merged rows. The coordinator's results file is a valid `--timings` file, so
each run can weigh the next one's split.

`--plan` prints the merged plan plus `remote.machines`, the roots each machine
would run, and contacts no machine.

## Dynamic work sharing (`--workers`)

Without `--workers`, `ci --remote` keeps its static split (one part per
declared machine). Pass `--workers <n>` to opt into coordinator-driven dynamic
work sharing across up to `n` machines in the same declared `S.Remotes` pool
(command or HTTP), while `--jobs <j>` independently controls concurrent targets
inside each worker:

```sh
smthrs ci //... --remote cloudflare --workers 8 --jobs 4 --timings last-run.json --results-file this-run.json
```

- **Bounds.** `--workers` requires `--remote` and accepts a whole number from
  `1` up to the remote's declared machine count (at most `1024`). When a plan
  has fewer roots than `--workers`, only `min(workers, roots)` worker sessions
  start.
- **One setup per worker session.** Each worker acquires one session, unpacks
  the shipped tree once, and runs `setup` once, then loops pulling batches from
  the coordinator until the queue drains. Each batch writes to its own
  `--results-file` inside the session directory.
- **Longest estimate first.** The coordinator orders roots descending by
  `--timings` duration (with the measured median for unmeasured roots, or local
  dependency closure size when no timings are given). Batch width starts at up
  to `--jobs` when the queue is deep and tapers down to one root so faster
  workers pick up extra batches from slower ones.
- **Local dependency execution.** Each worker runs real `ci` on the roots it
  claims, executing their dependencies locally. Within one worker session,
  subsequent batches can hit that worker's local cache; across different
  workers, sharing happens only through an existing configured
  [remote cache](./share-a-remote-cache.md). There is no separate distributed
  dependency artifact transfer.
- **Exclusive roots.** Roots declaring `exclusive: true` (or depending on an
  exclusive target) are isolated in singleton batches and run one at a time
  after ready ordinary work drains.
- **Deterministic reports and `--fail-fast`.** Batch results merge in local plan
  order regardless of which worker finished which batch. With `--fail-fast`, the
  first blocking failure stops new batch dispatch, interrupts in-flight worker
  commands, closes every session, and records uncompleted roots as `cancelled`.
- **`--plan`.** Prints `remote: { name, mode: "dynamic", workers, maxWorkers, queue, exclusive }`
  without contacting any machine.

## When a machine is lost

A machine is lost when its transport fails, or when it writes no readable
results file that reports every root it was given (a `ci` that fails before
planning writes an empty one). The coordinator runs that part (or dynamic batch)
once more, on a fresh session in a fresh directory, through the flow engine's
retry policy. A second loss reports each of the part's or batch's roots `failed`
with `machine <n> was lost: <reason>`; the other machines' results still stand.
In dynamic mode, a worker that cannot establish its initial session after two
attempts retires so healthy workers finish the remaining queue. A `setup`
command that exits non-zero is not a loss: it is not retried, and if no worker
can set up, the roots fail with the command and its exit code.

Interrupting the coordinator ends every machine's command and closes every
session.

## Limits

- **The tree is sent whole.** Each run packs every file the workspace owns,
  holds the archive in memory, and sends it to each machine. The listing
  applies `.gitignore` and never includes `.git`, `.jj`, `node_modules`, or the
  cache directory. Nothing is synced incrementally.
- **File transfer is buffered whole.** `Session.writeFile` and
  `Session.readFile` hold a file in memory on every provider; see
  [`@smthrs/sandbox` limits](../../../../flows/sandbox/docs/limits.md).
- **Machines need the toolchain.** A machine needs `/bin/sh`, `base64`, `tar`,
  and whatever its targets run. Use `setup` for what the tree does not carry,
  such as the dependency install.
- **Output is text.** A machine's output is streamed as text lines; only the
  results file returns bytes exactly.
- **The coordinator sends no credentials.** A machine runs with its own
  environment. Give each machine its own `SMITHERS_CACHE_URL` and token to
  share a [remote cache](./share-a-remote-cache.md), which is what lets a
  shared dependency run once instead of on every machine.
- **No failure diagnostics come back.** A machine's results file carries each
  label's status, not its diagnostics; read those in the streamed output.
  That is why `--remote` refuses `--known-red` for now: there is no failure
  diagnostic to fingerprint.
- `--remote` and `--shard` are exclusive. `--remote` names an `S.Remotes`
  entry; an undeclared name is refused with the declared names listed.
