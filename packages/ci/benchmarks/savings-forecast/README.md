# Can we forecast reuse on a repository we have not studied?

**Pilot result, December 25, 2026: every preset threshold passed, by a thin margin.** The forecast covers static
test-file reuse. It does not cover CI minutes or money.

| Check                                        |  Needed | Result |
| -------------------------------------------- | ------: | -----: |
| Held-out repositories inside their 80% range | 13 / 18 |     15 |
| Median error below the pooled average's      |     20% |  22.9% |
| Sealed forecasts inside their 80% range      |   2 / 3 |      3 |

Do not quote this as a savings claim yet:

- **The error reduction is uncertain.** Resampling the 18 repositories (20,000 draws, after the fact) gives an 80%
  interval from -18% to 43%. It reaches 20% in about half the draws.
- **The ranges are wide.** The median range spans 54 points. The pooled average also covers 15 of 18 and 3 of 3, with
  a 69-point range. The features narrow the range, and coverage alone does not separate the two.
- **Looking at a repository's own recent commits works better on the 18.** Reuse over the previous 30 commits misses by
  a median of 8.7 points, against 14.6 for the forecast and 18.9 for the average. Prefer it when history is available.
  On the three sealed repositories it missed by 25, 8 and 15 points.

## Sealed forecasts

We wrote the forecasts, printed their SHA-256
(`79cf0d2c6b179ae88b7b8ffb74bb6e40033b1e546d1b479726adf8ab3128d153`), then measured the outcomes.

| Repository    | Forecast |  80% range | Measured | Weighted by test time |
| ------------- | -------: | ---------: | -------: | --------------------: |
| mswjs/msw     |    15.7% |  0% to 45% |    19.6% |                 16.8% |
| remeda/remeda |    50.4% | 21% to 78% |    37.4% |                 28.6% |
| h3js/h3       |    30.3% |  2% to 55% |    15.0% |                 16.0% |

The last column weights each test file by its time in one local Vitest run at the pinned commit. It uses only the files
that ran: 227 of 327 in msw (unit and node projects), 337 of 339 in remeda and 78 of 80 in h3.

## What is measured

The outcome is the share of test files whose inputs did not change since the parent commit, averaged over 30
first-parent commits. A test's inputs are its import closure, the manifests and tool configuration of every package it
reaches, data files and fixtures in its own package, and the root lockfile and configuration. An import that cannot be
resolved counts as the whole package. No repository code runs.

The forecast uses three features from the 30 commits before that window: how many tests a typical source file reaches,
how often a commit touches a root input, and the median number of files a commit changes. [protocol.json](protocol.json)
fixes the window, features, model, ranges and thresholds. Its digest is in every measurement.

The 18 repositories are the [predictive CI corpus](../README.md), at the revisions its manifest pins. Smithers is
measured at `3427aefe8ae8d92d41dc270614951eb0eecc1b1d` instead. The archived compute reduction could not serve as the
outcome: it is zero to within 0.3% in 14 of the 18.

## Is static reuse believable?

[vitest-check.mjs](vitest-check.mjs) asked Vitest which tests relate to 18 source files in the three sealed
repositories. Vitest named 347 tests. None that we count was wrongly marked reusable. Two were remeda
`*.test-prop.ts` files, which the naming rule does not count as tests. The static graph is often far wider than
Vitest's, most of all in msw, where tests import the built package. It understates reuse there.

## Limits

- Nothing was replayed with Smithers CI. The sandbox had no `bubblewrap`, so recorded reads, cache hits, recording
  overhead, coverage of CI jobs and retries are all unmeasured. Reliable coverage and retry accounting still has to come
  first.
- Reuse is measured against the parent commit only. A shared cache could also hit older results.
- A test that reads files outside its package without importing them can be wrongly counted as reusable.
- The TypeScript repository is now the Go compiler. Its compiler cases count as tests that depend on all the Go source.
- Before any outcome existed, checks on the earlier window led to four instrument fixes: the TypeScript layout,
  vendored copies in T3 Code, changes behind a whole-package dependency, and speed. The protocol did not change.
- We picked the sealed repositories, and only three. An independent list would be stronger evidence.
- Two h3 tests, three msw tests and one remeda file failed locally (URL escaping on Node 22, a missing browser and a
  missing build). Their times are included.

## Reproduce

The scores need no network. The test suite rebuilds the sealed file and the scores from
[results/measurements.jsonl](results/measurements.jsonl) and compares them byte for byte.

```sh
node --test packages/ci/benchmarks/savings-forecast/forecast.test.mjs
```

To measure a repository, fetch 62 commits into a bare clone and run both parts. Commits in the scored window are never
read for features.

```sh
git init --bare msw.git
git -C msw.git fetch --depth 62 https://github.com/mswjs/msw.git e78b1ea0ae9bd9470b8ab859b5d50158fececb7b
node packages/ci/benchmarks/savings-forecast/run.mjs measure --part features --repo mswjs/msw \
  --commit e78b1ea0ae9bd9470b8ab859b5d50158fececb7b --directory msw.git --out msw.features.json
```

Use `--part outcome` for the scored window, and add `--jj /path/to/jj` for a jj clone. `run.mjs` lists the `study`,
`seal` and `score` commands. `seal` refuses to run once a sealed repository has an outcome, and `score` refuses a file
that does not match the digest.

## Next

Replay the three sealed repositories with Smithers CI on Linux with `bubblewrap`, and compare recorded reuse and total
time with the sealed ranges. Stop if fewer than two land in range.
