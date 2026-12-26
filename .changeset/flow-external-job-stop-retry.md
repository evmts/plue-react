---
"@smthrs/flow": minor
---

A job's stop is never acknowledged unrecorded. `ExternalJob`'s `Operations.cancel` and `Operations.abandon` may now
fail with the adapter's error, and the step's cancel is an action the engine retries as it retries `start`; only the
rollback of an interrupted run, which has no step to retry in, asks once and logs a failure by operation and key.

Hosts that resolve flows by tag should register `ExternalJob.make(...).hostFlows`.
If you used `.flows` for registration, switch to `.hostFlows`. It includes the job
and its launch, observe and stop continuations. The `.flows` property holds metadata.
