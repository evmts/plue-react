# Background agent activity without stealing focus: a pilot on Smithers' toasts

Does a grouped announcement policy keep a busy workspace quiet, keep keyboard focus still and
still tell every failure and approval request within a second? This pilot replays three synthetic
five-minute agent traces through Smithers' own `ToastStack` in Chromium and measures it. It also
holds the page and scorer for five screen-reader sessions. **Those sessions have not been run.**

Pinned to `smithersai/smithers` `ea8a0516828f7d6bb1c6c16da00ff01c0d0f6b08`. It changes nothing there.

## Results

The measured part passes. The decision to go waits on the sessions, so there is no go or kill yet.

| Imagined threshold | Grouped policy | Status |
| --- | --- | --- |
| No focus moved by an agent | 0 in 18 stepped and 3 real-time replays | met |
| Busy trace says at least 60% less | 321 to 11 announcements (97%) in form A, 308 to 11 (96%) in B | met |
| Every failure and request exposed within 1 s | 84 of 84 stepped and 14 of 14 in real time, the slowest at 402 ms from reaching the page | met |
| Users score 13 of 15 and gain 2 | | **not run** |

- **The baseline** is one `role="status"` region that says every event. Smithers' stack as it
  ships is measured too: 137 and 132 announcements on the busy traces.
- **Most of the fall is from not saying progress.** With progress dropped and nothing grouped, busy/A
  makes 28 announcements; grouping takes that to 11. The traces are ours, so the percentage describes
  them and not real use.
- **Real time agrees with the stepped clock** except on mixed/A, which made 8 grouped announcements and
  not 9: a restart at 70 s lands on the same millisecond as a digest, and joined it. Nothing was lost.
- **Smithers' stack never took focus from someone typing, but it dropped focus to the page body**
  for someone already in the toasts: 10 of its 12 replays with focus there. It happens when the focused
  toast is replaced by a newer version, or when its Answer button goes because someone else answered.
  The grouped mode holds the rows still while focus is inside.
- **The shipped stack adds its live region together with its first toast**, in all 18 replays. Some
  screen readers stay silent about a region that arrives with its text. No screen reader was used here.

"Exposed" means the words are in a live region in the page. It does not mean a screen reader has said
them. At an estimated 180 words a minute the busy baseline is 879 seconds of speech in a 300-second
trace, so speech there would fall far behind; the grouped policy is 37 seconds.

## The policy

`src/announcer.mjs` is pure and never touches the page.

- Failures and approval requests: held at most 400 ms so ones that land together are told together,
  each by name. They interrupt, unless the last group is probably still being read; then they queue.
- Starts, finishes and answers: one polite sentence every 30 seconds at most, latest state per task.
- Progress alone: never said. The toasts still show it.

`src/board.mjs` keeps the toasts still while the person's focus is in them. Failures and requests
that have no toast show as a count.

## Run it

Node 22.19 or later, and Playwright with its Chromium.

```sh
curl -L https://codeload.github.com/smithersai/smithers/tar.gz/ea8a0516828f7d6bb1c6c16da00ff01c0d0f6b08 | tar xz
export SMITHERS_SRC=$PWD/smithers-ea8a0516828f7d6bb1c6c16da00ff01c0d0f6b08
npm install --ignore-scripts
npm test                  # browser tests are skipped, and say so, without SMITHERS_SRC
npm run measure           # results/stepped.json: 54 replays on a stepped clock, about 35 s
npm run measure:realtime  # results/realtime.json: 9 replays in five real minutes
npm run flow              # the traces as Smithers flows on the in-memory engine
```

If `playwright` isn't installed globally, `npm install --no-save playwright` first.

## Run the five sessions

You need five people who use a screen reader every day, and their consent. Allow 45 minutes each.

1. `npm run build`, then give each person `dist/session.html` and an id from P1 to P5. It works
   offline and sends nothing.
2. They pick their id, name their screen reader and do six five-minute parts, three with each
   policy, answering five questions after each part. The page doesn't say which policy is playing.
3. They press **Save answers** and give you the file. It holds no name.
4. `npm run score sessions/*.json` prints `GO`, `KILL`, `INCONCLUSIVE` or `NOT_RUN`.

`GO` needs all five people at 13 of 15 or better with the grouped policy, a mean gain of 2 or more, and
no focus moved by an agent. `KILL` is a mean gain of 1 or less. The assignment didn't say whether
"users score" means each person or the average; this takes the stricter reading. The scorer refuses
files made by automation or not run in real time.

## Limits

- Chromium only. No screen reader, Safari, Firefox or phone was tried.
- The harness renders `ToastStack` and `Toast` from source, but its rows come from `src/board.mjs`,
  written from `apps/mvp`'s documented order and versioning. The app, its server and its feed don't run.
- The flow replay checks that the traces survive Smithers' engine whole and in order. The browser
  replays read the same traces directly.
- Interrupting for each failure is a guess that the sessions should test. So are 400 ms and 30 seconds.
- An agent that hangs silently is never announced.
- Five people can't balance two policy orders: three hear the baseline first.
- The `.tsx` files are bundled by esbuild and not type-checked.
