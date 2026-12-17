---
"@smthrs/build-cli": patch
"@smthrs/targets": patch
"smithers-ci": patch
---

Track environment reads in JavaScript and TypeScript per step. Declare names the analyzer cannot infer with `SMITHERS_CI_ENV_INPUTS` in an imported step, or `inheritEnv` on a native target. An undeclared read of a dynamically constructed name can still hide a change.

Smithers now recognizes direct nested reads such as `const { env: { GITHUB_RUN_ATTEMPT } } = process`. On upgrade, tests that declare `given.env` or `observe.env` will rebuild their cache entries once. This prevents an older result from hiding a failure when a variable changes or becomes unset.

Finish any background benchmarks before upgrading Smithers CI. A saved run records the worker code it started with. If that code changes, start a new benchmark with `smithers-ci bench --background` instead of resuming the old run.
