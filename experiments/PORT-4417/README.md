# PORT-4417: a confined workspace filesystem that lives inside the Node process

Experiment for `@smthrs/platform-node` (`packages/smithers/flows/platform-node`), written and measured
against base `4610240e6f75b58872a18c1364435d0aa4c5c5d7`. It changes no existing file.

## The job

Someone gives a durable flow or an agent a workspace and asks it to search, read and stream the files
there. The package's promise is that this stays inside the workspace even when paths change underneath
it. Today it keeps that promise by starting the Rust helper `smithers-jj-export --atomic-fs` for every
question. For the person waiting, that has three consequences:

1. **Wrong answers.** The guarded filesystem refuses `stream`, and one read is capped at 16 MiB. The std
   library's portable search (the one a host without `bwrap` is left with) then drops a larger file
   without saying so. A search for a string that is in `app.log` returns the other files and no notice.
2. **Missing capability.** `open`, `stream`, `sink`, `copyFile`, `truncate`, `utimes` and `access` are
   refused, because a process that exits cannot leave a descriptor behind.
3. **Latency.** One guarded read is three processes: resolve, read, resolve again after the grant. An
   ordinary search of 120 small files starts about 1,270.

## Vision

The workspace is a set of pinned descriptors that the host already holds, not a service it calls. A
guarded read costs what a read costs, a guarded file handle is an ordinary `File`, and file size stops
deciding whether an answer is right.

## Three approaches

| | A. Today | B. Best improvement of the current stack | C. In process (this experiment) |
|---|---|---|---|
| How | one helper process per request | the same Rust engine and frames, kept alive in a pool | each path component opened with no-follow flags through `/proc/self/fd/<n>/<name>` |
| Live handles, streams | no | no: a pipe carries no descriptor, and Node cannot receive one | yes |
| Content | base64 in JSON, 16 MiB | the same | direct; the 16 MiB cap on one whole read is kept as policy |
| Platforms | Linux, macOS, Windows | the same three | Linux; everything else keeps A |
| Fault isolation | a crash takes one request | a crash takes one pooled helper | runs in the host |
| New trust | none | long-lived process state | about 1,000 lines of TypeScript doing path work |

`/proc/self/fd/<n>/<name>` is resolved by the kernel from the inode that descriptor `n` pins, so it is
`openat(n, name)` for a runtime that has no `openat`. A directory swapped after it was opened cannot
redirect what follows. The kernel package is unmodified: it still asks every grant and still resolves
before and after it. C plugs into its published `AtomicFileSystem` extension.

## What is here

- `src/ProcDirectory.ts`: pinned directories, and the check that this host can have them.
- `src/InProcessFileSystem.ts`: `layer` is a drop-in for `AtomicFileSystem.layer`. `layerAt(root)` adds
  the live handles. `src/PinnedFile.ts` is the `File` they return.
- `src/ConfinedHost.ts`: puts C under the real durable runtime through the public `NativeRuntime.make`.
- `src/PersistentHelper.ts` and `broker/`: approach B. The crate compiles the checkout's own
  `atomic_fs.rs` and `atomic_glob.rs` by path; no upstream source is copied here.
- `conformance/`: runs the package's own unmodified filesystem suites on a chosen executor.
- `test/`, `bench/`, `demo/`, `results/`.

C leaves `glob`, `remove`, `chmod` and `chown` with the helper, and still refuses `copy`, `link`,
`symlink`, temporary files and `watch`. It steps aside for the helper when `/proc/self/fd` is not a
usable procfs, when the platform is not Linux, or when `SMITHERS_WORKSPACE_JJ_EXPORT_BINARY` names one.

## Commands

Needs the published `@smthrs/*` 1.0.0-rc.29 packages, `effect`, and `typescript` resolvable from this
directory. Node 22.19 or later runs the sources as they are.

```sh
node --no-warnings --test test/*.test.ts
node --no-warnings demo/demo.ts                      # PORT4417_BUN=<bun> adds the cross-runtime runs
tsc -p tsconfig.json

# Approach B, then every benchmark section with it included
ATOMIC_SRC=<checkout>/packages/smithers-ffi/src cargo build --release --manifest-path broker/Cargo.toml
PORT4417_BROKER=<binary> node --no-warnings bench/bench.ts <section> results/<section>.json

# The package's own suites: helper | in-process | path-based (negative control)
PORT4417_PACKAGE=<copy of platform-node> PORT4417_EXECUTOR=in-process \
  vitest run --config conformance/vitest.config.ts test/AtomicFileSystem.test.ts   # and the 11 others
```

## Method

"Original" is the published `@smthrs/platform-node` 1.0.0-rc.29 with its own helper binary, run through
the published kernel, not a re-creation. Its `src` equals the base except for `NodeGitWorkspace.ts`,
`internal/GitWorkspace.vibe` and generated declarations, none of which are on this path.

