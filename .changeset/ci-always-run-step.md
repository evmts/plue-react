---
"smithers-ci": patch
---

Set `SMITHERS_CI_CACHE: "false"` in an imported GitHub Actions step's `env` to run it every time. Use this for checks that depend on metadata Git leaves out, such as modification times.
