# PORT-4414: files that commit with the step that wrote them

An experiment for `@smthrs/platform-browser`, measured in real Chromium against
the published `1.0.0-rc.29`, whose source is identical to base
`4610240e6f75b58872a18c1364435d0aa4c5c5d7`. Nothing in the package is changed.

## The job

People use this package to let an agent work on a project inside a browser tab:
a durable flow edits files, a shell runs over the same files, and tabs close,
reload and crash all the time. The job is: **"my project is exactly what the
agent did, once, whatever happens to the tab, and I can see it and work beside
it."**

**The vision** is a project in the browser that behaves like the engine's own
history: every step is one commit of files and result together, every tab sees
it as it lands, a person and an agent can edit at once without overwriting each
other, and any earlier step is one click away.

Today the engine keeps that promise for its own records and not for the files:

- The engine lives in SQLite; the files live in a ZenFS mount the page owns.
  A crash between the two leaves edits the engine does not know of. It runs the
  step again, and an append, a version bump or a move is not safe to repeat.
- The engine's answer elsewhere is `tier: "compensable"`, which snapshots the
  workspace with jj. The browser engine is built without jj, so such a run dies
  before its first body with `jj is not available on this host`
  (`results/tier.json`).
- The README says to call the mount's `sync()` "after writes that must survive".
  With ZenFS 2.9.0, the version this package tests against, `sync()` returned
  while IndexedDB was still storing the change 200 times out of 200. ZenFS
  3.0.0, which an unpinned install gets today, waited every time.

## Three ways to do it

Every arm runs the same published engine, flow, shell and edits, on the same
project. Only the file system under them differs.

| Arm | Files | A step |
| --- | --- | --- |
| **today** | ZenFS on IndexedDB, composed as the README shows, mounted by the worker and by each tab, for which the package offers no other way to the files | Writes in place, then `sync()` |
| **journal**, the best improvement found on this stack | The same mount in the leader only, served to every tab, without ZenFS's preload | Writes to a draft; stores a checksummed journal; applies it; waits on a storage barrier `sync()` does not give; replays the journal after a crash |
| **workspace**, the candidate | Rows in the engine's own SQLite database, each live from one commit until another | Writes to a draft of an unchanging snapshot; its files, its result and a receipt commit in one transaction |

The candidate is `src/`: `Draft` (a step's private tree), `Store` (the tree and
its history in SQL), `Workspace` (`step`, `files`, `rewind`), `Tabs` (every tab
reads, writes, watches and rewinds through the leader), `Volume` (Effect's
`FileSystem` over any of them) and `bash` (just-bash over that).

```ts
const workspace = yield* Workspace.Workspace
// In an action's body: lands once, whole, or not at all.
yield* workspace.step("rename", Schema.String, Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  yield* fs.rename("/repo/a.ts", "/repo/b.ts")
  return "renamed"
}))
```

## Results

Chromium from Playwright 1.63.0, headless, Linux, ZenFS 2.9.0, 4 cores shared
with other jobs. Step and opening times are interleaved between arms; compare
them with each other, not with another machine.

**Does every edit land exactly once?** The browser's process group is killed
with SIGKILL, or the page reloaded, during a run of ten edits (five at the fixed
points); the finished project is compared byte for byte with one computed
separately.

| Exactly right | today | journal | workspace |
| --- | --- | --- | --- |
| Killed at each crash point of each kind of edit | 5 of 15 | 20 of 20 | 20 of 20 |
| Killed at a random moment | 22 of 40 | 40 of 40 | 40 of 40 |
| Reloaded at a random moment | 30 of 40 | 40 of 40 | 40 of 40 |
| **Together** | **57 of 95** | **100 of 100** | **100 of 100** |

Of today's 38 wrong endings, 24 were reported as success. Today's
fixed-point result is the same with ZenFS 3.0.0.

**Can a person work beside the agent?**

| | today | journal | workspace |
| --- | --- | --- | --- |
| Both kept when a person edits a file the running step uses | 7 of 8 (1 refused) | 4 of 8 (4 lost silently) | 8 of 8 |
| Files left when agent and person each create 100 at once | 121 of 200 | 200 of 200 | 200 of 200 |
| An open tab sees the agent's edits of a file it has read | 20 of 20, median 8 ms | 20 of 20, median 8 ms | 20 of 20, median 4 ms |
| An open tab sees the agent's new files within 2 s | 0 of 20 | 20 of 20, median 9 ms | 20 of 20, median 4 ms |
| `watch` | refused | yes | yes |
| Run exact after the leading tab closes in the middle | not run | 10 of 10 | 10 of 10 |
| Watch missed nothing across that | no watch | 9 of 10 | 10 of 10 |
| Go back to any earlier step | no | no | yes |

All of today's lost files were the agent's, and neither side got an error. Why
ZenFS loses them was not traced.

**What does it cost?** Steps: 168 per arm. Opening: 7 cold browsers per arm,
median and range.

