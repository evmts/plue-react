# Canvas and accessible table: a rendering pilot

Can a canvas view of checks stay in step with native accessibility nodes, and is it fast enough to be worth it? A standalone, offline, synthetic pilot. It has no dependency beyond Playwright's Chromium.

The task in every view: branch, failed check, rerun.

| View | Pixels | Accessibility |
| --- | --- | --- |
| `dom` | Virtualized table | The same table |
| `main` | Canvas painted on the main thread | The same table, transparent, over the canvas |
| `worker` | `OffscreenCanvas` painted in a worker | The same table, transparent, over the canvas |

## How the two stay in step

- One snapshot, with one revision, feeds both the pixels and the table.
- Table rows are keyed and never reused, so focus and an assistive action keep their row.
- A canvas click resolves against the frame that was on screen at the press, not the newest state. If the target changed within 100 ms, nothing runs and the status line says so.
- A rerun names the attempt it saw. A stale or repeated one is refused.
- If the pixels fall behind for 500 ms the snapshot is sent again. If the worker dies, the table becomes the visible view.

## Decision rule

Written before the measured run. The thresholds are imagined, not product targets.

- **Go:** loaded worker p95 is at least 30% below `dom`; idle p95 is at most 16.7 ms worse; no wrong-target action and no lasting revision mismatch; then at least 4 of 5 screen-reader users finish unaided, and no fewer than with `dom`.
- **Kill:** `dom` is within 10% of the worker under load, or a wrong-target action survives one fix.
- `bench/gate.mjs` can't answer go without real sessions.

## What is measured

- **Latency** runs from the browser's input timestamp to the first captured frame whose pixels carry the result. The page takes no part in the timing, so all three views are timed the same way. Both steps, locate and rerun, count equally.
- **Idle:** no other work. **Stream:** 600 updates a second, about 70% of them near the visible rows. **Loaded:** the same stream plus 30 ms of main-thread work in every 50 ms.
- **Wrong target:** branches are inserted among the visible rows while they are clicked. Each row carries an identity code in its pixels, and the judge reads the code from the captured frame at the press. A quarter of the actions go through the accessibility tree instead: read a name, pause, invoke that node.
- **Control:** a worker slowed by 150 ms with a naive click resolver must be caught, or the zero means nothing.
- Order is shuffled in each round. Intervals resample whole rounds.

## Run it

```sh
npm test
npm run test:browser
npm run bench -- 8 12
npm run analyze
```

## Result: kill

Run on 2026-12-25: 8 rounds, about 192 samples a cell, Chromium 159, 4 shared cores, no GPU. Latency in ms, p95 with a 95% interval.

| Regime | `dom` | `main` | `worker` |
| --- | --- | --- | --- |
| Idle | 27.7 (22.6 to 29.5) | 31.7 (28.5 to 40.5) | 40.3 (35.9 to 42.5) |
| Stream | 31.8 (31.2 to 32.7) | 68.3 (61.4 to 74.7) | 65.4 (63.7 to 65.8) |
| Loaded | 52.5 (46.2 to 53.8) | 80.8 (79.3 to 83.3) | 76.0 (72.1 to 79.0) |

| Gate | Needed | Found | Met |
| --- | --- | --- | --- |
| Loaded worker p95 | 30% below `dom` | 45% above (36% to 67%) | No |
| Idle worker p95 | At most 16.7 ms worse | 12.5 ms worse (8.0 to 18.0) | Yes, but the interval crosses the limit |
| Wrong target, healthy canvas | 0 | 0 of 191 accepted clicks | Yes |
| Wrong target, worker slowed by 150 ms | 0 | 1 of 130 accepted clicks, after the one fix | No |
| Wrong target, assistive actions | 0 | 0 of 205 on the canvas views | Yes |
| Lasting revision mismatch | 0 | 0 | Yes |
| Screen-reader sessions | 4 of 5 people | Not run | The automated gates failed first |

Keep a virtualized DOM table for this view.

- **The accessible table worked.** All three views expose the same accessibility tree, focus survives inserts and scrolling, lost messages heal, and a dead worker leaves the table visible and usable.
- **Its cost remains.** The canvas views still build the table on the main thread, and add pixels on top.
- **Clicks cost more on a canvas.** Under rapid inserts the canvas views held 271 of 480 clicks because the row had just moved or its frame wasn't yet known to be visible. The DOM table ran 178 of 240, but 59 of those hit a different row from the one aimed at, against 16 of 191 on canvas.
- **The control was caught.** The naive resolver on the slow worker hit 36 wrong targets in 147.

### The one fix

An earlier run, on a click resolver that took "drawn" to mean "visible", gave the same verdict: loaded p95 of 49.1 for `dom` and 61.8 for `worker`. It had 1 wrong target in 129 accepted clicks on the slowed worker, and 4 in 506 over 33 further seeds. The frames had been drawn 112 to 175 ms before the press but were first captured after it. Frames now count as seen only two animation frames after they are drawn. Replaying 28 of the same 33 seeds, which include all four failures, then gave 1 in 410. No second fix was made.

### Limits

- **No GPU.** Canvas pixels were drawn and presented in software, which may be what makes the canvas views slow. Rerun on real hardware before applying this verdict to other views.
- One table of 28 visible text rows. A dense graph or timeline could favor a canvas.
- Headless Chromium only. No screen reader, Safari, Firefox, touch, zoom or forced colors.
- Capture has its own delay, so a wrong target on the slowed worker may be a late capture. It is counted as wrong because the oracle was fixed first.
- Scrolling smoothness wasn't measured.
- `results/samples.json` holds every latency by round. The raw capture log isn't included.
