---
title: "Smithers CI for coding agents"
description: "Compare the last three commits of your project with and without caching, before changing any workflow."
---

On four Commander.js commits, 18 of 25 CI steps could reuse a passing
result. That cut the total wait from 7 minutes 14 seconds to 4 minutes
10 seconds. Would it help on your project?

You can measure the difference on your own commits before changing a workflow.
If you mostly wait for the first failure, you can also
[change which checks run first](#get-the-first-failure-sooner).

## Try it on three commits

Use a trusted repository on Linux with working bubblewrap, Git, Node.js 26.4 or newer and your project's tools. On macOS or Windows, run the comparison in a Linux VM. Check the [setup instructions](https://ci.smithers.sh/docs/getting-started/quickstart) first. If a job needs secrets or hosted services, compare it in its original CI environment.

```sh
npx --yes smithers-ci@1.0.0-rc.23 --commits 3
```

This published version replays your existing commands in temporary copies, once as usual and once with caching. Your checkout stays unchanged. Check which jobs ran, which were left out and whether the results agree. A matching pair of failures is still a failure. If normal mode disagrees with the baseline, Smithers withholds the speedup and exits with an error.

## Where the time goes

The Commander.js replay took 42% less time. We saw no disagreements between
the two runs. On Click's short Python checks, recording took more time than
reuse saved. Look at your slowest steps first. How often do their inputs change?

A different experiment measured the next edit in an already running development session. Across five WhatsABI pull requests, warm TypeScript builds and offline tests averaged 230 ms against 2,883 ms clean. That 12.56× result excludes setup, warmup and online tests. See the [measurements and limits](https://ci.smithers.sh/docs/about/benchmarks).

## A team that tuned its own CI

The [TinyCloud JavaScript SDK experiment](https://ci.smithers.sh/docs/about/benchmarks#tinycloud-javascript-sdk)
compared 100 merges. With warm caches, the mean check time fell from 196.1
seconds to 37.4 seconds. The SDK team changed the runner architecture,
compiler settings and test parallelism along with caching. The three-commit
command above measures caching on your machine.

## Get the first failure sooner

The [predictive preview](https://ci.smithers.sh/docs/predictive-ci) in the source tree uses changed files, dependencies and recent failures to decide which ready checks should run first. The agent gets the failing check and a retry command while the remaining checks finish. Every required check still needs a result.

The pinned replay command above measures caching. To try prioritization, use a Smithers workspace and a build that lists `predict` in its help. Keep the original checks running while you compare.
