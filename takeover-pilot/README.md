# Takeover pilot

**Result: kill.** With 16 agents, today's Patterns Studio already hands control over within 200 ms at p95, and no measured takeover let a late write through.

It drives the real studio from `apps/patterns-site` in Chromium: its page, WebSocket bridge, session core and MCP handler. The agents are synthetic. Nothing leaves loopback and no model is called.

## What yielding control means

The person presses the takeover key. Control has been yielded when all three hold:

1. **Shown.** A presented frame says the person has control.
2. **Fenced.** No agent write is applied until the person resumes.
3. **Ended.** A write sent before the takeover never applies, not even after the person resumes.

A write that breaks 2 or 3 is a late write. A write applied between the physical press and its handler counts toward latency instead, because the page cannot know about the press yet.

## The rule

Go if the baseline's p95 is over 200 ms with 16 agents, or it accepts a late write, and the prototype reaches 200 ms or less with no late writes. Kill if the baseline passes or the prototype misses a target.

## Measured

Smithers `main` at `a4a8f402f83305a8da8025b391e87feb38f1b509`, Chromium 159 headless with software rendering, Node 22, a 4-core cloud container. Each run is 100 takeovers. The canvas always has 16 blocks.

| Build | Agents | p95 ms, each run | Median | Late writes | Wrong owner shown |
| --- | --- | --- | --- | --- | --- |
| Baseline | 16 | 232, 136, 120, 104, 136 | **136** | 0 | 0 |
| Baseline | 4 | 256, 184 | | 0 | 0 |
| Baseline | 1 | 312, 256 | | 0 | 0 |
| Prototype | 16 | 104, 120 | | 0 | 0 |
| Prototype | 4 | 152 | | 0 | 0 |
| Prototype | 1 | 152 | | 0 | 0 |

The first baseline run with 16 agents was over the limit and its replicate was not. The tie-break was fixed before collecting more: three more runs, and the median of the five decides.

## Evidence against the kill

Read these before closing the idea.

- **The baseline does accept a late write on a slow link.** `late.test.mjs` holds one write in the tab, takes over, resumes, then releases it. The baseline applies it unless the person edited in between. The 900 measured baseline takeovers never hit this, since loopback delivers in milliseconds. The studio's own tests treat an unedited draft as still fresh, so this may be intended. If definition 3 is a requirement, the rule's late-write clause is met and the answer becomes go.
- **The baseline is over 200 ms with one agent, in both runs.** The rule only looks at 16. With fewer agents, more edits land, and a press more often waits behind one.
- **Cause.** One agent edit forces about ten style and layout passes, at about 9 ms each here, and input waits for all of them.

## Prototype

`prototype/studio-takeover.patch` is evidence and is not proposed for landing. It adds Alt+T (the TUI's takeover key), a grant number that ends with each takeover, an "Agents stopped" confirmation from the session, and one redraw per agent edit. The confirmation arrived in all 400 takeovers, with a p95 of 113 to 213 ms.

It took three attempts to reach these numbers. Its first full set under the final metric had a p95 of 216 ms with 4 agents, so the redraw work was cut further and all levels were measured again.

## Run it

Install `playwright` and `ws` where Node can find them. Run one measurement at a time.

```sh
export PATTERNS_SITE=/path/to/smithers/apps/patterns-site
node --test gate.test.mjs
node --test --test-concurrency=1 controls.test.mjs late.test.mjs
for n in 16 4 1; do node run.mjs paced $n; done
node score.mjs
```

For the prototype, apply the patch to a copy of the tree with `patch -p1`, point `PATTERNS_SITE` at it, and set `PILOT_LABEL=prototype PILOT_KEY=alt-t`.

`controls.test.mjs` breaks the studio on purpose, to show that the fixture sees late writes and slow handovers.

## Limits

- Paint time is Event Timing's presentation time, rounded to 8 ms. It matched Chromium's own trace within about 5 ms on ten takeovers. An earlier version timed the task after the frame and read about 100 to 200 ms too high per takeover, so its results were discarded.
- The baseline has no takeover key. It is timed with Enter on its focused button, which leaves out the time to reach the button. The button also moves as the activity text changes.
- All agents share one session token, as the studio works today. Agents think for 25 to 75 ms between calls and write one field each.
- The machine is shared, with no GPU. Runs differ by up to 2x, and results sit near the limit. Real hardware and networks are untested.
- With the CPU throttled 4x and 16 agents, the baseline run stopped: no agent write landed for 60 s after a resume. The prototype finished 20 takeovers with a p95 of 416 ms.
- A run that an agent started keeps going after a takeover. That was not measured.
