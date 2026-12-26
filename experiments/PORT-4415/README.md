# A durable flow in one file

An experiment for `@smthrs/platform-bun` (PORT-4415). No package changes;
everything here uses their public exports.

## The job

You wrote a durable flow with Bun. You want to copy one file to a server and run
it, with the guarantees the package makes: runs resume, commands cannot outlive
the host, and confined commands stay confined.

`bun build --compile` makes the file. The published host then refuses to run a
command from it, because it supervises each command with a second Bun or Node,
and a compiled application is neither. Its documentation says so. It also
refuses a machine without bubblewrap or without user namespaces.

The same program, compiled three ways. A pass means the run parked, was approved
in a new process, and finished with each step run exactly once.

| Machine | Today | Best on current stack | Native owner |
| --- | --- | --- | --- |
| Stock Linux, nothing installed | refused | refused | **pass** |
| Stock Linux with bubblewrap | refused | **pass** | **pass** |
| Same, user namespaces forbidden | refused | refused | **pass** |
| Empty root filesystem, app is pid 1 | refused | refused | **pass** |
| Empty root filesystem, unprivileged user | refused | refused | **pass** |
| Empty root filesystem with bubblewrap | refused | refused | **pass** |

"Empty" means the application and the C library it loads: no shell, Bun or Node.

## Three approaches

1. **Today.** The published 1.0.0-rc.29 packages, whose sources match the base
   commit wherever this experiment touches them.
2. **Best on the current stack** (`scripts/current-stack.ts`). The same
   JavaScript supervisor, patched at build time. `BUN_BE_BUN=1` turns a compiled
   application back into the Bun CLI, so it can start its own supervisor, and the
   filesystem helper is embedded. Bubblewrap comes from PATH in the benchmark,
   which is the most that embedding it could achieve.
3. **Native owner** (`native/keeper.c`, `src/`). An embedded static program of
   about 720 KB owns each command. It plugs into two seams the kernel package
   already has, `ContainedSpawner.Lifecycle` and `ProcessConfinement`. Flows,
   database, ledger, reaper, jj, HTTP and the guarded filesystem are the
   published code.

```
host ─── K   recorded pid, group leader, adopts orphans
          └── G   holds the host's channel, adopts orphans
               └── command ─── descendants
```

K and G are child subreapers, so a process that daemonizes comes back to them
and not to init. Cleanup ends when `wait()` answers `ECHILD`: the kernel says
nothing is left. If the host dies, G sees its channel close. If K or G is killed,
the other finishes the sweep. A confined command restricts itself just before it
starts: Landlock for paths, seccomp for sockets, no capabilities.

## Results

One shared 4-core x86-64 machine, Linux 6.18.44, Bun 1.4.5. Other work ran at the
same time, so times are inflated and spread widely. Variants took turns in
alternating order; trust the ratios more than the absolute numbers. All saved
figures are in `results/results.json`.

### Waiting and memory

Medians in milliseconds, with the 10th and 90th percentile. "Today" compiled is
missing because it refuses every command.

| | Today, from source | Current stack, compiled | Native, compiled |
| --- | --- | --- | --- |
| One contained command (60 samples) | 115 (83–152) | 99 (72–136) | **26** (18–37) |
| One contained and confined command (60) | 124 (96–163) | 120 (89–176) | **22** (13–37) |
| 100 confined commands, 8 at a time (5) | 5,363 | 5,724 | **1,427** |
| CPU time of that whole run, with start-up | 8,182 | 7,162 | **1,414** |
| Memory of 1 held command and its owner (5) | 13.6 MB | 23.9 MB | **0.9 MB** |
| Memory of 40 held commands | 232 MB | 238 MB | **7.9 MB** |
| Memory of 200 held commands | not run | not run | **35 MB** |

Could the current stack catch up? `bench/phases.ts` splits one command where the
kernel records its owner (100 commands per host, medians in ms, at a quieter
moment than the table above):

| | Create the owner | Start | See the exit | Close | Total |
| --- | --- | --- | --- | --- | --- |
| Today | 20.0 | 6.3 | 3.5 | 6.1 | 36.2 |
| Native | 1.6 | 1.0 | 0.7 | 1.1 | 4.5 |

A pool of supervisors started in advance could remove the first column at most.
That would leave 16.1 ms, still 3.6 times the native total. It needs a kernel
change, because the reaper only trusts a process that started within two seconds
of its record, and memory would not improve. This is a bound; no pool was built.

### What is left running

Processes still alive afterwards, counted from outside. Today had 5 rounds per
row and the native owner 25.

| A command that… | Today | Native owner |
| --- | --- | --- |
| exits, leaving a background child | 0 | 0 |
| exits, leaving a daemon | **1**, in 5 of 5 | 0 |
| exits, leaving a daemon that ignores `SIGTERM` | **1**, in 5 of 5 | 0 |
| is stopped while a daemon runs | 0 | 0 |
| is stopped while starting 150 daemons | **up to 105**, in 4 of 5 | 0 |
| loses its host to `SIGKILL` | 0 | 0 |
| loses its host to `SIGKILL` while a daemon runs | 0 | 0 |
| loses its owner process to `SIGKILL` | **1**, in 5 of 5 | 0 |
| loses its owner's helper to `SIGKILL` | 0 | 0 |
| loses host and owner together | **1**, in 5 of 5 | 0 |

