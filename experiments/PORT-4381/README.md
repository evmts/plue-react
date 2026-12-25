# PORT-4381: a flow catalog that is never out of date

An experiment beside `@smthrs/fs` (`packages/smithers/agent/fs`). It changes no shipped file.

## The job

`@smthrs/fs` turns a directory of flows into commands an agent can list and call over a CLI, HTTP or MCP. It is not a
file-access package: nobody's agent reads or edits files through it. Its one production consumer is
`apps/debugger/src/Catalog.ts`, which serves 16 flows to a coding agent.

An agent that writes a flow wants to call it next, and again after each edit. Today it cannot, within one process:

- Node keeps a module for the life of the process, so an edited flow, or an edited helper it imports, still runs as it
  was first loaded, and answers `ok: true`. A deleted flow still runs. A new one is `COMMAND_NOT_FOUND`.
- The documented remedy, "scan the flow root again", updates the listed description but still runs the old module.
- Listing input schemas runs every listed module first, one after another. One bad name or one module that never
  finishes costs every other flow.

## What is here

| Arm | What it is |
| --- | --- |
| `original` | The shipped code, called as `apps/debugger` calls it |
| `restart` | The shipped code in a new process for every request: right by construction, and the reference for the answers |
| `improved` | The best improvement found on the current stack: the shipped scanner, router and Incur surface behind stamp checks, partial rescans and versioned module URLs (`arms/improved.ts`) |
| `live` | The alternative (`src/`) |

How `live` works:

1. **Nothing is watched.** Each request compares file stamps, and reads a file again only when its stamp moved. A call
   looks only at the flow it names and that flow's imports, so it costs the same in a tree of 5,000.
2. **Listing runs no flow.** Descriptions and schemas are read from syntax by a small evaluator that builds real Effect
   schemas from literals, constants, spreads, imports and one-expression helpers (`src/schema.ts`). What it cannot read,
   it says so, and it loads that one flow. A call is always decoded by the loaded module's own schema.
3. **A version is the bytes.** A flow's version is the digest of its file and of everything it imports by relative path.
   A resolve hook loads exactly the hashed bytes under a URL that carries the version (`src/loader.ts`). Unchanged
   modules keep their one instance, and nothing is written into the tree.
4. **Every answer names its version.** A caller can pin one and is refused if the flow has changed since.
5. **Trouble stays local.** A broken flow answers with file, line and column and keeps its last good description. A
   save that is still landing gets 250 ms to finish.

## Run it

From the repository root, with Node 26.15.1 and `pnpm install` done:

```sh
cd experiments/PORT-4381
node --import ./hooks.mjs demo.ts                         # one session, today beside live
node --import ./hooks.mjs --test test/*.test.ts           # tests
node --import ./hooks.mjs bench/static.ts                 # schemas read from syntax against imported ones
node --import ./hooks.mjs bench/parity.ts real            # do the arms list the same flows
node --import ./hooks.mjs bench/compare.ts sessions       # right answers, four arms (about 3 minutes)
node --import ./hooks.mjs bench/compare.ts real grove     # timings (about 5 minutes)
node --import ./hooks.mjs bench/compare.ts scale limits   # 1,000 and 5,000 flows, constant saving, memory
node --import ./hooks.mjs mcp.ts <flows-root>             # MCP on standard input and output
node ../../packages/smithers/agent/fs/node_modules/typescript/bin/tsc -p .
```

`SMITHERS_ROOT=/path/to/checkout` uses another checkout's installed packages. Generated trees go to the system's
temporary directory and are left there.

## Results

Measured on 2026-12-25 on a shared 4-core x86-64 Linux machine, Node 26.15.1, base
`4610240e6f75b58872a18c1364435d0aa4c5c5d7`. Timings ran one at a time under a machine-wide lock with the arms taking
turns. They are medians, with the range and the number of samples. Other light work was running, so read differences
under about 1.5 times as noise.

**Right answers.** 59 steps in 11 scripted sessions: edits, new helpers, renames, deletes, half-written and interrupted
saves, broken and hanging modules, colliding names, odd names and encodings.

| Arm | While editing | When something is wrong |
| --- | --- | --- |
| `original` | 9 of 25 | 19 of 34 |
| `restart` | 25 of 25 | 30 of 34 |
| `improved` | 25 of 25 | 34 of 34 |
| `live` | 25 of 25 | 34 of 34 |

In 21 of its 31 misses `original` gave an out-of-date answer with no sign of it: 18 calls and 3 listings. The four
`restart` misses are in two trees where one bad name makes the shipped code refuse every flow.

**From process start to the complete tool list, in ms.** `real` is this repository's `.smithers/flows` plus one flow.
`grove` is 250 generated flows plus one. Two `real` commands, `release` and `release-content`, need a
generated file this checkout lacks: `original` lists them without fields, `live` with them and marked as broken, and
neither can run them.

| Arm | `real` (15 commands) | Tree modules run | `grove` (251 commands) | Tree modules run |
| --- | --- | --- | --- | --- |
| `original` | 5,094 (4,490 to 5,555, n=3) | 159 | 2,650 (2,473 to 2,680, n=3) | 278 |
| `improved` | 5,419 (4,963 to 5,522, n=3) | 213 | 2,801 (2,734 to 2,935, n=3) | 752 |
| `live` | 1,555 (1,548 to 1,599, n=3) | 0 | 963 (958 to 1,000, n=3) | 0 |
| `live`, saved index | 1,044 (991 to 1,046, n=3) | 0 | 837 (822 to 879, n=3) | 0 |

