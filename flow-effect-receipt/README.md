# Flow effect receipt: pilot

A saved flow says what it will change before it runs. Afterwards, the pilot looks at what changed and compares the two.

It stands alone: Node 22 or later on Linux, no dependencies, no network beyond loopback. It was built next to Smithers
`a844084c9617cc8f51dd3dd603b788a089c4f1b6` and changes nothing there.

```sh
npm test                                     # 24 tests, about 10 seconds
npm run seeds                                # 12 clean runs and 120 runs with an undeclared write
npm run study                                # study status and what can be measured without people
node study/crossover.mjs packets <folder>    # reading packets and answer sheets for four maintainers
node study/crossover.mjs score <folder>      # score the filled-in sheets
```

Each run leaves a small folder named `flow-receipt-*` in the system's temporary directory.

## How it works

1. **Preview.** A flow has a `plan` beside its `run`. `plan` gets read-only access and returns the exact changes:
   place, path, create/change/delete, and content. A plan that reaches outside the flow's declared writes is refused.
2. **Check.** The receipt pins every answer `plan` was given. If any has changed, the flow doesn't run (`stale`).
3. **Run.** The flow runs in its own process and reports nothing.
4. **Observe.** File content, permissions and links are compared before and after. The kernel's change time exposes a
   file that was rewritten and restored. File events name files that came and went. Processes the flow left behind are
   waited for. Each fake remote keeps its own journal of writes, including refused ones.
5. **Compare.** `match` needs every prediction to have happened, nothing else to have changed and no gap in the
   observation. The other results are `mismatch`, which lists each difference, and `incomplete`, which lists each gap.

## Results

| Question | Result |
| --- | --- |
| Seeded undeclared writes named by the comparison | 10 of 10 kinds, 120 of 120 runs |
| Seeded writes reported as a match | 0 |
| Clean runs | 10 match; the 2 where a remote refuses writes are a mismatch, as they should be |
| Reader predictions with and without the receipt | **Not measured. Needs four maintainers.** |

Smithers today measures a run by the size and modification time of workspace files, skipping derived folders and links.
Used for the same comparison, and read more generously than Smithers reads it, that measurement names 3 of the 10 kinds
every time. It names a fourth, extra text in a predicted file, only in the 3 of 12 situations where no change to that
file was predicted. It never names the other six.

Two checks of the study materials need no people. They are not reader results:

- The receipt's list of changes, read literally, answers 51 of 60 items (85%). All 9 wrong items are in the two
  situations where a remote refuses writes. To reach 90%, readers must also use the receipt's "If a step fails" line.
- Declared write folders alone, which is what a Smithers plan carries today, settle 5 of 60 items.

## Decision rule

- **Go:** at least 90% correct with the receipt, at least 25 points above source alone, and 10 of 10 seeded kinds named.
- **Kill:** a seeded write reported as a match, or a gain below 10 points.
- Anything between is `inconclusive`. Without four complete sheets marked `"answeredBy": "person"` the scorer says
  `not decided`.

The thresholds were chosen in advance without data behind them. Each maintainer reads six situations with the receipt
and six without, and never the same one twice. Both conditions include the source.

## Limits

- **A write outside the observed folder passes as a match.** A test records this. Closing it needs a sandbox that
  confines the flow or a system-call trace.
- **A write to a remote the harness doesn't run is not seen.** Real remotes would need an outbound proxy or their own
  audit log.
- A brief file inside a folder the run itself created is not seen. A test records this too.
- Repeated writes to one predicted local file count as one. A process that clears its environment and detaches isn't
  waited for.
- `plan` is written by hand, so it can be wrong. The comparison catches that only after the run.
- The flows are synthetic and small, and their writes are deterministic. A flow that calls a model can't predict content.
- The ten seeds were written by the author of the observer. The study has four readers and 60 items, so a result near a
  threshold is weak evidence. The receipt also lists many answers outright, so the study tests reading, not judgement.
