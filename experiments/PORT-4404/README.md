# PORT-4404: undo an agent's step in any checkout, with nothing but `npm install`

An experiment beside `packages/smithers/flows/jj` at `e256d95933f794bc3b597c35ff82621d4b9afa05`. It changes nothing in the package.

## The job

A developer installs Smithers from npm in an ordinary Git checkout and wants a failed or killed agent step undone. Today that needs a second tool and a second repository format:

- `NodeJj` and `BunJj` run the `jj` executable. The package vendors none, so users are sent to `brew` or `cargo install --locked jj-cli`.
- `packages/smithers/docs/guides/change-code.md`: "Smithers computes diffs through `jj` even inside Git repos. Run `jj git init --colocate .` before continuing."
- `platform-node/test/NodeRuntimeWithoutJj.test.ts` (issue 3894) pins the result: the engine snapshots before a `compensable` step, so without jj the step fails before its body runs.
- The project pays for it as well: 15 "Install jj" and `jj git init --colocate` steps in its own `ci.yml`, `release.yml` and `reliability.yml`.

`BrowserJj` needs no executable, but it stops at the first symbolic link, and `npm install` makes those in `node_modules/.bin`.

## Three ways to do it

| | A. Today: `NodeJj` | B+. Best on today's stack: `bench/WasmOnNode.ts` | C. New: `src/EmbeddedJj.ts` |
| --- | --- | --- | --- |
| What it is | jj's CLI | the published `flows_jj.wasm` and `BrowserJj`, unchanged, over an overlay on `node:fs` | the `Jj` service over Git's object format, in process |
| Extra install | jj 0.39 or newer, and a jj repository | none | none |
| A failed `compensable` step is undone | no: `not_installed`, zero attempts | yes | yes |
| Links and executable bits | yes, by jj's documentation | yes, through an extra file that shows up in diffs | yes, as modes |
| `@-`, and the user's own commits | after `--colocate` | no: `invalid_ref` | yes, read from `.git` |
| Snapshots | jj commits | jj's simple store, 128-digit ids | Git commits on top of `HEAD` that any Git tool reads |
| A path a restore cannot write | not measured | reported as restored, left out | restored, or the whole restore is refused |
| After a SIGKILL during a restore | not measured | every later operation fails as "stale", the same restore included | the next operation finishes it and keeps later edits |

C implements all nine operations. It keeps its store in `.flows/snapshots`, which Git does not list, and never writes to `.git` or `.jj`. `layerFor(root)` is the adoption path: a checkout with a `.jj` keeps `NodeJj`, because the ids its recorded runs hold are jj's.

`docs/libraries.md` lists the parts it reuses: "Read, snapshot or diff a jj working copy" (`Jj`, and `NodeJj.withRepositoryMutation` for the cross-process lock) and "Write git objects" (`Repository.encodeTree`). It lists nothing for ignore rules, text diffs or an on-disk Git store. SHA-1, SHA-256, CRC-32 and DEFLATE come from the host runtime.

## Run it

From this directory, with the repository's dependencies installed (Node 22.19 or newer):

```sh
node demo/agent-step.ts "$(mktemp -d)/today" node         # fails: No jj on PATH
node demo/agent-step.ts "$(mktemp -d)/new" embedded       # attempt 2 starts from the clean tree
node ../../node_modules/vitest/vitest.mjs run --root .    # RUNS=200 for a longer differential run
node bench/bench.ts "$(mktemp -d)" 1000 5
```