**In one running process, in ms.** Every reply was checked; none was wrong. `original` is left out because it does not
see the edits. A new process per request, the only way it can, costs at least the start-up above.

| Request | `real`, improved | `real`, live | `grove`, improved | `grove`, live |
| --- | --- | --- | --- | --- |
| call, nothing changed | 2.1 (1.7 to 3.5) | 0.9 (0.6 to 1.2) | 2.0 (1.4 to 2.4) | 0.8 (0.5 to 1.9) |
| list, nothing changed | 21.4 (18.8 to 28.3) | 28.1 (26.0 to 39.8) | 30.2 (26.2 to 47.7) | 21.8 (19.5 to 33.6) |
| call after editing the flow | 17.6 (13.2 to 26.6) | 3.0 (2.6 to 4.2) | 13.2 (10.6 to 16.6) | 3.2 (2.6 to 5.9) |
| call after editing its helper | 16.3 (13.5 to 21.1) | 2.6 (2.3 to 4.6) | 12.9 (10.1 to 18.2) | 2.9 (2.5 to 6.8) |
| list after editing the flow | 76.9 (65.0 to 92.4) | 17.7 (9.6 to 30.1) | 166 (137 to 206) | 21.6 (18.8 to 36.7) |
| list after editing a module every flow uses | not run | not run | 1,767 (1,719 to 2,023) | 43.6 (41.7 to 58.7) |

n=30 for each cell, and n=9 for the last row. An unchanged list is no faster with `live`: on `real` it was slower, and
both differences in that row are within the noise.

**Schemas read without running code.** Of 80 flows in `.smithers/flows` and `apps/debugger/flows`, 73 were read. 68 of
those could also be imported here, and all 68 gave the same JSON Schema byte for byte. The other 5 could not be
imported in this partial checkout, so they are unverified. None of the 7 that were not read is offered as a command.
2,000 random schemas also read the same as they evaluate.

**More flows, `live` only, in ms.** The shipped router accepts at most 256 flows. That is one constant, so do not count
it as an advantage; the point is how cost grows.

| Request | 1,001 flows | 5,001 flows |
| --- | --- | --- |
| first list, in process | 448 (n=1) | 1,630 (n=1) |
| call after editing the flow | 2.8 (2.3 to 4.3, n=10) | 2.6 (2.2 to 4.2, n=10) |
| list after editing the flow | 32.8 (30.9 to 65.4, n=10) | 186 (177 to 213, n=10) |
| list after editing a module every flow uses | 166 (164 to 171, n=3) | 864 (828 to 865, n=3) |

**Calling without pause while another process saves the flow and its helper, 5 s each.** A reply is right when its pair
of versions was on disk at some moment between the request and the reply.

| Saves in 5 s | Arm | Replies | Right | Versions seen |
| --- | --- | --- | --- | --- |
| about 1,000 | `original` | 8,060 | 56 | 1 |
| about 1,000 | `improved` | 52 | 52 | 13 |
| about 1,000 | `live` | 14,255 | 14,255 | 842 |
| 125 | `original` | 8,101 | 54 | 1 |
| 125 | `improved` | 3,105 | 3,105 | 90 |
| 125 | `live` | 32,969 | 32,969 | 123 |

**Memory kept per edited version** (300 edits after 50 to warm up, heap after collection): `improved` 6.4 KB, `live`
25 KB. `live` is worse here. At that rate 10,000 edits hold about 250 MB.

## Decision: EXPERIMENT

Do not switch, and do not drop it.

- **What argues against a switch.** `improved` answers just as correctly from outside the shipped code, and its 13 to
  18 ms after an edit is already quick for an agent. If stale answers are the only complaint, that arm is the smaller
  change. The one production consumer serves 16 flows that nobody edits while it runs. No live agent was tried.
- **What only `live` gives.** A complete tool list, with every schema, that runs none of the user's code; a list that
  stays quick after a wide edit; answers that name the version that ran; and errors with a place in the file.

**What would change this.** In recorded sessions of agents that write flows and call them through a served catalog,
count the calls that follow an edit to that flow, or to a file it imports, in the same server process.

- SWITCH at 5% of calls or more, if `bench/static.ts` also reports no difference in a fully installed checkout.
- STAY under 1%, or if any listed schema differs from the loaded one for a flow in this repository.

## Limits

- Sessions are scripted. No model or live agent was used, and nothing here measures whether agents finish more work.
- Node never releases a module, so each edited version stays in memory until the process ends.
- Only files reached by relative imports are versioned. A change inside an installed package needs a restart.
- A `.vibe` flow is versioned by its own bytes only. VibeLang compiles it from disk, so its helpers are not tracked.
- `live` returns syntax errors with file paths. The shipped code hides them from callers on purpose; whether a served
  catalog may show them is a product decision.
- `live` covers module flows over JSON. It has no command line, and it does not turn text such as `"5"` into a number,
  as the shipped CLI projection does. Its MCP server lists every tool at once instead of offering a search.
- `FlowInvoker` hands the host a name and schemas, not the body. `live` adds `version` and `source` to the invocation;
  a host must load its flow from `source` to run the same version.
- macOS, Windows, network file systems and other Node versions were not tried.
