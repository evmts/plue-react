---
"@smthrs/effect-tanstack-db": minor
---

`Outbox.layer` takes `withdrawBeforeFirstSend`, the mutations whose writes `withdraw` and `handoff` take back only before
their first send. After it they fail with the new `NotWithdrawn` reason `attempted`, so a write the server applied while
its answer was lost is sent again under its key instead of edited into a second one. Off by default.
