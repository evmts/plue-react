# Cloud Sessions & Hosted Fencing Formal Specification (Lean 4)

Formalizes two coupled lifecycles in `apps/sh/worker/`:

1. **`SessionLifecycle.lean`** (`apps/sh/worker/cloud/Cloud.ts`): couples reservation phase (`absent` / `pending` / `running` / `closing` / `closed`), Postgres wallet hold/settlement state, Hub sandbox fork/live/stopped status, in-flight boot serialization, and alarm sweep reconciliation.
2. **`HostedFencing.lean`** (`apps/sh/worker/HostedStop.ts` and `apps/sh/worker/HubCore.ts`): models durable start-generation wake fencing, `settleHostedLiveStart`, `requireSettledHostedAbsence`, immutable `bindHostedStop` stop identity, checkpoint snapshot image-drift refusal, and HubCore sandbox write-fence (`ready` → `stopping` → `stopped` / `recovery-required`).

## Architectural Fixes Caught While Formalizing

1. **Closed-state resurrection**: `Cloud.ts` `route()` kept an in-memory copy of `r` (`phase: "pending"`) across `yield* bill(r, null)` and called `closing(r)` on transient error (`503`), overwriting `"closed"` (if reaped concurrently) back to `"closing"` with a re-armed `due`.
2. **Orphaned live sandbox with voided billing**: `boot` yielded across `hub.forkSandbox` + `prepare` with no boot-flight guard (`booting` set). A concurrent sweep running before `forkSandbox` completed saw `SandboxNotFoundError`, settled `used = 0`, moved `phase` to `"closed"`, and then post-boot `reconcile(id)` exited early on `r.phase === "closed"`, stranding an active unbilled sandbox.
3. **Hold leak on stale `"pending"` 409**: when `bill(r, null)` returned `200` after `stopped(id)` moved the row out of `"pending"`, `route()` returned `409` without running `reconcile(id)`.
4. **Unserialized concurrent `reconcile(id)`**: overlapping `sweep()` and post-boot cleanup lacked per-reservation serialization and could fail to reap when `giftExpires` elapsed mid-boot.

## Verification

With Lean 4.32.0 installed:

```bash
cd apps/sh/spec/lean/cloud_sessions
lake build
node check.mjs
```

`check.mjs` compiles every module with `-DwarningAsError=true`, rejects `sorry`, `admit`, `axiom`, and `native_decide`, audits every theorem with `#print axioms`, and verifies the SHA-256 fixture at `apps/sh/test/fixtures/cloud_sessions.json`.

To regenerate the fixture after an intentional spec change:

```bash
node apps/sh/spec/lean/cloud_sessions/check.mjs --write
```

| Model | Verified safety properties |
| --- | --- |
| SessionLifecycle | Terminal `closed` absorption (no resurrection or double settlement), zero leaked wallet holds/sandboxes/alarms once `closed`, sponsored leases never bill owner wallets, `booting` defers premature sweep closure, `billedUsed <= duration`, crash-recovery convergence to `closed`. |
| HostedFencing | Monotone generation numbering (`wakeStart` / `settleLive`), unsettled pending start blocks absent-compute stop and re-wake, snapshot image drift never sends `SIGTERM`, `computeAbsent` never overwrites `stopped`, immutable `hubStopOp`, terminal Hub write-fence blocks commits/leases/changesets. |