All hosts get the same files, the same guarded kernel and the same calls. Rounds are interleaved and the
starting host rotates; the first round is discarded; every answer is checked. "Floor" is Node's
filesystem with no grants and no confinement: a lower bound, not a candidate. Linux x64, 4 cores, Node
22.24 unless a row says otherwise. **The machine was shared with other jobs** (one-minute load 3.0 to 5.3 on
4 cores), so compare within a row. `results/` has every operation, more percentiles and Node 26 in full.

## Results

| ms, median (quartiles) | A original | B persistent helper | C in-process | floor: unconfined |
|---|---|---|---|---|
| read 4 KiB | 6.31 (5.90-6.94) | 0.79 (0.73-0.95) | 0.41 (0.35-0.51) | 0.37 (0.30-0.42) |
| stat | 6.15 (5.84-6.73) | 0.71 (0.67-0.90) | 0.39 (0.30-0.45) | 0.16 (0.14-0.22) |
| write 4 KiB | 7.04 (6.64-7.89) | 1.33 (1.19-1.45) | 1.14 (1.02-1.33) | 0.59 (0.49-0.75) |
| read 4 KiB, Node 26.15.1 | 6.51 (6.21-7.10) | 0.93 (0.75-1.06) | 0.48 (0.38-0.60) | 0.18 (0.16-0.21) |
| read 4 KiB, host at 1143 MB | 100.0 (96.2-107) | 1.26 (1.12-1.54) | 0.69 (0.55-0.82) | 0.48 (0.41-0.59) |
| 32 concurrent reads | 204 (197-208) | 13.4 (10.1-18.1) | 7.90 (5.21-9.85) | 2.04 (1.45-4.44) |
| grep 120 files | 3144 (3002-3192), 4/4 found | 164 (159-173), 4/4 found | 141 (135-145), 4/4 found | 68.6 (62.9-77.0), 4/4 found |
| grep 120 files and a log | 4092 (3745-5085), 4/5 found | 205 (183-321), 4/5 found | 3728 (2838-3886), 5/5 found | 3594 (3150-3704), 5/5 found |
| grep 120 files and a log of 17-byte lines | 4075 (3712-4529), 4/5 found | 221 (176-258), 4/5 found | 6173 (5682-6915), 5/5 found | 6073 (5951-6901), 5/5 found |
| digest 1280 files in batches of 128 | 327 (310-337) | 156 (152-172) | 117 (108-124) | - |
| read 12 MiB | 254 (251-285) | 219 (218-225) | 28.3 (24.9-30.1) | 19.2 (16.4-34.7) |
| write 12 MiB | 171 (169-188) | 155 (143-168) | 11.6 (11.6-13.6) | 5.55 (5.48-6.77) |
| stream 256 MiB | refused | refused | 314 (282-314) | 279 (275-284) |
| list 50000 entries | 171 (148-186) | 107 (106-123) | 52.1 (43.7-61.0) | 40.3 (36.9-43.2) |
| list tree of 20800 entries | 77.0 (75.6-90.9) | 53.1 (46.1-62.4) | 37.7 (33.4-38.2) | 187 (175-197) |
| read 10 MiB | 216 (215-247) | 194 (187-210) | 17.1 (16.2-18.2) | 14.9 (14.5-16.9) |
| 100 reads in sequence | 1444 (1373-1467) | 56.5 (45.2-59.2) | 30.3 (28.3-34.6) | 16.9 (16.2-17.4) |
| longest pause: list 50000 entries | 7.80, worst 11.3 | 8.33, worst 15.6 | 13.3, worst 16.6 | 5.07, worst 8.16 |
| longest pause: list tree of 20800 entries | 6.16, worst 8.23 | 4.46, worst 7.36 | 6.26, worst 9.37 | 3.54, worst 6.91 |
| longest pause: read 10 MiB | 133, worst 169 | 129, worst 162 | 4.87, worst 5.82 | 1.61, worst 5.64 |
| longest pause: 100 reads in sequence | 12.4, worst 13.4 | 2.30, worst 4.48 | 6.39, worst 10.8 | 1.34, worst 1.52 |
| fresh process: first answer ms | 67.4 (65.9-69.0) | 53.0 (52.4-57.1) | 49.4 (49.4-52.9) | - |
| fresh process: cpu ms per read | 8.53 (8.47-8.53) | 0.80 (0.80-0.93) | 0.67 (0.53-0.67) | - |

What the rows say, best and worst for C:

- A guarded 4 KiB read falls from 6.31 ms to 0.41 ms, and to 0.79 ms with B. **B gets most of the speed.**
  C is 1.9 times faster than B on that row, which would not justify C by itself.
- When the host process has grown to 1.1 GB, starting a process gets slow and the same read takes 100 ms
  today, 0.69 ms with C and 1.26 ms with B.
- Only C finds the match in the 19 MB log. A and B return 4 of 5 files and say nothing is missing.
- **C's search is not faster once it reads that log.** It takes 3.7 s against 4.1 s for A, which skipped
  the file, and with 17-byte lines it is slower than A: 6.2 s against 4.1 s. The unconfined floor needs
  the same 3.6 s and 6.1 s, so this is the std library's per-line scan, not the filesystem.
