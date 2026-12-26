# PORT-4392: an edit that names what it broke

`@smthrs/std` gives a Smithers agent its `edit` and `grep`. When an agent
renames a definition and stops at one file, `edit` answers "1 replacement"
and says nothing about the files that still use the old name. The agent must
think to search, and with the default search peer that search takes over a
minute in this repository.

Here every edit's answer names each other file, in any language, that still
uses a definition the edit removed, and keeps naming them until none is left:

```json
{ "path": "src/price.ts", "replacements": 1, "hunk": "…",
  "stranded": [{ "name": "priceOf", "files": 2,
    "uses": [{ "file": "pages/shop.vibe", "line": 1, "text": "import { priceOf } from \"shop\"", "more": 1 },
             { "file": "src/cart.ts", "line": 1, "text": "import { priceOf } from \"./price.ts\"", "more": 1 }],
    "mentions": ["docs/pricing.md"], "unattributed": 0 }] }
```

## Who it is for

- Maintained by the Smithers maintainers as `@smthrs/std` in
  `packages/smithers/agent/std`, base commit
  `acec81215b2a1be500df52761fa7aa74246e30af`.
- Used by the `smthrs` CLI and the agent package, `platform-node`,
  `platform-browser`, `sandbox`, `apps/tui`, `apps/mvp` and `.smithers/flows`.
- The end user is a coding agent, and the person who reviews its change.

## Today's limitation

`node demo.ts` prints both answers for the same edit. Two facts from the
source explain the gap:

- `Edit.run` returns the path, the hunk and, with a language server bound,
  that one file's diagnostics.
- The CLI's default peer, `PortableSearch`, runs its matcher over every
  character of every file. A comment in `apps/tui/src/host.ts` says it outlasted grep's
  120 s ceiling on this repository, so that app launches `rg` when it can.

## Three designs

| | Design | Source |
|---|---|---|
| A, today | `PortableSearch`, or `NativeSearch` where `rg` is allowed. `edit` is silent. | std |
| B, improved | The same walk and `FileSystem` service, with a lazy DFA and a byte test that skips files that cannot match. No state. | `src/FastPortableSearch.ts`, `src/pattern.ts`, `src/scan.ts` |
| C, different | A live index of the tree. `grep` reads only files that may match, and the index is cheap enough to ask on every edit. | `src/TreeIndex.ts`, `src/IndexedSearch.ts`, `src/Stranded.ts`, `src/EditWithRadar.ts` |

The index keeps, per file, a small bitset of the three- and five-character
sequences it holds, spread over the bits by `node:crypto`. It never trusts
itself: each use compares every directory and file with `lstat` (change time
included) and rereads what moved. A signature can only rule a file out, so a
crowded one costs time, never an answer. Files that may match are then read
through the caller's `FileSystem`, so text a guarded host withholds is never
returned.

The radar (`src/Stranded.ts`) lists the names the old text defined and the new
text does not, and reports a use only on evidence. In every language, one kind
of evidence is a name that nothing else in the tree defines. In TypeScript and
JavaScript the other is an import that resolves to the edited file, through
barrels and namespaces. Elsewhere it is a line that refers to that file. The
radar reads text, not types, so for a common field or method name it gives a
count (`unattributed`), not a guess.

## Run it

From this directory, on Node 22.19 or later, in a checkout whose packages are
installed. Elsewhere, set `SMITHERS_BASE` to such a checkout.

```sh
node demo.ts
node --test test/*.test.ts
node test/faults.ts                               # plants four faults; each must be caught
node bench/search.ts ../.. 3 improved,indexed     # grep, answers compared
node bench/repository.ts 40                       # edits in this repository
node bench/corpus.ts /new/directory 20000         # nine languages, uses and decoys planted
node bench/edits.ts /new/directory 40 1000
node --max-old-space-size=6000 bench/accuracy.ts held 80 4392 packages/smithers/flows
```

## Results

Four-core Intel Xeon at 2.10 GHz, 15 GB, Linux 6.18, Node 26.15.1, `rg`
14.1.0. The machine was shared and one benchmark ran at a time, at a load
average of 1 to 3. Times are median (min to max) in ms.

**`grep` over this repository** (20,553 files, 547 MB). Every peer gave the
same answer to every call.

| Pattern | A portable (n=1) | A `rg` | B (n=3) | C (n=3) |
|---|---|---|---|---|
| rare name | 61,502 | 7,866 (7,587–8,761), n=5 | 2,580 (2,509–2,669) | 113 (108–123) |
| absent name | UNMEASURED | 7,952 (7,846–8,956), n=5 | 2,478 (2,426–2,486) | 97 (85–98) |
| alternation | UNMEASURED | UNMEASURED | 2,776 (2,765–2,816) | 260 (255–299) |
| ignoring case | UNMEASURED | UNMEASURED | 4,901 (4,795–4,953) | 253 (229–314) |
| `return` (adverse) | UNMEASURED | UNMEASURED | 2,936 (2,841–3,047) | 769 (736–817) |
| no literal (adverse) | UNMEASURED | UNMEASURED | 4,793 (4,724–4,817) | 2,897 (2,864–2,913) |

