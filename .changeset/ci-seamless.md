---
"smithers-ci": minor
"@smthrs/cli": minor
"@smthrs/build-cli": minor
---

Preview a GitHub workflow with `smithers-ci setup --check`, or generate
a distributed Smithers workflow with `setup --hosted`. Report verification
to one PR comment and a GitHub Check. Run `smithers-ci reproduce` to retry
a local failure without cache. Signed-in local checks can reuse eligible
results across machines independently of the protected verification cache.

Build integrations can supply separate read and write credentials and
inspect optional peer cache counters in execution summaries.