- A 10 MiB read stops everything else in the host for 133 ms with A and 129 ms with B, while Node decodes
  the frame. With C it is 5 ms.
- **C pauses the host longer than A when it lists 50,000 entries**: 13 ms against 8 ms, worst 17 ms.
  "100 reads in sequence" are `stat` calls; there C pauses 6 ms, B 2 ms and A 12 ms.
- One read costs 8.5 ms of CPU today, helpers included, and 0.7 ms with C.
- Through the batch API, which already shares one process among 128 files, C is 2.8 times faster than A
  and 1.3 times faster than B.

### Correctness

- **The package's own suites, unmodified** (12 files, 151 cases, Node 26.15.1; `results/conformance.json`):

  | Executor | Pass | Fail | Skip |
  |---|---|---|---|
  | published helper | 146 | 2 | 3 |
  | C, in process | 138 | 10 | 3 |
  | C, helper-count assertions dropped | 145 | 3 | 3 |
  | path-based negative control | 136 | 12 | 3 |

  Two failures are the same in every row: they need `bwrap`, which this machine lacks. Seven of C's fail
  only on the line that counts helper processes; with those lines dropped the rest of each case passes. The
  last one expects a request that JSON cannot encode to be refused, and C encodes nothing. Cases that
  configure the helper itself (its path, timeout, frame limits) keep the real layer in both C rows.
- **Differential tests**: the same questions to the published helper and to the alternative over identical
  trees with links, hard links, a FIFO, `..`, Unicode names and missing parts, then 300 random mutations,
  ending in equal trees. 26 tests pass on Node 22.24.0, Node 26.15.1 and Bun 1.4.5, B included.
- **Negative controls**: a host that follows links is noticed by the differential tests and fails ten more
  of the package's cases than the helper does, the hard-link, FIFO and swapped-directory ones among them.
  Eight deliberate faults put into C are each caught by the tests: following links, following directory
  links, allowing hard links, waiting on a FIFO, leaking descriptors, never yielding, truncating a file
  copied onto itself, and sorting by UTF-16. "Never yielding" escaped the first version of its test, which
  was then fixed.
- **Faults the package's suites found in C while it was written**, all fixed: a missing `syscall` on errors,
  unvalidated limits, and a batch whose root descriptor was closed twice.
- **Durable run** (`results/demo.json`): a flow scans a 20 MB log and is killed with SIGKILL before its
  second step finishes. On C a new process completes it with the right report and without scanning again, on
  Node, and also when Bun resumes a Node run or Node a Bun run. On the published host the scan fails with
  "File too large"; the same flow on a 1 MB log completes there, which shows the setup is sound.

## Limits

- Only linux-x64 was measured. linux-arm64, network and FUSE filesystems, and hosts with a hidden or
  restricted `/proc` were not. On a slow filesystem the inline system calls would hold the event loop
  for as long as the disk takes; a helper process does not have that problem.
- B exists here for speed and answers only. It has no version handshake, idle shutdown or memory limit.
- The helper binaries (about 65 MB for five platforms in the npm package) are still needed, so C does not
  make the install smaller yet. `glob`, `remove`, `chmod` and `chown` would have to move first.
- `layerAt` hands its handles to the kernel through the `isolated` slot. The kernel returns that slot
  unchanged when a confined view of a *subdirectory* is asked for, so such a view would reach the whole
  workspace. A production version needs its own slot for handles instead of reusing this one.
- The evidence for confinement is the package's suites and the differential tests here. Nobody else has
  reviewed or audited the code.
- `NativeSearch` (ripgrep) could not run: this machine has no `bwrap`, and the package rightly refuses to
  start it unconfined. With `bwrap`, content search does not depend on the size limit shown here, but its
  directory walk still pays per file.
- Pull requests were checked only through refs 4437 and 5508. Their `AtomicFileSystem.ts`, `NodeHost.ts`,
  frame and executable modules contain no in-process or persistent executor.

## Decision: EXPERIMENT

Not STAY: a wrong search answer and a missing `stream` are not things faster processes repair. Not SWITCH:
this is one operating system on one architecture, four operations still need the helper, and code that
enforces confinement needs a review it has not had.

Next step: offer `layerAt` as an opt-in on Linux. **Make it the Linux default if all of these hold on the
project's own x64 and arm64 runners**, with `bwrap` installed:

1. the 12 suites pass with only the helper-count and frame-encoding assertions restated;
2. 100,000 random differential steps produce no disagreement;
3. a guarded 4 KiB read has a median of at most one fifth of the helper's and no more than B's, and listing 50,000
   entries never pauses the host for more than 25 ms;
4. someone other than the author has reviewed `ProcDirectory.ts` and every caller of it.

**Drop C and ship B if** any refusal cannot be made to agree, or if B gains ranged reads (which would let
search see large files) and no consumer needs a live `File`. C's lead over B on single reads is under 2 times
today, so handles have to earn it. B is also the only one of the two that helps macOS and Windows, which C
leaves exactly as they are.

Worth fixing now, whatever happens here: the portable search should say when it could not read a file.