The Git interoperability tests need [dulwich](https://www.dulwich.io), an independent Git implementation: `python3 -m pip install --target <directory> dulwich`, then `DULWICH=<directory>`. Without it they are skipped.

## What was measured

Node 22.24, Linux x64, ext4, four shared cores at a load of 5 to 9. Each figure is the median of five runs, then the range, in milliseconds. A cannot start, and today's `BrowserJj` over plain `node:fs` fails on the checkout's first link, so the comparison is between B+ and C. The checkout has 1,000 source files (or 5,000), as many ignored ones, ten links and one executable file in fifty.

| | B+, 1,000 files | C, 1,000 files | B+, 5,000 files | C, 5,000 files |
| --- | --- | --- | --- | --- |
| First snapshot | 346 (309–399) | 160 (142–216) | 1,230 (993–1,533) | 544 (496–641) |
| Snapshot, nothing changed | 65 (55–69) | 13 (10–19) | 264 (210–320) | 64 (31–78) |
| Snapshot, one file changed | 58 (53–66) | 21 (16–30) | 264 (222–319) | 53 (47–107) |
| Diff of one file | 67 (60–89) | 21 (13–25) | 285 (209–319) | 60 (45–67) |
| Restore one file | 59 (56–120) | 35 (26–53) | 274 (222–333) | 112 (85–133) |
| Restore a tenth of the files | 112 (74–230) | 50 (41–67) | 888 (336–1,215) | 329 (189–1,315) |
| Longest event-loop stall, first snapshot | 315 | 34 | 1,154 | 88 |
| File-system calls, nothing changed | 15,561 | 1,066 | 71,721 | 5,066 |
| Store after the run | 3.4 MB | 0.9 MB | 17.5 MB | 4.2 MB |
| Peak memory | 152 MB | 144 MB | 154 MB | **184 MB** |

C uses more memory at 5,000 files, and its slowest large restore (1,315 ms) was slower than any of B+'s. The stall is a property of calling wasm synchronously; a worker thread would hide it.

Over 200 random edit histories, C and real jj agreed on what was captured, on all 366 diffs compared and on all 392 restores jj completed. In 4 more, jj left a path out.

Two problems turned up in today's wasm engine. Both were reproduced with `BrowserJj` over `node:fs`, not in a browser:

- **A killed restore locks the workspace for good.** After a SIGKILL during `restore`, the wasm engine answers "the working copy is stale" to every later call, with code `unknown` instead of `stale_workspace`, and its ABI has no operation that recovers. `test/EmbeddedJj.test.ts` reproduces it.
- **A restore can leave paths out and still succeed.** With an ignored file or an empty directory where a tracked file belongs, jj skips the path, and the ABI does not pass on its count of skipped paths. `test/Differential.test.ts` counts these cases as `silent`.

## Limits

- Real jj's CLI was never run: no binary was available. Its latency and its handling of these commits' `change-id` header are unmeasured, and so are macOS, Windows, musl, network file systems and power loss.
- The first snapshot copies every captured file into the store, so that `git gc` in the user's repository cannot take a snapshot apart. There is no retention: a store only grows.
- Files are captured as bytes. With `core.autocrlf`, Git LFS or another filter, `@-` differs from an untouched checkout. The user's global ignore file is not read.
- SHA-256 and reftable repositories can be snapshotted and restored, but `@-` is refused.
- Snapshot ids are not jj's. A run recorded with `NodeJj` cannot be resumed on C, or the reverse.
- `opRestore` restores files. It does not move Git's `HEAD`, and refuses if another workspace has changed since.
- Text that is not UTF-8 is diffed as binary.
- The engine demo ran on Node only. Under Bun 1.4.5 the service itself was exercised, not the durable engine.

## Decision

**EXPERIMENT**: carry C to a pilot as `layerFor`, for checkouts that have no `.jj`. Keep `NodeJj` for jj repositories.

B+ alone would remove the install, so C has to be worth more than that. It is, on three outcomes users see: it survives being killed during a restore, it compares with and returns to the user's own Git commits, and it never reports a restore it did not finish. Speed supports the choice but does not carry it.

Promote it only if all of these hold on Linux, macOS and Windows:

1. 1,000 differential histories against the jj CLI in a colocated repository, links and executable bits included, with no disagreement other than paths jj skips.
2. The engine's compensable and time-travel suites pass with jj removed from `PATH`.
3. 1,000 kills at random points of a restore lose no byte and leave no checkout that the next operation does not finish.
4. A snapshot with nothing changed takes at most 250 ms at the 95th percentile on 10,000 files.

Drop it if any restore loses or alters a byte, or if the wasm engine gains a Git backend, recovery from a killed restore and a report of skipped paths: that would be real jj with the same outcomes, and the better choice.
