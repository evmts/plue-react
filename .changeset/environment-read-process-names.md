---
"@smthrs/build-cli": patch
"smithers-ci": patch
---

Stop reusing a passing result after a runner variable changes when a file reads that variable through another name for `process`. Smithers now follows `process` when it is destructured from `globalThis`, and through every import form of `node:process`, including `default`. A module that re-exports `env` from `node:process` counts as reading every variable given to the step.

Reads through Node's older `global`, such as `global.process.env.GITHUB_SHA`, count when they name the variable. Tools that only probe `global.process` for terminal support keep their cached steps. Passing `globalThis` to a helper or re-exporting `process` itself can still hide a read. Declare those names with `SMITHERS_CI_ENV_INPUTS` in an imported step, or `inheritEnv` on a native target.
