---
title: "How much of your CI did your agent just run?"
description: "Replay ten commits with Smithers CI to see which checks you can reuse. Try it locally without signup or request a Smithers Cloud private alpha invite."
---

Your agent fixes a rounding bug in the cart. It runs the tests, pushes the
change, then waits while GitHub runs them again. On the next push, you fix a
typo in the test name. How much of that work needs to happen a third time?

Smithers CI starts with the inputs to each check. A change to the cart can
affect checkout tests even if you never touched the checkout code. A profile
test that reads none of those files may be able to reuse its last pass.
Change a shared compiler setting and all three might need to run again.

You can [try the local benchmark](/docs/getting-started/quickstart) right now
without signup or a workflow change. Smithers CI supports TypeScript projects only.
[Smithers Cloud](#when-the-next-run-is-on-another-machine) is a separate, invite-only private alpha.

## Try it on ten commits

Start in a trusted TypeScript repository on Linux with working bubblewrap,
Git, Node.js 26.4 or newer and your project’s tools. On macOS or Windows, use
a Linux VM. You need 11 first-parent commits. The first warms the cache and
the next 10 are measured.

Keep the CLI pinned. First check which jobs it can run.

```sh
npx --yes smithers-ci@1.0.0-rc.23 inventory
```

If a check needs secrets or hosted services, leave it in its original CI
environment. For supported jobs, follow the [setup guide](/docs/getting-started/quickstart#run-it)
and run the comparison.

```sh
npx --yes smithers-ci@1.0.0-rc.23 --commits 10
```

Smithers replays your commands in temporary copies, with and without reuse.
Start with coverage. Did the slow job actually run? Do the results agree?
Two failures still count as a match. Ignore any speedup from a partial run,
a missing warmup, unverified or differing tool versions, or disagreeing results.

## Look for the checks worth reusing

In a [separate WhatsABI experiment](/docs/about/benchmarks), we compared a
clean TypeScript build and offline Vitest run with a worker warmed on each
change’s parent. Across 15 pairs on five pull requests, the clean runs took
12.56× as long in total. That excludes startup, warmup and online tests.
Recording a short check can cost more than running it again.

Find one slow check that repeats across your commits. Look at when it reran
and why. Keep the original check required while you compare.

## When the next run is on another machine

The local benchmark measures reuse on your machine. With Smithers Cloud,
we’re testing whether we can reduce repeated work across coding agents and
GitHub. If two agents touch different features, could they share the result
of the same unchanged build?

Smithers Cloud is an invite-only private alpha. Savings aren’t guaranteed.
[Request an invite](/invite) with just your email. We review requests
individually. A request doesn’t grant access.