In the first three rows with survivors, the published host told its caller that
cleanup had succeeded. Its documentation does not promise to clean up escaped
sessions after a natural exit, so rows two and three are a stated limit.

After `kill -9` of the application in the middle of a step, every process was
gone in 2,069 ms on the published host, 31 ms on the native host from source and
12 ms as one file (one run each; the cause of the published time was not traced).
All three finish after a restart, and all three run the interrupted step again.

### Correctness and controls

- Upstream's own containment tests: 9 of 9, 45 assertions, on both hosts, through
  a small adapter to Bun's test runner because Vitest could not start here. The
  tenth case calls `chmod`, which this task did not allow, so it was left out;
  `test/flow.test.ts` covers the same jj behaviour.
- `test/behaviour.test.ts`: 27 commands on both hosts against fixed expected
  values. One difference is deliberate: after a forced kill the native owner
  reports `SIGKILL`, while the published host says its supervisor closed.
- Runs move between hosts in all 16 pairs of published Bun, published Node
  26.15.1, native from source and native as one file. No step repeated.
- The behaviour, ownership and confinement suites also pass with the keeper built
  with AddressSanitizer and UndefinedBehaviorSanitizer, with no reports.
- Controls: each confinement probe must succeed unconfined; a daemon with no
  owner must survive; the build stops if a patched pattern no longer matches
  once; confinement is refused, never weakened, for an old kernel, a missing
  helper, or a grant that is linked, outside, or read-only inside writable.

## Where the new approach is worse

Landlock hides less than bubblewrap. They agree on 16 of 20 probes:

| A confined command | bubblewrap | Landlock |
| --- | --- | --- |
| reads another process's command line | refused | **possible** |
| sees that a file outside exists, and its size | refused | **possible** |
| changes the timestamp of a same-user file outside | refused | **possible** |
| holds a capability | in its own namespace only | refused |

Permissions and ownership of same-user files are not mediated either; that was
not probed. File contents, new files, sockets, signals and other processes'
environments are refused by both. **Landlock must not replace bubblewrap
silently.** It is for machines where the choice is Landlock or no run, and the
application's owner has to make it.

- Only linux-x64 was built and measured. macOS has no subreaper or Landlock and
  keeps the JavaScript supervisor.
- Confinement needs Landlock ABI 3 (Linux 6.2). Older kernels are refused; that
  was tested with a fake version answer, not an old kernel.
- A command that starts a daemon on purpose loses it. The published host lets it
  live. `detached: false` keeps background children on both.
- The keeper is C, built and shipped per architecture like the filesystem helper.
- The one file is 134 MB, 12% larger than today's. Most of that is the 14 MB
  filesystem helper, which the current-stack variant also carries.
- The guarded filesystem still starts one helper per operation.
- This code never deletes files. Each confined command leaves a private home;
  `Confinement.Options.retire` is where a product would remove it.

## Decision: EXPERIMENT, then switch the owner and not the sandbox

1. **Now:** set `BUN_BE_BUN=1` for the supervisor and offer a public way to embed
   the filesystem helper. That is small and turns one of six machines to a pass.
2. **Pilot the native owner on Linux** behind an option on `layerContained`.
3. **Keep bubblewrap as the default sandbox.** Offer Landlock by name only.

Switch the Linux owner when all of these hold on linux-x64 and linux-arm64:

- upstream's containment tests and `behaviour.test.ts` pass with no exception
  beyond the one above;
- `bench/cleanup.ts 100` leaves no survivor in any scenario;
- the median contained command takes at most half the published time in the same
  interleaved run;
- the portability table is all pass on kernels 6.2 and newer.

Stay if a survivor cannot be fixed, if a behaviour difference breaks a real flow,
or if the time ratio is above 0.8.

## Run it

With Bun 1.4 or newer, a C compiler with static libc, and the dependencies in
`package.json` installed:

```sh
bun scripts/prepare.ts                              # compile the keeper, record the assets
bun test ./test
bun scripts/build.ts demo/app.ts /tmp/release-app   # one file
/tmp/release-app start /tmp/release                 # parks, waiting for a person
/tmp/release-app approve /tmp/release               # finishes
```

Benchmarks print JSON. `BW` is a directory holding `bwrap`, `OUT` any new
directory. The container cases need root to create namespaces.

```sh
gcc -O1 -static test/native/no-userns.c -o OUT/no-userns
for v in today current native; do
  bun scripts/build.ts demo/app.ts OUT/app-$v $v
  bun scripts/build.ts bench/worker.ts OUT/worker-$v $v
done
bun bench/portability.ts OUT BW/bwrap OUT/no-userns OUT/machines
PATH=BW:$PATH bun bench/confinement.ts
PATH=BW:$PATH bun bench/resume.ts OUT "$(command -v node)" OUT/resume
PATH=BW:$PATH bun bench/spawn.ts OUT OUT/work 5
bun bench/cleanup.ts 5 20
bun bench/phases.ts 100
```

Helpers are staged in a private directory under the system temporary directory,
or under `FLOW_NATIVE_DIR`, and their digests are checked in every new process.
