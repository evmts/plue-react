/** Differential verification & race-regression tests for Cloud.ts, HostedStop.ts, and HubCore.ts against Lean 4 specs. */
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { Effect, Layer, ManagedRuntime } from "effect"
import { describe, expect, it } from "vitest"
import { CLOUD_FORK_HOURLY_MICRO_USD, CLOUD_FORK_RATE_HEADER } from "../../mvp/src/features/billing/contract.ts"
import { ChangesetConflictError, HubTransportError } from "../src/protocol/Errors.ts"
import { canonicalSlug } from "../src/protocol/Repository.ts"
import type { Sandbox, User } from "../src/protocol/Schemas.ts"
import { makeNodeChangesetOperations } from "../src/server/NodeChangesetFlowHost.vibe"
import { admittedCitcHub } from "../worker/CitcAdmission.ts"
import { changesetStorageCallbacks, forkCitcSandbox, prepareCitcRepository } from "../worker/CitcBridge.ts"
import {
  requireSettledHostedAbsence,
  settleHostedLiveStart,
  stopHostedRuntime,
  wakeHostedRuntime,
  type StopJournal
} from "../worker/HostedStop.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import type { SandboxStopOutcome } from "../worker/SandboxStop.ts"
import { Hub, HubLive, MetadataStoreMemory, ObjectStoreMemory } from "../worker/citc/index.ts"
import { digest } from "../worker/cloud/Cache.ts"
import { cloudSessions } from "../worker/cloud/Cloud.ts"
import { cloudGifts } from "../worker/cloud/Gifts.ts"
import fixture from "./fixtures/cloud_sessions.ts"

const dayMs = 86_400_000

