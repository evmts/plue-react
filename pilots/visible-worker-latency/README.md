# Visible latency for worker-drawn canvases

Can a page measure the time from a click to a worker's canvas update, and does INP (Interaction to Next
Paint) already show it? This pilot clicks a canvas drawn by a worker through `OffscreenCanvas`, and compares
INP and a small in-worker probe with frames captured by the browser.

**Result: go, in headless Chromium only.** The probe was within 16.7 ms of the captured frame for 98.2% of
interactions. INP showed at most 16 ms of a 200 ms worker delay, and showed 208 ms when the main thread was
blocked even though the canvas had updated in about 11 ms.

## Run it

Needs Node.js 22.19 or later and Playwright 1.63.0 with its Chromium.

```sh
npm install
npx playwright install chromium   # skip if it is already installed
npm run check
npm test
npm run pilot                     # 4,200 clicks, about 20 minutes
npm run pilot -- --id quick --interactions 5
```

The pilot is a Smithers flow (`src/flow.ts`). Each page visit is one recorded step, so running the same `--id`
again resumes an interrupted run and replays a finished one. Raw records and `report.json` go to `out/<id>/`.
The page is served from `fixture/` and makes no network requests.

## The probe

After drawing, the worker waits two animation frames and takes the second one's timestamp:

```js
draw()
await frame()
const visibleAt = performance.timeOrigin + (await frame())
```

Subtract the click's `performance.timeOrigin + event.timeStamp`. The reading is taken in the worker, so a
blocked main thread delays its delivery and not its value.

## Method

- Seven cases, 200 clicks each, three repeats, one fresh browser per visit, one visit at a time. The starting
  case changes with each repeat.
- Clicks are real browser input with seeded, uneven pauses.
- The worker draws each click's number as black and white blocks. The driver decodes it from every captured
  PNG, so a frame is matched to its click by its pixels.
- Two readings of each captured frame are used, and the probe must agree with both. `capturedAt` is the
  frame's compositor timestamp. `receivedAt` is when the driver got the pixels.
- INP skips one interaction for every 50. The browser never reports an interaction under 16 ms, so a page
  without one is recorded as "under 16".
- The probe's endpoint was picked from five on a separate 240-click calibration run, then fixed.

## Results

Chromium 159.0.8154.112, headless, software rendering, 4 shared CPUs, load average 3.7 to 9.8. Latencies are
median / 95th percentile in milliseconds over 600 clicks. INP is one value per repeat.

| Case | Captured frame | Frame received | Probe | Within 16.7 ms (captured, received) | INP |
| --- | --- | --- | --- | --- | --- |
| Worker 0 ms | 10.6 / 17.6 | 2.6 / 6.8 | 10.7 / 17.7 | 99.0%, 100% | under 16, all three |
| Worker 50 ms | 60.4 / 68.0 | 52.8 / 57.9 | 61.1 / 69.4 | 99.2%, 97.7% | under 16, all three |
| Worker 100 ms | 110.2 / 117.9 | 102.7 / 107.6 | 111.0 / 119.1 | 96.8%, 96.7% | under 16, all three |
| Worker 200 ms | 211.4 / 218.3 | 203.0 / 209.0 | 212.1 / 219.4 | 99.7%, 97.3% | under 16, all three |
| Main thread blocked 200 ms after the message | 11.0 / 20.6 | 4.8 / 13.5 | 11.4 / 21.3 | 98.2%, 99.3% | 208, 208, 208 |
| Click arrives while the main thread is blocked * | 168.6 / 186.0 | 162.3 / 178.2 | 169.8 / 187.0 | 99.2%, 97.7% | 176, 176, 176 |
| Worker 200 ms, main thread also paints * | 211.1 / 219.7 | 204.2 / 210.8 | 212.4 / 220.5 | 98.2%, 96.7% | 16, 16, 16 |

\* Reported only; not part of the decision.

All 4,200 clicks were captured. Medians moved by at most 2.6 ms between repeats of a primary case.

## Decision rule

- **Go:** the probe is within 16.7 ms for at least 95% of primary interactions, and INP misses at least 100 ms
  of the 200 ms delay in every repeat.
- **Kill:** INP reflects at least 80% of the delay in every repeat, or the captured frames are unstable.
- **Unstable:** under 99% of clicks captured, medians more than 16.7 ms apart between repeats, or an injected
  delay that shows up more than 16.7 ms wrong.

The go and kill numbers were given in advance and are guesses, not user research. The stability limits are
this pilot's.

## Limits

- `capturedAt` and the probe share a clock. Both read the compositor's frame schedule, so their median
  difference of 0.0 ms shows the probe names the right frame; it does not show 0.0 ms accuracy. `receivedAt`
  uses the driver's clock, and there the probe reads 7.2 ms late at the median and 15.2 ms at the 95th
  percentile.
- Headless software rendering draws without waiting for a display. In a six-click trace the compositor drew
  about 1 ms after the worker, and up to 16 ms before `capturedAt`. A real screen, a GPU, other refresh rates
  and other browsers are untested.
- Reading the first frame's callback instead agreed slightly better in the decision run (99.1% and 100%).
  The endpoint was already fixed, so it was not changed; compare them again on real hardware.
- The worker is busy for a fixed time, draws one simple frame and is idle between clicks. Queued work,
  animation, dropped frames and slow uploads are untested.
- The probe assumes the worker knows which click caused a draw.