C must first build its index, which takes 6,146 to 6,373 ms and holds 51 MB.
A saved index loads in 97 ms and answers its first call in 512 to 521 ms.

**Learning who still uses a name the edit removed.** A and B are charged for
one search only, before the agent reads a single hit, so both are flattered.

| Tree | A | B (n=5) | C (n=40) | C, first edit |
|---|---|---|---|---|
| this repository, 23,556 files with hidden ones | UNMEASURED | 2,910 (2,851–2,982) | 138 (98–669), p90 453 | 6,924 |
| generated, 20,001 files | 18,604 (n=1) | 1,921 (1,890–2,103) | 67 (63–89) | 1,695 |
| generated, 100,001 files | UNMEASURED | 7,540 (7,380–7,632) | 266 (258–302) | 7,903 |

An edit that removes no definition pays 0.1 ms. After 1,000 files change at
once, as on a branch switch, the next answer takes 160 ms in the 20,001-file
tree and 348 ms in the larger one.

The radar found all 151 planted uses in each generated tree and named no
decoy. The rules and the generator have the same author, so read that as a
regression test. The next table is the real measure.

**Is it right?** TypeScript's `findReferences` is the judge, on renames of
exported definitions sampled from packages the rules were never tuned on.

| Held-out group, 60 edits each | Broken files named | Named files really broken | False alarms, of edits that break nothing |
|---|---|---|---|
| `flows` | 91.7 % (166 of 181) | 96.0 % | 2 of 14 |
| `build` | 100 % (228 of 228) | 97.9 % | 1 of 11 |
| `ui` | 96.5 % (137 of 142) | 94.5 % | 0 of 6 |
| All | **96.4 %** (531 of 551) | **96.4 %** (531 of 551) | **3 of 31, 9.7 %** |

At least one broken file was named for 145 of the 149 edits that broke
something, and the list was exactly right for 155 of 180. Only 31 edits broke
nothing, so the false-alarm rate is a rough figure. A late sample from the
packages used for tuning gave 99.1 % and 99.1 %, so expect the lower figures.
The misses were left alone, to keep these packages held out.

**Fields and methods are not covered.** Over 60 more edits the radar named 3
of the 233 files that used a removed member. It reports a count instead.

**Against a language server.** TypeScript is exact, members included. It
needed 13 to 18 s to load one group and 2.3 to 3.5 GB, took a median of 80 to
315 ms per definition and up to 16.6 s, and ran out of a 6 GB heap on
`packages/smithers` as a whole. It also sees no `.vibe` file or script
outside its program. In the same process, sharing that heap, the radar took a
median of 214 to 365 ms with a p95 of 1.6 to 3.2 s, worse than alone.

**The tests can fail.** `test/faults.ts` plants four faults, and the suite
rejects each one and passes without any. On its first run the change-time
fault got through, because the test restored a rounded modification time. The
test was fixed and the run repeated.

## Where today's design wins

- One search in a fresh process with no saved index: `rg` or B answers before
  C has built its index.
- Memory and upkeep: A and B keep nothing between calls. C holds 51 MB here
  and is the most code to own.
- A pattern with no literal in it: C is only 1.7 times faster than B.

## Limitations

- UNMEASURED: whether agents finish more renames correctly. That needs live
  model runs, which were out of bounds.
- UNMEASURED: the CLI's guarded file system, whose Rust helper was not
  available. All three designs ran over plain Node file access.
- The index lists and signs files with Node's own file functions, outside any
  guard. A guarded host would need it to do that through the guard first.
- UNMEASURED: a browser host, Windows, macOS and network file systems.
- Freshness costs one `lstat` for each file and directory on each use, so the
  cost grows with the tree. It relies on the change time, and a file system
  that does not keep one could hide an edit that restores size and
  modification time.
- Import resolution follows relative paths and package names. It does not read
  `exports` maps or `tsconfig` path aliases.
- Outside TypeScript and JavaScript, accuracy was only tested on generated
  code.
- Typechecked with the project's compiler. The project's formatter was not
  run, because its plugins could not be downloaded.

## Decision: EXPERIMENT

- **B is worth proposing now.** It keeps the contract, holds no state and gave
  the same answers. On the one pattern timed with all peers it was 24 times
  faster than the default. That removes most of the wait, so grep speed is no
  reason to adopt C.
- **C stays an experiment, behind an option.** Only C is cheap enough to check
  every edit, 21 times cheaper here than one search with B. It misses the
  false-alarm limit below.

Threshold, fixed before the held-out run was read:

| | Needed to switch | Measured |
|---|---|---|
| 1. Top-level definitions, held-out packages | at least 95 % of broken files named, at least 90 % of named files broken, false alarms on at most 5 % of harmless edits | 96.4 %, 96.4 %, **9.7 %: not met** |
| 2. Cost in a tree of 20,000 files | median at most 200 ms per edit, and ten times cheaper than a search with B | 138 ms, 21 times: met |
| 3. At least 100 replayed agent tasks that rename, move or delete a shared definition | half as many end with a broken use, for at most 2 % more tokens | UNMEASURED |

If the third cannot be met, ship B and drop C.
