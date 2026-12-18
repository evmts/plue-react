# Remote Cache Circuit Breaker & Shared Operation Group Formal Specification (Lean 4)

Formalizes the remote cache resilience and in-flight coalescing state machines in:

1. **`RemoteCircuit.lean`** (`packages/smithers/build/build-cli/src/internal/RemoteCacheCircuit.ts` & `src/Cache.ts` `RemoteStore`): models `degraded` circuit breaking, `publishDenied` read-only posture, split read/write credential enforcement, `findMissingTimeoutLimit` (`3`) consecutive timeout latching + reset, cobuild `412` / `409` / `429` / `404` non-degradation, single-emission warning latches, and `hydrate` sibling cancellation.
2. **`OperationGroup.lean`** (`packages/smithers/build/build-cli/src/internal/RemoteCacheTransport.ts` `createSharedOperationGroup`): models shared in-flight entry lifetime, ref-counted waiters, patient-waiter isolation when one caller cancels/times out, post-settlement detach immunity, and orphan abort tracking.

## Architectural Fix Caught While Formalizing

- **`hydrate()` sibling abort skipped under degrade (`Cache.ts:2091`)**: When `download()` hit a degrade-triggering error (`500`, `401`, truncated/corrupt CAS payload), it called `this.degrade("GET", ...)` _before_ returning `{ ok: false, bytes: 0 }`. `hydrate()` then checked `if (!this.degraded && abortReason === undefined)`, which evaluated to `false`, failing to call `hydrationController.abort(...)` or await `cancelledWrites` for sibling in-flight downloads of the same restore. Removing the spurious `!this.degraded` condition ensures sibling downloads and CAS blob writes abort cleanly on any `hydrate` failure.

## Verification

With Lean 4.32.0 installed:

```bash
cd packages/smithers/build/build-cli/spec/lean/remote_cache
lake build
node check.mjs
```

`check.mjs` compiles every module with `-DwarningAsError=true`, rejects any `sorry`, `admit`, `axiom`, or `native_decide`, audits every theorem with `#print axioms`, and verifies the SHA-256 reference vector fixture at `packages/smithers/build/build-cli/test/fixtures/remote_cache.json`.

To regenerate the fixture after an intentional spec change:

```bash
node packages/smithers/build/build-cli/spec/lean/remote_cache/check.mjs --write
```

| Model          | Verified safety properties                                                                                                                                                                                                                                                                                            |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RemoteCircuit  | Irreversible `degraded` & `publishDenied` latching, write `401`/`403` preserves reads (`canRead = true`), `404`/`429`/`409` and cobuild `412` never degrade, `findMissing` timeouts `< 3` when healthy (and 3rd trips circuit), single-emission warnings, unconditional `hydrate` sibling cancellation under degrade. |
| OperationGroup | Active entry iff `waiters >= 1` and `!aborted` and `!settled`, patient waiter never aborted by sibling detach (`waiters >= 2`), last waiter detach sets `aborted = true` + increments `detachedCount`, settled detach never aborts, pre-aborted/expired join never spawns entry.                                      |
