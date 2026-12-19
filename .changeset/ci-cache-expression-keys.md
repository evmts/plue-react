---
"smithers-ci": patch
---

Smithers CI can now restore and save GitHub Actions caches whose keys reference a literal value under a hyphenated step variable such as `env.cache-name`. The generated cache steps resolve that name without passing it to the shell as an environment variable.
