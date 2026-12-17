---
title: "Smithers CI for TypeScript projects"
description: "Compare the last ten commits of your project with and without caching, before changing any workflow."
---

Smithers CI supports TypeScript projects only. When you edit one test, how
much time does your CI spend rebuilding packages that haven’t changed?

You can measure the difference on your own commits before changing a workflow.
If you mostly wait for the first failure, you can also
[change which checks run first](#get-the-first-failure-sooner).

## Try it on ten commits

Keep the version pin. Ignore any speedup printed for a partial run.

Use a trusted repository on Linux with working bubblewrap, Git, Node.js 26.4 or newer and your project's tools. On macOS or Windows, run the comparison in a Linux VM. Check the [setup instructions](https://ci.smithers.sh/docs/getting-started/quickstart) first. If a job needs secrets or hosted services, compare it in its original CI environment.

```sh
npx --yes smithers-ci@1.0.0-rc.23 --commits 10
```

A full comparison needs 11 first-parent commits. Smithers uses the oldest of these for warmup and measures the next ten.

This published version replays your existing commands in temporary copies, once as usual and once with caching. Your checkout stays unchanged. Check which jobs ran, which were left out and whether the results agree. A matching pair of failures is still a failure. If normal mode disagrees with the baseline, Smithers withholds the speedup and exits with an error.

## Where the time goes

Across five WhatsABI pull requests, a clean TypeScript build and offline Vitest
run averaged 2,883 ms. A worker warmed on each change’s parent averaged 230 ms.
That 12.56× result excludes startup, warmup and online tests. Short checks can
take longer when recording costs more than reuse saves.
See the [measurements and limits](https://ci.smithers.sh/docs/about/benchmarks).

## A team that tuned its own CI

The [TinyCloud SDK experiment](https://ci.smithers.sh/docs/about/benchmarks#tinycloud-sdk)
compared 100 merges. With warm caches, the mean check time fell from 196.1
seconds to 37.4 seconds. The SDK team changed the runner architecture,
compiler settings and test parallelism along with caching. The ten-commit
command above measures caching on your machine.

## Get the first failure sooner

[Predictive CI](https://ci.smithers.sh/docs/predictive-ci) uses changed files, dependencies and recent failures to decide which ready checks should run first. The agent gets the failing check and a retry command while the remaining checks finish. Every required check still needs a result.

The pinned replay command above measures caching. To try prioritization, use a Smithers workspace and a build that lists `predict` in its help. Keep the original checks running while you compare.
