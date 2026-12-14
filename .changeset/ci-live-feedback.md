---
"smithers-ci": minor
---

Fast mode uses recent failures and check durations to order ready targets.
Live checks report the first recognized failure on stderr while verification
continues. The final JSON report includes `stale` and optional
`firstFailureMs`. A changed checkout exits 2 and leaves PR feedback alone.

MCP clients can discover available operations with `capabilities`.
A permitted `bench` call now starts a saved run by default. Pass
`background: false` to wait for a foreground result as before.
Concurrent resumes share one worker lease. A damaged run no longer
hides other reports, and a completed run stays tied to its original commit.

Live checks, saved-run control, local workspace commands and MCP now use
VibeLang Effect services. Saved runs use local checkpoints without the
Smithers durable execution plugin. The promise-based check entry point and
synchronous workspace methods remain available.