| | today | journal | workspace |
| --- | --- | --- | --- |
| One step, nothing goes wrong | 49 ms (p95 96) | 71 ms (p95 123) | 24 ms (p95 39) |
| Open 2,000 files cold: first read in the tab | 1,005 ms (962 to 1,068) | 807 ms (748 to 842) | 461 ms (445 to 483) |
| … until the worker can take a step | 1,005 ms (963 to 1,068) | 788 ms (729 to 823) | 436 ms (423 to 458) |
| … memory of the page | 323 MiB (322 to 325) | 176 MiB (175 to 177) | 142 MiB (141 to 144) |
| Import those 2,000 files (one run) | 12.2 s | 9.5 s | 0.5 s |
| Stored for those 8 MiB of text | 11.8 MiB | 11.8 MiB | 28 MiB |
| Worker download, minified and gzipped | 972 KiB | 979 KiB | 877 KiB |

The workspace stores more than twice as much. It imports 500 files to a commit;
the ZenFS arms write file by file, and their time includes one existence check
per file that the harness adds. `storageKiBPerStep` in `results/cost.json` is
not used: the browser's estimate does not show small writes to a database file.

**Checks on the checks**

- With its receipt out of reach the candidate gets 0 of 5 crash points
  right, so the harness does see an edit land twice.
- After each of 20 kills, and before anything reopened the profile, Node's own
  SQLite read the database from the browser's files: sound every time, holding
  exactly the committed edits. A tree with one edit fewer, or one byte more,
  was rejected every time.
- 7,200 random operations gave the same answers and trees as Node's file system
  on disk. Four deliberate faults in the tree were each caught.
- Eleven shell commands gave the same output as bash on disk, and two that
  delete gave their known answers. The tests delete nothing from disk: Node's
  side of the comparison moves files out of the tree instead.

## What this does not show

- **Safari and Firefox are unmeasured**, and so are phones. The candidate needs
  nothing the engine does not already need there.
- A killed process is not a power cut. That case is unmeasured for every arm.
- 100 crashes and reloads without a wrong ending, taken as random trials, bound
  the true rate below 3% (95%), not at zero.
- The edits are scripted. No real agent or real repository was used.
- Drafts are held in memory, so one step cannot write more than the worker can
  hold. Renaming a directory writes a row per file under it, and an append
  stores the whole file again until `prune`.
- A conflict is found on files a step looked at. A step that only listed a
  directory is not run again when someone adds a file to it.
- `open`, `link`, `glob`, `chown` and temporary files are refused; permissions
  are stored and not enforced. Receipts are never pruned.
- Projects already in ZenFS would have to be imported. No importer is included.

## Decision: EXPERIMENT

Offer the workspace as an opt-in for flows that edit files, and measure it in
the browsers this experiment could not. Do not change the default yet.

- **Not STAY.** Today's stack ends wrong in 38 of 95 crashes and reloads, and
  loses files without an error when two tabs create them at once.
- **Not just the journal.** It matched the workspace in all 100 crashes and in
  what tabs see, without a second store; were crashes the whole job, it would be
  the answer. But it overwrote the person's edit in 4 of 8 cases, without a
  word, and it has no history to go back to.
- **Not SWITCH.** Safari, Firefox, power loss, real agents and moving existing
  projects are all untested.

**Switch the documented default** when the suites here show all of this in
Chromium, Firefox and Safari:

1. no wrong ending in 300 random kills per browser, which bounds the rate at 1%;
2. no edit by a person lost silently in `bench/together.mjs`;
3. a median step, and a cold first read of 2,000 files, within 1.25 times
   today's.

**Drop it** if 1 or 2 fails, or if a journal that also detects conflicts passes
all three: then a second store is not worth its keep.

Two repairs are worth making on today's stack either way: the README's `sync()`
advice needs ZenFS 3 or the barrier in `bench/app/zenfs.ts`, and the docs should
say that `compensable` cannot run in the browser engine.

## Run it

Node 22.24 or later. Install the versions in `package.json`, plus Playwright's
Chromium, or point `PORT_4414_MODULES` at `node_modules` directories that have
them (colon-separated). `PORT_4414_SCRATCH` receives browser profiles, which are
kept.

```sh
node test/run.mjs                      # tests and their negative controls
node bench/crash.mjs points            # each crash point of each kind of edit
node bench/crash.mjs random 40         # SIGKILL at seeded random moments
node bench/crash.mjs reload 40         # reload at the same moments
ARMS=sabotage SUFFIX=-sabotage node bench/crash.mjs points
ARMS=workspace node bench/audit.mjs 20
node bench/together.mjs
ARMS=journal,workspace node bench/handover.mjs 10
node bench/live.mjs 20
node bench/scale.mjs 2000 7
node bench/cost.mjs 25 7
node bench/sync.mjs
ARMS=today node bench/tier.mjs
node demo/run.mjs                      # the demo; --check drives it
```

`results/` holds each summary, with every trial where the agent's edits did not
end exactly right. The `zenfs3` files repeat two suites on ZenFS 3.0.0.
