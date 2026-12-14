---
"smithers-ci": minor
"@smthrs/build-cli": minor
"@smthrs/targets": patch
"@smthrs/platform-node": patch
---

Benchmark three commits locally with `smithers-ci bench`, save a background
run, or run affected workspace checks with `check --fast`. Fast mode orders
ready targets by recent failures while preserving dependencies and exclusive
execution. Existing callers can omit the optional scheduler priority map.
Replay reports accept optional elapsed time and paired timing statistics.
The package exports `check` and `Worktree`. The local code mode MCP server
starts read-only. GitHub reporting and configured worker pools are opt-in.

On macOS, local replay confines work offline and uses a short private socket
path. The process inventory now handles a synchronous host refusal the same
way as an asynchronous failure.
