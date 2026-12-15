# Smithers CI for coding agents

An agent can fix a failing test as soon as it knows which test broke. Why wait for the rest of the build?

Smithers CI reuses work when its inputs haven't changed. You can measure the difference on your own commits before changing a workflow.

## Try it on three commits

Use a trusted repository on Linux with working bubblewrap, Git, Node.js 22.19 or newer and your project's tools. On macOS or Windows, run the comparison in a Linux VM. Check the [setup instructions](https://ci.smithers.sh/docs/getting-started/quickstart) first. If a job needs secrets or hosted services, compare it in its original CI environment.

```sh
npx --yes smithers-ci@1.0.0-rc.23 --commits 3
```

This published version replays your existing commands in temporary copies, once as usual and once with caching. Your checkout stays unchanged. Check which jobs ran, which were left out and whether the results agree. A matching pair of failures is still a failure. If normal mode disagrees with the baseline, Smithers withholds the speedup and exits with an error.

## Where the time goes

Across four Commander.js commits, Smithers reused 18 of 25 steps. The replay took 4 minutes 10 seconds instead of 7 minutes 14 seconds. That's 42% less time, with zero observed mismatches. On Click's short Python checks, recording took more time than reuse saved.

A different experiment measured the next edit in an already running development session. Across five WhatsABI pull requests, warm TypeScript builds and offline tests averaged 230 ms against 2,883 ms clean. That 12.56× result excludes setup, warmup and online tests. See the [measurements and limits](https://ci.smithers.sh/docs/about/benchmarks).

## Get the first failure sooner

The [predictive preview](https://ci.smithers.sh/docs/predictive-ci) in the source tree uses changed files, dependencies and recent failures to decide which ready checks should run first. The agent gets the failing check and a retry command while the remaining checks finish. Every required check still needs a result.

The pinned replay command above measures caching. To try prioritization, use a Smithers workspace and a build that lists `predict` in its help. Keep the original checks running while you compare.