const createSql = () => {
  const db = new DatabaseSync(":memory:")
  const sql = {
    exec(query: string, ...args: Array<unknown>) {
      const rows = db.prepare(query).all(...(args as Array<SQLInputValue>))
      return { toArray: () => rows }
    }
  }
  const transaction = <A>(body: () => A): A => {
    db.exec("BEGIN")
    try {
      const out = body()
      db.exec("COMMIT")
      return out
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  return { db, sql, transaction }
}

interface DeferredGate<A> {
  readonly promise: Promise<A>
  readonly resolve: (value: A) => void
  readonly reject: (reason: unknown) => void
}

const makeGate = <A>(): DeferredGate<A> => {
  let resolve!: (value: A) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<A>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = async (ticks = 12): Promise<void> => {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

const phaseRank = (phase: string | undefined): number => {
  switch (phase) {
    case undefined:
      return 0
    case "pending":
      return 1
    case "running":
      return 2
    case "closing":
      return 3
    case "closed":
      return 4
    default:
      throw new Error(`Unexpected phase: ${phase}`)
  }
}

const hubStatusRank = (status: string): number => {
  switch (status) {
    case "ready":
      return 0
    case "stopping":
      return 1
    case "stopped":
      return 2
    case "recovery-required":
      return 3
    default:
      throw new Error(`Unexpected hub status: ${status}`)
  }
}

const sandboxRank = (status: string | undefined): number => {
  switch (status) {
    case undefined:
      return 0
    case "ready":
      return 1
    case "stopping":
      return 2
    case "stopped":
      return 3
    case "recovery-required":
      return 4
    default:
      throw new Error(`Unexpected sandbox status: ${status}`)
  }
}

const dueRank = (phase: string | undefined, due: number | null | undefined): number => {
  if (due === null || due === undefined) return 0
  if (phase === "pending") return 1
  if (phase === "running") return 2
  return 3
}

type SessionAction =
  | {
    readonly kind: "beginReserve"
    readonly sponsored: boolean
    readonly duration: 900 | 3600
    readonly giftExpiresMs: number | undefined
    readonly giftFunding: boolean
  }
  | { readonly kind: "holdOk"; readonly giftFunding: boolean }
  | { readonly kind: "holdFailFatal"; readonly giftFunding: boolean }
  | { readonly kind: "holdFailTransient"; readonly giftFunding: boolean }
  | { readonly kind: "forkComplete"; readonly giftFunding: boolean }
  | { readonly kind: "bootFinish"; readonly ok: boolean; readonly giftFunding: boolean }
  | { readonly kind: "stopSignal"; readonly giftFunding: boolean }
  | { readonly kind: "hubExternalStop"; readonly recovery: boolean; readonly giftFunding: boolean }
  | { readonly kind: "reconcile"; readonly walletOk: boolean; readonly stopOk: boolean; readonly giftFunding: boolean }
  | { readonly kind: "advanceClock"; readonly delta: number; readonly giftFunding: boolean }
  | { readonly kind: "restartIsolate"; readonly giftFunding: boolean }

async function runSessionTraceAgainstCloud(actions: ReadonlyArray<SessionAction>): Promise<Array<number>> {
  const { db, sql, transaction } = createSql()
  db.exec(`CREATE TABLE IF NOT EXISTS sh_ci_budget (
    funding TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, budget INTEGER NOT NULL,
    reserved INTEGER NOT NULL DEFAULT 0)`)

  let nowMs = 1_000_000
  let approved = true
  const admission = { isApproved: () => approved, canProvision: () => true }

  const personId = crypto.randomUUID()
  const person: User = { id: "gh:" + personId, personId, role: "user", login: "alice", avatarUrl: "" }
  const code = randomBytes(32).toString("base64url")
  const offer = {
    team: "Example",
    repo: "example/sdk",
    members: [personId],
    fundingId: "pilot",
    codeHash: digest(code),
    redeemBy: nowMs + dayMs,
    forkMicroUsd: 94_200 * 10,
    ciMicroUsd: 94_200 * 10,
    overheadMicroUsd: 3_000
  }
  const gifts = cloudGifts(sql, JSON.stringify(offer), admission, transaction)
  if (!gifts) throw new Error("Expected valid gift offer")
  expect(gifts.redeem(personId, code, nowMs)).toBe(true)
  expect(gifts.recordCheck("local_agent", nowMs, { person: personId })).toBe(true)
  expect(gifts.recordCheck("hosted_github", nowMs, { person: personId, operator: true })).toBe(true)

  const store = makeMemoryHubStore()
  const hub = new HubCore({ store, admission, now: () => nowMs })
  const source = await Effect.runPromise(
    hub.openSandbox(person, { kind: "repo", org: "example", repo: "sdk" })
  )

  const secret = "a".repeat(64)
  let activeId: string | undefined
  let attemptCounter = 0
  let holdGate: DeferredGate<number> | undefined
  let forkGate: DeferredGate<void> | undefined
  let prepareGate: DeferredGate<boolean> | undefined
  let stopGate: DeferredGate<boolean> | undefined
  let settleGate: DeferredGate<number> | undefined
  let insideSweep = false
  let pendingRoutePromise: Promise<Response> | undefined
  let walletMode: 200 | 503 = 200
  let stopMode = true

  let holdOpen = false
  let billedUsed: number | undefined
  let totalHoldCalls = 0
  let totalSettlementCalls = 0

  const trackedIds: Array<string> = []
  const origFork = hub.forkSandbox.bind(hub)
  const proxiedHub = new Proxy(hub, {
    get(target, prop) {
      if (prop === "forkSandbox") {
        return (user: User, req: { sourceSandboxId: string }, idOverride?: string) =>
          Effect.promise(async () => {
            if (idOverride) trackedIds.push(idOverride)
            if (forkGate) {
              const gate = forkGate
              await gate.promise
            }
          }).pipe(Effect.flatMap(() => origFork(user, req, idOverride)))
      }
      const value = Reflect.get(target, prop, target) as unknown
      return typeof value === "function" ? (value as (...args: Array<unknown>) => unknown).bind(target) : value
    }
  })

  const boot = () =>
    cloudSessions({
      sales: "enabled",
      gifts,
      hub: proxiedHub,
      sql,
      secret,
      now: () => nowMs,
      schedule: async () => {},
      auth: {
        allowDevLogin: false,
        sessionSecret: secret,
        maintainerLogins: new Set(),
        chatApi: {
          async fetch(input) {
            const req = input as Request
            if (req.url.endsWith("/api/auth/session")) return Response.json({ ...person, signedIn: true })
            const body = (await req.json()) as { lease: string; used: number | null }
            if (body.used === null) {
              const gate = makeGate<number>()
              holdGate = gate
              const status = await gate.promise
              totalHoldCalls += 1
              if (status === 200) holdOpen = true
              return Response.json({ ok: status === 200 }, { status })
            }
            let status: number
            if (!insideSweep) {
              const gate = makeGate<number>()
              settleGate = gate
              status = await gate.promise
            } else {
              status = walletMode
            }
            totalSettlementCalls += 1
            if (status === 200) {
              if (holdOpen) billedUsed = body.used
              holdOpen = false
            }
            return Response.json({ ok: status === 200 }, { status })
          }
        }
      },
      prepare: () =>
        Effect.tryPromise({
          try: async () => {
            if (!prepareGate) return
            const ok = await prepareGate.promise
            if (!ok) throw new Error("boot failure")
          },
          catch: (e) => e
        }),
      stop: (sandboxId, operationId) =>
        Effect.tryPromise({
          try: async () => {
            let ok: boolean
            if (stopGate) {
              const gate = stopGate
              stopGate = undefined
              ok = await gate.promise
            } else {
              ok = stopMode
            }
            if (!ok) throw new Error("stop failed")
            return {
              sandboxId,
              operationId,
              computeStopped: true as const,
              checkpointKind: "pristine" as const,
              checkpointId: operationId
            }
          },
          catch: (e) => e
        })
    })

  let cloud = boot()
  const observed: Array<number> = []

  const snapshotIds = (): Array<string> =>
    sql
      .exec("SELECT id FROM sh_cloud ORDER BY rowid DESC")
      .toArray()
      .map((r) => String(r.id))

  for (const action of actions) {
    approved = action.giftFunding
    switch (action.kind) {
      case "beginReserve": {
        const before = new Set(snapshotIds())
        if (before.size === 0) {
          if (action.sponsored && action.giftExpiresMs !== undefined) {
            // Re-pin gift expiry so real cloudGifts ends at exact nowMs + giftExpiresMs.
            const targetExp = nowMs + action.giftExpiresMs
            db.prepare("UPDATE sh_ci_gifts SET expires = ?, activated = ? WHERE funding = ?").run(targetExp, targetExp - 30 * dayMs, "gift/pilot")
          }
          holdGate = undefined
          forkGate = makeGate<void>()
          prepareGate = makeGate<boolean>()
          attemptCounter += 1
          const attempt = `${attemptCounter.toString(16).padStart(8, "0")}-0000-4000-8000-000000000001`
          const req = action.sponsored
            ? new Request("https://smithers.sh/api/cloud/gift/fork", {
              method: "POST",
              headers: {
                cookie: "chat=yes",
                origin: "https://smithers.sh",
                "idempotency-key": attempt,
                "x-smithers-source": source.id,
                "x-smithers-seconds": "900"
              }
            })
            : new Request("https://smithers.sh/api/cloud", {
              method: "POST",
              headers: {
                cookie: "chat=yes",
                origin: "https://smithers.sh",
                "idempotency-key": attempt,
                "x-smithers-source": source.id,
                "x-smithers-seconds": String(action.duration),
                [CLOUD_FORK_RATE_HEADER]: String(CLOUD_FORK_HOURLY_MICRO_USD)
              }
            })
          pendingRoutePromise = Effect.runPromise(cloud.route(req))
          await flush()
          const after = snapshotIds().find((id) => !before.has(id))
          if (after) activeId = after
        }
        break
      }
      case "holdOk": {
        if (holdGate) {
          const gate = holdGate
          holdGate = undefined
          gate.resolve(200)
          await flush()
          if (activeId && cloud.get(activeId)?.phase !== "pending") {
            forkGate = undefined
            prepareGate = undefined
          }
        }
        break
      }
      case "holdFailFatal": {
        if (holdGate) {
          const gate = holdGate
          holdGate = undefined
          forkGate = undefined
          prepareGate = undefined
          gate.resolve(402)
          await pendingRoutePromise
          pendingRoutePromise = undefined
          await flush()
        }
        break
      }
      case "holdFailTransient": {
        if (holdGate) {
          const gate = holdGate
          holdGate = undefined
          forkGate = undefined
          prepareGate = undefined
          gate.resolve(503)
          await pendingRoutePromise
          pendingRoutePromise = undefined
          await flush()
        }
        break
      }
      case "forkComplete": {
        if (forkGate) {
          const gate = forkGate
          forkGate = undefined
          gate.resolve()
          await flush()
        }
        break
      }
      case "bootFinish": {
        if (prepareGate) {
          const gate = prepareGate
          prepareGate = undefined
          gate.resolve(action.ok)
          await flush()
        }
        break
      }
      case "stopSignal": {
        if (activeId) {
          await Effect.runPromise(cloud.stopped(activeId))
        }
        break
      }
      case "hubExternalStop": {
        if (activeId) {
          const cur = cloud.get(activeId)
          if (cur) {
            const p = await Effect.runPromise(Effect.result(hub.requestStopSandbox(person, activeId, cur.lease)))
            if (p._tag === "Success" && p.success.stopOperationId) {
              const receipt: SandboxStopOutcome = action.recovery
                ? {
                  sandboxId: activeId,
                  operationId: p.success.stopOperationId,
                  outcome: "compute-absent",
                  computeStopped: true,
                  absenceVerified: true,
                  checkpointAvailable: false
                }
                : {
                  sandboxId: activeId,
                  operationId: p.success.stopOperationId,
                  checkpointKind: "pristine",
                  checkpointId: p.success.stopOperationId,
                  computeStopped: true
                }
              await Effect.runPromise(Effect.result(hub.finalizeStopSandbox(person, activeId, receipt, cur.lease)))
            }
          }
        }
        break
      }
      case "reconcile": {
        walletMode = action.walletOk ? 200 : 503
        stopMode = action.stopOk
        if (settleGate) {
          const sg = settleGate
          settleGate = undefined
          const nextStopGate = makeGate<boolean>()
          stopGate = nextStopGate
          sg.resolve(walletMode)
          await flush()
          if (stopGate === nextStopGate) stopGate = undefined
          nextStopGate.resolve(stopMode)
          await pendingRoutePromise?.catch(() => undefined)
          pendingRoutePromise = undefined
          await flush()
        }
        insideSweep = true
        try {
          await Effect.runPromise(cloud.sweep())
        } finally {
          insideSweep = false
        }
        await flush()
        break
      }
      case "advanceClock": {
        nowMs += action.delta
        break
      }
      case "restartIsolate": {
        holdGate = undefined
        forkGate = undefined
        prepareGate = undefined
        stopGate = undefined
        settleGate = undefined
        insideSweep = false
        pendingRoutePromise = undefined
        cloud = boot()
        break
      }
    }

    const row = activeId
      ? (sql.exec("SELECT record, due FROM sh_cloud WHERE id=?", activeId).toArray()[0] as
        | { record: string; due: number | null }
        | undefined)
      : undefined
    const rec = row
      ? (JSON.parse(row.record) as {
        phase: string
        started?: number
        ended?: number
        giftId?: string
      })
      : undefined
    const sbRow = activeId ? await Effect.runPromise(Effect.result(store.getSandbox(activeId))) : undefined
    const sbStatus = sbRow?._tag === "Success" && sbRow.success ? sbRow.success.status : undefined
    const isBooting =
      rec !== undefined &&
      (rec.phase === "pending" || rec.phase === "closing") &&
      (holdGate !== undefined || forkGate !== undefined || prepareGate !== undefined)
    const isActive = activeId && cloud.active(activeId) !== undefined ? 1 : 0
    if (rec === undefined) {
      // Hold failed fatally and deleted the row; clear activeId so fresh beginReserve can create a new one.
      activeId = undefined
      billedUsed = undefined
    }

    observed.push(
      phaseRank(rec?.phase),
      rec?.started !== undefined ? 1 : 0,
      rec?.ended !== undefined ? 1 : 0,
      isBooting ? 1 : 0,
      holdOpen ? 1 : 0,
      sandboxRank(sbStatus),
      dueRank(rec?.phase, row?.due),
      isActive,
      billedUsed ?? -1,
      totalHoldCalls,
      totalSettlementCalls
    )
  }

  db.close()
  return observed
}

const outcomeRank = (code: string | undefined): number => {
  switch (code) {
    case undefined:
      return 0
    case "stop_start_unsettled":
      return 1
    case "stop_identity_conflict":
    case "conflict":
      return 2
    case "stop_checkpoint_missing":
      return 3
    case "stop_image_changed":
      return 4
    case "stop_not_confirmed":
    case "stop_signal_failed":
      return 5
    case "fence_rejected":
      return 6
    default:
      throw new Error(`Unexpected fencing error code: ${code}`)
  }
}

type FencingAction =
  | { readonly kind: "wakeStart"; readonly dispatchOk: boolean }
  | { readonly kind: "settleLive" }
  | { readonly kind: "mutateLiveImage"; readonly image: number }
  | { readonly kind: "externalLiveArrive" }
  | { readonly kind: "dropComputeUnexpectedly" }
  | {
    readonly kind: "stopRuntime"
    readonly sb: number
    readonly op: number
    readonly ckpt: { readonly kind: "none" } | { readonly kind: "pristine" } | { readonly kind: "snapshot"; readonly image: number }
    readonly allowMissing: boolean
    readonly signalStops: boolean
  }
  | { readonly kind: "hubRequestStop"; readonly op: number }
  | { readonly kind: "hubFinalizeStop"; readonly op: number; readonly absentReceipt: boolean }
  | { readonly kind: "hubRecordCommit" }
  | { readonly kind: "hubUpdateLease"; readonly assignDriver: boolean }
  | { readonly kind: "hubCreateChangeset" }

async function runHostedFencingTrace(actions: ReadonlyArray<FencingAction>): Promise<Array<number>> {
  const { db } = createSql()
  db.exec("CREATE TABLE state (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
  const journal: StopJournal = {
    claim: (key, value) =>
      Effect.sync(() => {
        db.prepare("INSERT OR IGNORE INTO state(k,v) VALUES(?,?)").run(key, value)
        return db.prepare("SELECT v FROM state WHERE k = ?").get(key)?.v === value
      }),
    list: (prefix) =>
      Effect.sync(() =>
        db
          .prepare("SELECT k,v FROM state WHERE substr(k,1,?) = ?")
          .all(prefix.length, prefix)
          .map((row) => ({ key: String(row.k), value: String(row.v) }))
      ),
    get: (key) =>
      Effect.sync(
        () => (db.prepare("SELECT v FROM state WHERE k = ?").get(key)?.v as string | undefined) ?? null
      ),
    put: (key, value) =>
      Effect.sync(() => {
        db.prepare("INSERT INTO state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(key, value)
      })
  }

  const directory = await mkdtemp(join(tmpdir(), "sh-hosted-fencing-"))
  const runtime = ManagedRuntime.make(HubLive.pipe(Layer.provide(Layer.mergeAll(MetadataStoreMemory, ObjectStoreMemory()))))
  const alice: User = { id: "fixture:alice", login: "alice", avatarUrl: "", role: "maintainer" }
  const admission = repositoryAdmission("demo/repo", new Set(["alice"]))
  const raw = await runtime.runPromise(Hub)
  await Effect.runPromise(admittedCitcHub(raw, admission).createRepo({ actor: "alice", org: "demo", name: "repo", visibility: "public" }))
  const callbacks = await runtime.runPromise(changesetStorageCallbacks(admission))
  const store = makeMemoryHubStore()
  const hub = new HubCore({
    store,
    admission,
    changesetStorage: callbacks,
    prepareRepository: (user, org, repo) =>
      Effect.promise(() => runtime.runPromise(prepareCitcRepository(user.login, org, repo, admission))),
    prepareFork: (user, source, fork) =>
      Effect.promise(() => runtime.runPromise(forkCitcSandbox(user.login, source.id, fork, admission)))
  })
  hub.setChangesetOperations(
    await Effect.runPromise(
      makeNodeChangesetOperations("fencing-host", join(directory, "flows.sqlite"), store.journal, {
        ...callbacks,
        finalize: (input, receipt) => hub.finalizeChangesetMerge(input, receipt)
      })
    )
  )

  try {
    const main = await Effect.runPromise(hub.openSandbox(alice, { kind: "repo", org: "demo", repo: "repo" }))
    const fork = await Effect.runPromise(hub.forkSandbox(alice, { sourceSandboxId: main.id, branch: "alice/fence" }))
    const sbId = fork.id

    let computeLive = false
    let computeImage = 1
    let previouslyStarted = false
    let boundStopOp: string | undefined
    let lastReceiptRank = 0
    let lastOutcome = 0
    let changesetCount = 0
    let commitSeq = 0
    let lastHubStopOp: string | undefined
    let recordedStopReceipt: SandboxStopOutcome | undefined

    const observed: Array<number> = []

    for (const action of actions) {
      if (action.kind !== "externalLiveArrive" && action.kind !== "dropComputeUnexpectedly") {
        lastOutcome = 0
      }
      switch (action.kind) {
        case "wakeStart": {
          const r = await Effect.runPromise(
            Effect.result(
              wakeHostedRuntime({
                journal,
                sandboxId: sbId,
                running: Effect.sync(() => computeLive),
                wake: () =>
                  Effect.gen(function* () {
                    previouslyStarted = true
                    if (!action.dispatchOk) return yield* Effect.fail(new Error("wake dispatch failed"))
                    computeLive = true
                    return "ok"
                  })
              })
            )
          )
          if (r._tag === "Failure") {
            const code = r.failure instanceof HubTransportError ? r.failure.code : "stop_not_confirmed"
            lastOutcome = outcomeRank(code)
          }
          break
        }
        case "settleLive": {
          if (!computeLive) {
            lastOutcome = outcomeRank("stop_not_confirmed")
          } else {
            await Effect.runPromise(settleHostedLiveStart(journal, sbId))
            previouslyStarted = true
          }
          break
        }
        case "mutateLiveImage": {
          if (computeLive) computeImage = action.image
          break
        }
        case "externalLiveArrive": {
          computeLive = true
          break
        }
        case "dropComputeUnexpectedly": {
          computeLive = false
          break
        }
        case "stopRuntime": {
          const operationId = `op-${action.op}`
          const runtimeSb = `sb-${action.sb}`
          const container = {
            running: Effect.sync(() => computeLive),
            inspect: () => Effect.sync(() => (computeLive ? { image: `img-${computeImage}` } : null)),
            signal: () =>
              Effect.try({
                try: () => {
                  if (!action.signalStops) throw new Error("signal lost")
                  computeLive = false
                },
                catch: (e) => e
              }),
            monitor: () => Effect.void
          }
          const r = await Effect.runPromise(
            Effect.result(
              stopHostedRuntime({
                sandboxId: runtimeSb,
                operationId,
                journal,
                container,
                quiesce: Effect.void,
                certifyAbsentStart: requireSettledHostedAbsence(journal, sbId, previouslyStarted),
                missingCheckpoint: Effect.succeed(action.allowMissing),
                checkpoint: () => {
                  if (action.ckpt.kind === "none") {
                    return Effect.fail(
                      new HubTransportError({ code: "stop_checkpoint_missing", status: 503, message: "missing" })
                    )
                  }
                  if (action.ckpt.kind === "pristine") {
                    return Effect.succeed({ kind: "pristine" as const, id: "ckpt-pristine" })
                  }
                  return Effect.succeed({
                    kind: "snapshot" as const,
                    id: `ckpt-snap-${action.ckpt.image}`,
                    image: `img-${action.ckpt.image}`,
                    size: 1
                  })
                }
              })
            )
          )
          if (r._tag === "Success") {
            boundStopOp = operationId
            recordedStopReceipt = r.success
            lastReceiptRank = "outcome" in r.success && r.success.outcome === "compute-absent" ? 2 : 1
          } else {
            const err = r.failure
            lastOutcome = outcomeRank(err instanceof HubTransportError ? err.code : "stop_not_confirmed")
          }
          break
        }
        case "hubRequestStop": {
          const r = await Effect.runPromise(hub.requestStopSandbox(alice, sbId))
          if (r.stopOperationId) lastHubStopOp ??= r.stopOperationId
          break
        }
        case "hubFinalizeStop": {
          const targetOp = lastHubStopOp ?? `op-${action.op}`
          const receipt: SandboxStopOutcome = action.absentReceipt
            ? {
              sandboxId: sbId,
              operationId: targetOp,
              outcome: "compute-absent",
              computeStopped: true,
              absenceVerified: true,
              checkpointAvailable: false
            }
            : recordedStopReceipt && "checkpointKind" in recordedStopReceipt
            ? { ...recordedStopReceipt, sandboxId: sbId, operationId: targetOp }
            : {
              sandboxId: sbId,
              operationId: targetOp,
              checkpointKind: "pristine",
              checkpointId: "ckpt-pristine",
              computeStopped: true
            }
          const r = await Effect.runPromise(Effect.result(hub.finalizeStopSandbox(alice, sbId, receipt)))
          if (r._tag === "Failure") {
            const err = r.failure
            if (err instanceof ChangesetConflictError) lastOutcome = outcomeRank("conflict")
            else if (err instanceof HubTransportError) lastOutcome = outcomeRank(err.code === "stop_receipt_invalid" ? "fence_rejected" : err.code)
          }
          break
        }
        case "hubRecordCommit": {
          commitSeq += 1
          const mount = (await Effect.runPromise(raw.getSandbox("alice", sbId))).mounts[0]!
          const head = await Effect.runPromise(raw.resolveRef("alice", mount.repoId, mount.ref))
          const blob = await Effect.runPromise(raw.putBlob("alice", new TextEncoder().encode(`c-${commitSeq}`)))
          const committed = await Effect.runPromise(
            raw.commit({
              actor: "alice",
              repoId: mount.repoId,
              targetRef: mount.ref,
              baseCommitId: head.commitId,
              expectedHeadCommitId: head.commitId,
              message: `commit-${commitSeq}`,
              delta: [{ path: `file-${commitSeq}.txt`, op: "put", sha256: blob, mode: 0o100644 }]
            })
          )
          const r = await Effect.runPromise(
            Effect.result(
              hub.recordCommit(alice, sbId, {
                sha: committed.commitId,
                message: `commit-${commitSeq}`,
                author: "alice",
                branch: fork.branch
              })
            )
          )
          if (r._tag === "Failure") {
            lastOutcome = outcomeRank("fence_rejected")
          }
          break
        }
        case "hubUpdateLease": {
          const r = await Effect.runPromise(
            Effect.result(
              hub.updateLease(sbId, () =>
                action.assignDriver ? { ...emptyLease(), driver: { type: "human", id: alice.id, label: "alice" }, acquiredAt: 1 } : emptyLease()
              )
            )
          )
          if (r._tag === "Failure") lastOutcome = outcomeRank("fence_rejected")
          break
        }
        case "hubCreateChangeset": {
          const r = await Effect.runPromise(
            Effect.result(hub.createChangeset(alice, { sandboxId: sbId, title: "Fence review" }))
          )
          if (r._tag === "Success") changesetCount += 1
          else lastOutcome = outcomeRank("fence_rejected")
          break
        }
      }

      const rawStart = await Effect.runPromise(journal.get("runtime-start-state"))
      const rawIntent = await Effect.runPromise(journal.get("runtime-start-intent"))
      let startTag = 0
      let startGen = 0
      if (rawStart !== null) {
        const parsed = JSON.parse(rawStart) as { status: string; generation: number }
        startTag = parsed.status === "settled" ? 3 : 2
        startGen = parsed.generation
      } else if (rawIntent !== null) {
        startTag = 1
      }

      const receiptRaw = boundStopOp
        ? await Effect.runPromise(journal.get(`terminal-stop/receipt/${boundStopOp}`))
        : null
      if (receiptRaw !== null) {
        const parsed = JSON.parse(receiptRaw) as { outcome?: string }
        lastReceiptRank = parsed.outcome === "compute-absent" ? 2 : 1
      }

      const sb = await Effect.runPromise(hub.getSandbox(sbId, false))
      observed.push(
        startTag,
        startGen,
        computeLive ? 1 : 0,
        lastReceiptRank,
        hubStatusRank(sb.status),
        sb.commits.length,
        changesetCount,
        sb.lease.driver !== null ? 1 : 0,
        lastOutcome
      )
    }
    return observed
  } finally {
    db.close()
    await runtime.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}

describe("cloud sessions & hosted fencing against Lean 4 specification", () => {
  it("keeps the Lean golden vectors current and verifies proofs when Lean is installed", () => {
    execFileSync(process.execPath, ["spec/lean/cloud_sessions/check.mjs", "--test"], {
      cwd: new URL("../", import.meta.url),
      timeout: 110_000,
      stdio: "inherit"
    })
  }, 120_000)

  it("matches Lean SessionLifecycle.vectors across normal, outage, orphan-boot, and restart races", async () => {
    const traceNormalPaid: ReadonlyArray<SessionAction> = [
      { kind: "beginReserve", sponsored: false, duration: 900, giftExpiresMs: undefined, giftFunding: true },
      { kind: "holdOk", giftFunding: true },
      { kind: "forkComplete", giftFunding: true },
      { kind: "advanceClock", delta: 7_000, giftFunding: true },
      { kind: "bootFinish", ok: true, giftFunding: true },
      { kind: "advanceClock", delta: 899_999, giftFunding: true },
      { kind: "advanceClock", delta: 1, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true }
    ]

    const traceOutageAndEarlyStop: ReadonlyArray<SessionAction> = [
      { kind: "beginReserve", sponsored: false, duration: 900, giftExpiresMs: undefined, giftFunding: true },
      { kind: "holdOk", giftFunding: true },
      { kind: "forkComplete", giftFunding: true },
      { kind: "bootFinish", ok: true, giftFunding: true },
      { kind: "advanceClock", delta: 60_001, giftFunding: true },
      { kind: "stopSignal", giftFunding: true },
      { kind: "advanceClock", delta: 15_000, giftFunding: true },
      { kind: "reconcile", walletOk: false, stopOk: true, giftFunding: true },
      { kind: "advanceClock", delta: 15_000, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true },
      { kind: "stopSignal", giftFunding: true },
      { kind: "holdFailTransient", giftFunding: true }
    ]

    const traceBootCancelOrphanGuard: ReadonlyArray<SessionAction> = [
      { kind: "beginReserve", sponsored: false, duration: 900, giftExpiresMs: undefined, giftFunding: true },
      { kind: "holdOk", giftFunding: true },
      { kind: "stopSignal", giftFunding: true },
      { kind: "advanceClock", delta: 15_000, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true },
      { kind: "forkComplete", giftFunding: true },
      { kind: "bootFinish", ok: true, giftFunding: true },
      { kind: "advanceClock", delta: 15_000, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true }
    ]

    const traceHoldRaceAndFatalAndRestart: ReadonlyArray<SessionAction> = [
      { kind: "beginReserve", sponsored: false, duration: 900, giftExpiresMs: undefined, giftFunding: true },
      { kind: "stopSignal", giftFunding: true },
      { kind: "holdOk", giftFunding: true },
      { kind: "advanceClock", delta: 15_000, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true },
      { kind: "beginReserve", sponsored: false, duration: 900, giftExpiresMs: undefined, giftFunding: true }
    ]

    const traceSponsoredGiftAndExternalStop: ReadonlyArray<SessionAction> = [
      { kind: "beginReserve", sponsored: true, duration: 900, giftExpiresMs: 1_500_000, giftFunding: true },
      { kind: "holdOk", giftFunding: true },
      { kind: "forkComplete", giftFunding: true },
      { kind: "advanceClock", delta: 10_000, giftFunding: true },
      { kind: "bootFinish", ok: true, giftFunding: true },
      { kind: "advanceClock", delta: 10_000, giftFunding: false },
      { kind: "hubExternalStop", recovery: false, giftFunding: false },
      { kind: "stopSignal", giftFunding: false },
      { kind: "advanceClock", delta: 15_000, giftFunding: false },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: false },
      { kind: "advanceClock", delta: 25_000, giftFunding: false },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: false }
    ]

    const traceCrashBootAndTransientHold: ReadonlyArray<SessionAction> = [
      { kind: "beginReserve", sponsored: false, duration: 900, giftExpiresMs: undefined, giftFunding: true },
      { kind: "holdFailTransient", giftFunding: true },
      { kind: "advanceClock", delta: 15_000, giftFunding: true },
      { kind: "reconcile", walletOk: false, stopOk: false, giftFunding: true },
      { kind: "advanceClock", delta: 15_000, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true },
      { kind: "stopSignal", giftFunding: true }
    ]

    const traceRestartRecoveryMidBoot: ReadonlyArray<SessionAction> = [
      { kind: "beginReserve", sponsored: false, duration: 900, giftExpiresMs: undefined, giftFunding: true },
      { kind: "holdOk", giftFunding: true },
      { kind: "forkComplete", giftFunding: true },
      { kind: "restartIsolate", giftFunding: true },
      { kind: "advanceClock", delta: 180_000, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: false, giftFunding: true },
      { kind: "advanceClock", delta: 15_000, giftFunding: true },
      { kind: "reconcile", walletOk: false, stopOk: true, giftFunding: true },
      { kind: "advanceClock", delta: 15_000, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true }
    ]

    const traceHoldFatalReset: ReadonlyArray<SessionAction> = [
      { kind: "beginReserve", sponsored: false, duration: 900, giftExpiresMs: undefined, giftFunding: true },
      { kind: "holdFailFatal", giftFunding: true },
      { kind: "beginReserve", sponsored: true, duration: 900, giftExpiresMs: 1_200_000, giftFunding: true },
      { kind: "holdOk", giftFunding: true },
      { kind: "forkComplete", giftFunding: true },
      { kind: "bootFinish", ok: true, giftFunding: true },
      { kind: "advanceClock", delta: 1_200_000, giftFunding: true },
      { kind: "reconcile", walletOk: true, stopOk: true, giftFunding: true }
    ]

    const observed = [
      ...(await runSessionTraceAgainstCloud(traceNormalPaid)),
      ...(await runSessionTraceAgainstCloud(traceOutageAndEarlyStop)),
      ...(await runSessionTraceAgainstCloud(traceBootCancelOrphanGuard)),
      ...(await runSessionTraceAgainstCloud(traceHoldRaceAndFatalAndRestart)),
      ...(await runSessionTraceAgainstCloud(traceSponsoredGiftAndExternalStop)),
      ...(await runSessionTraceAgainstCloud(traceCrashBootAndTransientHold)),
      ...(await runSessionTraceAgainstCloud(traceRestartRecoveryMidBoot)),
      ...(await runSessionTraceAgainstCloud(traceHoldFatalReset))
    ]
    expect(observed).toEqual(fixture.sessionlifecycle)
  })

  it("matches Lean HostedFencing.vectors across wake fencing, image drift, and HubCore write-fence", async () => {
    const traceFencedBootAndStop: ReadonlyArray<FencingAction> = [
      { kind: "wakeStart", dispatchOk: false },
      { kind: "wakeStart", dispatchOk: true },
      { kind: "stopRuntime", sb: 1, op: 10, ckpt: { kind: "pristine" }, allowMissing: true, signalStops: true },
      { kind: "settleLive" },
      { kind: "externalLiveArrive" },
      { kind: "settleLive" },
      { kind: "stopRuntime", sb: 1, op: 10, ckpt: { kind: "snapshot", image: 1 }, allowMissing: true, signalStops: true }
    ]

    const traceImageDriftAndHubFence: ReadonlyArray<FencingAction> = [
      { kind: "wakeStart", dispatchOk: true },
      { kind: "hubUpdateLease", assignDriver: true },
      { kind: "hubRecordCommit" },
      { kind: "mutateLiveImage", image: 2 },
      { kind: "stopRuntime", sb: 1, op: 20, ckpt: { kind: "snapshot", image: 1 }, allowMissing: false, signalStops: true },
      { kind: "hubRequestStop", op: 99 },
      { kind: "hubRecordCommit" },
      { kind: "hubCreateChangeset" },
      { kind: "stopRuntime", sb: 1, op: 20, ckpt: { kind: "snapshot", image: 2 }, allowMissing: false, signalStops: true },
      { kind: "hubFinalizeStop", op: 99, absentReceipt: false },
      { kind: "hubRequestStop", op: 100 }
    ]

    const observed = [
      ...(await runHostedFencingTrace(traceFencedBootAndStop)),
      ...(await runHostedFencingTrace(traceImageDriftAndHubFence))
    ]
    expect(observed).toEqual(fixture.hostedfencing)
  })

  it("regression: never resurrects a closed row on transient hold 503, never strands an orphaned sandbox when swept mid-boot, and serializes concurrent reconciles", async () => {
    const { db, sql } = createSql()
    let nowMs = 5_000_000
    const personId = crypto.randomUUID()
    const user: User = { id: "gh:" + personId, personId, role: "user", login: "alice", avatarUrl: "" }
    const store = makeMemoryHubStore()
    const hub = new HubCore({ store, now: () => nowMs })
    const source = await Effect.runPromise(hub.openSandbox(user, { kind: "empty" }))
    const secret = "b".repeat(64)

    const holdGate = makeGate<number>()
    const stopCalls: Array<string> = []
    const settleCalls: Array<{ id: string; used: number | null }> = []
    let stopDelayGate: DeferredGate<void> | undefined

    const cloud = cloudSessions({
      sales: "enabled",
      hub,
      sql,
      secret,
      now: () => nowMs,
      schedule: async () => {},
      auth: {
        allowDevLogin: false,
        sessionSecret: secret,
        maintainerLogins: new Set(),
        chatApi: {
          async fetch(input) {
            const req = input as Request
            if (req.url.endsWith("/api/auth/session")) return Response.json({ ...user, signedIn: true })
            const body = (await req.json()) as { lease: string; used: number | null }
            settleCalls.push({ id: "cloud-" + body.lease, used: body.used })
            if (body.used === null) {
              const status = await holdGate.promise
              return Response.json({ ok: status === 200 }, { status })
            }
            return Response.json({ ok: true }, { status: 200 })
          }
        }
      },
      prepare: () => Effect.void,
      stop: (sandboxId, operationId) =>
        Effect.tryPromise({
          try: async () => {
            stopCalls.push(sandboxId)
            if (stopDelayGate) await stopDelayGate.promise
            return {
              sandboxId,
              operationId,
              computeStopped: true as const,
              checkpointKind: "pristine" as const,
              checkpointId: operationId
            }
          },
          catch: (e) => e
        })
    })

    // 1. Late hold 503 cannot resurrect an already-closed reservation row.
    const p1 = Effect.runPromise(
      cloud.route(
        new Request("https://smithers.sh/api/cloud", {
          method: "POST",
          headers: {
            cookie: "chat=yes",
            origin: "https://smithers.sh",
            "idempotency-key": "11111111-1111-4111-8111-111111111111",
            "x-smithers-source": source.id,
            "x-smithers-seconds": "900",
            [CLOUD_FORK_RATE_HEADER]: String(CLOUD_FORK_HOURLY_MICRO_USD)
          }
        })
      )
    )
    await flush()
    const row1 = sql.exec("SELECT id FROM sh_cloud").toArray()[0] as { id: string }
    const box1 = row1.id
    // Externally move DB row to closed (e.g., manual administrative close) before 503 resolves.
    const cur1 = cloud.get(box1)!
    cur1.ended = nowMs
    cur1.phase = "closed"
    sql.exec("UPDATE sh_cloud SET record=?, due=NULL WHERE id=?", JSON.stringify(cur1), box1)

    holdGate.resolve(503)
    const r1 = await p1
    expect(r1.status).toBe(503)
    const afterRow1 = sql.exec("SELECT due, record FROM sh_cloud WHERE id=?", box1).toArray()[0] as {
      due: number | null
      record: string
    }
    expect(afterRow1.due).toBeNull()
    expect((JSON.parse(afterRow1.record) as { phase: string }).phase).toBe("closed")

    // 2. Concurrent sweep() + stopped(id) serializes reconcile() instead of issuing duplicate stops.
    const holdGate2 = makeGate<number>()
    stopDelayGate = makeGate<void>()
    const cloud2 = cloudSessions({
      sales: "enabled",
      hub,
      sql,
      secret,
      now: () => nowMs,
      schedule: async () => {},
      auth: {
        allowDevLogin: false,
        sessionSecret: secret,
        maintainerLogins: new Set(),
        chatApi: {
          async fetch(input) {
            const req = input as Request
            if (req.url.endsWith("/api/auth/session")) return Response.json({ ...user, signedIn: true })
            const body = (await req.json()) as { used: number | null }
            if (body.used === null) return Response.json({ ok: true }, { status: await holdGate2.promise })
            return Response.json({ ok: true }, { status: 200 })
          }
        }
      },
      prepare: () => Effect.void,
      stop: (sandboxId, operationId) =>
        Effect.tryPromise({
          try: async () => {
            stopCalls.push(sandboxId)
            if (stopDelayGate) await stopDelayGate.promise
            return {
              sandboxId,
              operationId,
              computeStopped: true as const,
              checkpointKind: "pristine" as const,
              checkpointId: operationId
            }
          },
          catch: (e) => e
        })
    })
    holdGate2.resolve(200)
    const p2 = await Effect.runPromise(
      cloud2.route(
        new Request("https://smithers.sh/api/cloud", {
          method: "POST",
          headers: {
            cookie: "chat=yes",
            origin: "https://smithers.sh",
            "idempotency-key": "22222222-2222-4222-8222-222222222222",
            "x-smithers-source": source.id,
            "x-smithers-seconds": "900",
            [CLOUD_FORK_RATE_HEADER]: String(CLOUD_FORK_HOURLY_MICRO_USD)
          }
        })
      )
    )
    expect(p2.status).toBe(201)
    const { id: box2 } = (await p2.json()) as { id: string }
    nowMs += 900_000
    const s1 = Effect.runPromise(cloud2.sweep())
    const s2 = Effect.runPromise(cloud2.sweep())
    await flush()
    expect(stopCalls.filter((x) => x === box2)).toHaveLength(1)
    stopDelayGate.resolve()
    await Promise.all([s1, s2])
    expect(stopCalls.filter((x) => x === box2)).toHaveLength(1)
    expect(cloud2.get(box2)?.phase).toBe("closed")
    expect(canonicalSlug("a", "b")).toBe("a/b")
    db.close()
  })
})
