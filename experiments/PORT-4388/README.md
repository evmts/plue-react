# PORT-4388: a plugin's list, as data

An experiment beside `@smthrs/plugin`. Base `acec81215b2a1be500df52761fa7aa74246e30af`; the package is identical at
`ea8a0516828f7d6bb1c6c16da00ff01c0d0f6b08`. Nothing here changes a production file.

## The job

Someone outside the app's own build wants to give their team a screen over live data: which runs are stalled, which
reports came in, which sessions are idle. They want to write it, install it, and trust it to stay quick and usable.

The package has the host's half of this: manifests, tiers, live queries (`Host.Live`), flows, key bindings. Its users
are `packages/smithers/agent` (the hook kernel), `packages/smithers/app-core` and `apps/mvp`, whose nine first-party
plugin folders are the only plugins with a screen.

## Today's limitation

A plugin from outside cannot show anything.

- `render: component` is refused outside the built-in tier (`unsupported_point`).
- `blocks`, `view` and `app` load without a refusal, and `apps/mvp/src/screens/plugin/PluginView.tsx` draws none of
  them.
- `blocks` is opaque JSON to the package, so a misspelled field loads as cleanly as a good one.

`npm test` reproduces all three against the unmodified package (the tests named `today: …`).

A block vocabulary does exist, for a repository's home (`@smthrs/views` `Home`). None of its 16 kinds takes a plugin's
query or columns.

## The design

One more kind of block, `list`. The view is data in the manifest: a query, columns as text templates, words and tones
for stored values, search, filters, groups, order and counts. [`demo/fleet.plugin.json`](demo/fleet.plugin.json) is the
first-party Fleet's runs table written this way, with a key binding that runs a flow.

1. The package's own `Load.load` folds the manifest, unchanged.
2. `src/install.ts` checks the list against the row schema the host already publishes for the query. Every problem comes
   back at once, with its path:
   `contributes.views[0].render.blocks[0].search[0]: the rows have no titel; did you mean title?`
3. `src/engine.ts` finds what changed between two snapshots by reference and moves only those rows through a chunked
   sorted list, so counts, groups, filters and search stay current without a new sort.
4. `src/view.ts` draws only the rows on screen, straight into the page. It is one keyboard grid with names, positions
   and sort state for assistive technology, and the row a person is on stays under them while the list moves.

No plugin code runs, so there is nothing to sandbox, build, host or time out, and no author can leave out the keyboard
or the accessible names. The price is that a list is all it can draw.

## The sides

| Side      | What it is                                                                           | Who can use it today                  |
| --------- | ------------------------------------------------------------------------------------ | ------------------------------------- |
| component | The unmodified first-party `Fleet` React view                                        | Only code compiled into the app       |
| realm     | The shipped `PresentationRealm` and `GeneratedView`, connected to a plugin view here | Nobody; the app does not connect them |
| frame     | A React app in a sandboxed frame, the `app` renderer of decision 0017                | Nobody; designed, not built           |
| live      | This experiment                                                                      | Nobody yet                            |

`frame` is the best improvement on the current stack, so it gets its best case: prebuilt, windowed, sent only what
changed, and without the import map, the in-frame TypeScript compiler or the second frame that the design adds. `realm`
draws the first 40 rows, and has its bounds raised except where a line says otherwise.

## Results

Chrome 159 headless, 4 × Intel Xeon at 2.10 GHz, shared with other jobs (load 7 to 9), sides interleaved. Milliseconds
from the act to the new text laid out, as p50 (p95). 5 rounds, 5 to 50 samples each; p95 of 5 samples is the worst one.

|    Rows | Task          |     component |       realm |         frame |        live |
| ------: | ------------- | ------------: | ----------: | ------------: | ----------: |
|     100 | open          |     103 (116) |   422 (426) |     136 (152) | 61.3 (65.9) |
|     100 | 1 change      |    7.4 (18.7) |  87.6 (132) |     2.2 (5.9) |   0.8 (1.7) |
|     100 | search        |             - | 46.1 (64.1) |     2.6 (4.4) |   3.4 (5.2) |
|   1,000 | open          |     244 (283) |   475 (512) |     176 (213) | 58.3 (70.9) |
|   1,000 | 1 change      |   45.4 (73.1) |   125 (198) |     3.0 (9.3) |   1.0 (3.0) |
|   1,000 | search        |             - |  61.0 (104) |     3.5 (6.9) |  7.8 (11.8) |
|  10,000 | open          | 2,167 (2,290) | 774 (1,089) |     395 (402) |   102 (126) |
|  10,000 | 1 change      |     520 (766) |   397 (651) |    6.3 (12.8) |   1.3 (4.5) |
|  10,000 | 1,000 changes | 2,655 (3,138) |   390 (595) |   16.7 (20.0) | 15.1 (18.5) |
|  10,000 | search        |             - |   250 (296) |     3.5 (9.9) | 21.9 (32.7) |
| 100,000 | open          |             - |           - | 2,674 (2,877) |   232 (250) |
| 100,000 | 1 change      |             - |           - |   38.8 (53.1) |   3.4 (8.6) |
| 100,000 | 1,000 changes |             - |           - |   44.3 (53.6) | 32.1 (47.6) |
| 100,000 | search        |             - |           - |    9.3 (13.9) |  97.6 (109) |

`-` is not measured: `component` has no search, and was not run at 100,000 rows after taking seconds at 10,000.

One change took 1 ms where the first-party view took 45 (1,000 rows), and 1.3 ms where it took 520 (10,000 rows). But
**search is faster in the frame at every size**, because it prepares the text while it opens. The list prepares it at
the first letter: 98 ms at 100,000 rows, on the page's own thread. The list also opens there, for up to 256 ms at
100,000 rows. At 100 rows every side but `realm` feels instant, and the app's own docs plan for about fifty runs, so
speed alone is no reason to switch.

