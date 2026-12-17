---
"@smthrs/build-cli": patch
"@smthrs/targets": patch
"smithers-ci": patch
---

Track environment reads in JavaScript and TypeScript per step. Declare names the analyzer cannot infer with `SMITHERS_CI_ENV_INPUTS` in an imported step, or `inheritEnv` on a native target. An undeclared read of a dynamically constructed name can still hide a change.
