---
"@smthrs/build-cli": minor
---

Add opt-in coordinator-driven dynamic work sharing (`--workers <n>`) for
`ci --remote <pool>`, keeping the existing static `Shards.split` behavior
unchanged when `--workers` is omitted.

When `--workers <n>` is passed (validated strictly within `1..machines`), the
coordinator starts up to `min(n, roots)` persistent sessions over existing
command or HTTP sandbox providers, unpacks the workspace tree and runs `setup`
once per worker session, and dynamically dispatches longest-estimated batches
as workers become idle while `--jobs` independently controls target concurrency
inside each worker. Each worker executes every claimed root's dependencies
locally (sharing across workers only through existing remote cache support),
isolates exclusive roots in singleton batches after ready ordinary work drains,
retries lost sessions/batches once through the flow engine, supports
`--fail-fast` and cancellation cleanup, and merges deterministic reports in
local plan order.