A frame could ship this same engine and match its updates. What it could not match is in the next table.

|                                         | component                            | realm                              | frame                                                              | live                      |
| --------------------------------------- | ------------------------------------ | ---------------------------------- | ------------------------------------------------------------------ | ------------------------- |
| What the author ships                   | a change to the app                  | 2.3 KB of TSX                      | 225 KB of JavaScript, most of it the React the design would supply | 2.4 KB of JSON            |
| An outside plugin may use it            | no                                   | not connected                      | not built                                                          | yes, once a host draws it |
| The author's code loops forever         | the page hangs (not run)             | stalls the page 146 ms, then stops | the view stays dead, the page is fine                              | there is no code          |
| At its shipped bounds                   | -                                    | 600 rows draw nothing              | -                                                                  | 100,000 rows draw         |
| 1,000 rows, focus on one, 100 snapshots | the row leaves the screen at the 5th | -                                  | -                                                                  | the row does not move     |
| Elements for 10,000 rows                | 119,493                              | 40 rows only                       | windowed                                                           | 301                       |

Adverse conditions:

- CPU slowed 4 times, 10,000 rows. Chrome slows the frame's process less: a busy loop took 5 times as long in the page
  and 2 times in the frame. So `frame` looks better here than it would be.

  |   Rows | Task          |       frame |        live |
  | -----: | ------------- | ----------: | ----------: |
  | 10,000 | open          |   446 (590) |   323 (359) |
  | 10,000 | 1 change      | 16.2 (26.9) |  6.0 (11.9) |
  | 10,000 | 1,000 changes | 32.9 (44.5) |  48.9 (110) |
  | 10,000 | search        |  8.3 (11.4) | 65.9 (98.7) |

- The heaviest list the loader and the check admit (16 columns, 5 failing templates each, 8 sums, 8 searched fields)
  over 10,000 rows: one change takes 12.7 ms, 21 ms at worst.
- 1,000,000 rows, engine only, in Node: one change 16 ms, but loading 2.1 s and sorting by text 2.4 s. Not usable.
- The host needs 13 KB more JavaScript (gzipped) for all lists together.

## Run it

Node 26.15.1 or newer, a checkout of the base with its dependencies installed, and Chrome or Playwright's browser.

```sh
export SMITHERS_BASE=/path/to/smithers   # read only; every bundle is built in memory
export CHROME=/usr/bin/google-chrome     # leave unset to use Playwright's own

npm test                                 # 18 tests: engine, check, and the originals
npm run test:browser                     # 7 tests in Chrome beside the first-party Fleet
npm run test:faults                      # breaks 7 lines, one at a time, in memory; each must fail the suite
npm run bench -- --rows 1000,10000 --rounds 5
npm run bench -- --rows 10000 --arms frame,live --slow 4
npm run bench:engine
npm run bench:adverse
npm run demo -- --out /tmp/demo.html     # one file: 100,000 runs, five changing every second
```

## What the tests hold

- The engine answers as `test/oracle.ts` does, which recomputes everything, over 80 seeded sessions of changes,
  searches, filters, sorts, groups and folds, with repeated keys, reordered snapshots and lists that empty.
- Over 2,000 runs and 25 changes, every cell, tone and count but one named under Limitations equals the original
  `runsOf`, `summaryOf` and `formatRelativeTime`. In Chrome, every row of 600 equals the first-party view's, before and
  after 60 changes.
- Refused programs: misspelled fields, impossible values, unreadable formats, sums that would drift, too many columns.
  Every program out of 24,000 mutated ones that the check admits also draws.
- The first and last of 100,000 and 500,000 rows are reached by keyboard. The focused row moves at most 1 px on screen
  over 200 snapshots, and when it leaves, the focus goes to the row that took its place.

## Limitations

- It draws lists only. Of the app's 18 first-party views, none is a list and nothing else. It fits the main table of 4
  (`fleet/runs`, `fleet/global`, `bugs/inbox`, `factory/agents`), and 3 more (`factory/failures`, `factory/commits`,
  `factory/media`) if their query served rows in place of one document. The other 11 need another renderer.
- No joins, no condition on time, no expanding rows, no links or buttons inside a cell. So the ported Fleet has no
  "failed today" count and no machines, and a run queued again after a claim counts its time from the claim, where the
  original counts from the queueing.
- `sum` takes integer fields only. The app declares token counts as `number`, so they cannot be summed yet.
- Equal rows are ordered by key in code units; the original uses the locale. The host's own words ("Search", "No
  groups") are English.
- It is not connected to the app. It runs in a bench page, through the package's own `Load`, `Bind` and `When`.
- Checked in one browser, headless, and in Chrome's accessibility tree. Nobody has used it with a screen reader.
- `frame` is this experiment's stand-in for a design. The real one may be slower, or better.

## Decision: EXPERIMENT

Let `blocks` hold a `list`, checked and drawn by the host, for plugins from outside. Keep `component` for what ships in
the app, and still build the framed app for everything that is not a list. The gain is that such a plugin can exist at
all, from 2.4 KB of JSON; speed is the smaller part.

Go back to STAY, and build only the framed app, if any of these holds once the list is connected to the real app:

- At 10,000 rows, one change takes more than 16 ms at p95, or the first search letter more than 50 ms. Now: 4.5 and 33.
- Fewer than 5 of the next 10 screens people ask for from outside the app can be written as a list. Now: 4 of 18
  first-party views have a main table that can, and none is only that.
- A framed app opens 1,000 rows in less than 1.5 times the list's time. Now: 3.0 times (176 ms against 58).

Move to SWITCH, and port the first-party tables too, if all three hold the other way and a screen reader user can find,
sort and open a run without help.
