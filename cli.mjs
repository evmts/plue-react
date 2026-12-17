#!/usr/bin/env bun
const [action, ...args] = process.argv.slice(2);
if (action === "--help" || !action) {
  console.log(`smithers-bun <command> [options]   ·   smithers.bun.json

  init [--write] [--generic]   Preview or create config and ignore local cache
  --pin=<package>           Add the pinned preview and update bun.lock during init
  optimize                  Compare fresh and warm runs in a trusted disposable checkout
  --test-edit=<file>        Probe a tracked test, intentional failure and recovery
  --source-edit=<file>      Probe a tracked implementation file in a scratch copy
  --shared-edit=<file>      Probe a tracked shared dependency in a scratch copy
  --profile=<name>          Save check or CI timings under .smithers-cache
  build | lint | check      Run workspace scripts and verify cached outputs
  affected                  Check the workspace and run affected Bun tests
  test-files                Run the configured Bun suite in isolation
  ci [--incremental]        Check the entire graph and run configured checks
  test | dev | doc | doc:documenter   Run package scripts
  syntax [base]             Parse changed JS and TS before building

  --filter=<package>...     Include prerequisites
  --base=HEAD --explain     Explain affected tests
  --dry-run                 Print the plan without running it
  --force                   Ignore build and offline check results
  --jobs=N                  Limit concurrency
  --shard=1/3               Select one of three test partitions

Only --incremental enables explicitly configured offline reuse and CI compilers.`);
} else if (action === "optimize") {
  const { optimize } = await import("./optimize.mjs");
  await optimize(args);
} else if (action === "init") {
  const { init } = await import("./init.mjs");
  await init(args);
} else if (action === "syntax") {
  const { syntaxCheck, changes } = await import("./impact.mjs");
  syntaxCheck(changes(args[0] ?? "HEAD"));
} else if (action === "affected" || action === "test-files") {
  process.argv.splice(2, 1, ...(action === "affected" ? ["--affected"] : []));
  await import("./web-tests.mjs");
} else {
  await import("./run.mjs");
}
