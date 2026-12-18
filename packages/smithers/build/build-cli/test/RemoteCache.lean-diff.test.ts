/** Differential verification & regression tests for RemoteCacheCircuit, RemoteStore (Cache.ts), and createSharedOperationGroup against Lean 4 specs. */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { describe, expect, it } from "vitest"
import { type CachedResult, findMissingTimeoutLimit, openCache } from "../src/Cache.ts"
import {
  canPublishRemote,
  canReadRemote,
  createRemoteCircuitState,
  recordBusyWarning,
  recordConflictWarning,
  recordDegrade,
  recordFindMissingOutcome,
  recordLimitWarning,
  recordPublishDenied,
  recordPutEntryStatus,
  recordSlowWarning,
  shouldAbortHydrationSiblings
} from "../src/internal/RemoteCacheCircuit.ts"
import { createSharedOperationGroup, type SharedJoinResult } from "../src/internal/RemoteCacheTransport.ts"
import fixture from "./fixtures/remote_cache.ts"

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

const outcomeRank = {
  ok: 0,
  skippedMissing: 1,
  degradedSkip: 2,
  deniedSkip: 3,
  leaseLost: 4,
  busy: 5,
  conflict: 6,
  slowSkip: 7
} as const

const opOutcomeRank = {
  entered: 0,
  coalesced: 1,
  preAborted: 2,
  preBudgetExceeded: 3,
  resolved: 4,
  cancelled: 5,
  detachedOrphan: 6,
  settled: 7,
  noop: 8
} as const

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

const until = async (predicate: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type PutStatus = "ok200" | "conflict409" | "precondition412" | "denied401" | "denied403" | "busy429" | "error5xx"

type CircuitAction =
  | { readonly kind: "configureCreds"; readonly splitCreds: boolean; readonly hasWriteTok: boolean }
  | { readonly kind: "getMetadataOk" }
  | { readonly kind: "beginHydrate"; readonly siblings: number }
  | { readonly kind: "downloadOk" }
  | { readonly kind: "downloadDegrade" }
  | { readonly kind: "endHydrate" }
  | { readonly kind: "findMissingOk" }
  | { readonly kind: "findMissingTimeout" }
  | { readonly kind: "findMissingBusy" }
  | { readonly kind: "findMissingDenied" }
  | { readonly kind: "blobUploadDenied" }
  | { readonly kind: "putEntry"; readonly status: PutStatus; readonly withCobuildLease: boolean }

const statusHttpCode = (status: PutStatus): number => {
  switch (status) {
    case "ok200":
      return 200
    case "conflict409":
      return 409
    case "precondition412":
      return 412
    case "denied401":
      return 401
    case "denied403":
      return 403
    case "busy429":
      return 429
    case "error5xx":
      return 500
  }
}

const textResult = (key: string): CachedResult => ({
  key,
  target: "Build",
  label: "//:test",
  exitOk: true,
  output: { kind: "text", text: `value:${key}` },
  storedAt: "2026-11-01T00:00:00.000Z"
})

const buildCasResult = (key: string, digests: ReadonlyArray<string>): CachedResult => ({
  key,
  target: "Build",
  label: "//:cas",
  exitOk: true,
  output: {
    kind: "build",
    manifests: [],
    files: digests.map((digest, index) => ({ path: `out/${index}.bin`, digest }))
  },
  storedAt: "2026-11-01T00:00:00.000Z"
})

async function runCircuitTraceAgainstRealCache(actions: ReadonlyArray<CircuitAction>): Promise<Array<number>> {
  const root = await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smithers-remote-circuit-diff-"))
  const casDir = NodePath.join(root, ".flows", "cas")
  await Fs.mkdir(casDir, { recursive: true })

  const blobMainBytes = Buffer.from("main-upload-blob")
  const blobMainDigest = sha256(blobMainBytes)
  await Fs.writeFile(NodePath.join(casDir, blobMainDigest), blobMainBytes)

  const hBlob1 = Buffer.from("hydrate-blob-1")
  const hBlob2 = Buffer.from("hydrate-blob-2")
  const hBlob3 = Buffer.from("hydrate-blob-3")
  const hd1 = sha256(hBlob1)
  const hd2 = sha256(hBlob2)
  const hd3 = sha256(hBlob3)

  const endpoint = "https://remote-cache.example"
  let splitCreds = false
  let readTok: string | undefined = "read-secret"
  let writeTok: string | undefined = "write-secret"

  let findMissingMode: "ok" | "timeout" | "busy" | "denied" = "ok"
  let blobPutMode: "ok" | "denied" = "ok"
  let putAcStatus = 200

  let httpCallCount = 0
  let hydrating = false
  let hydratePromise: Promise<CachedResult | null> | undefined
  let d1Gate: DeferredGate<Response> | undefined
  let d2Gate: DeferredGate<Response> | undefined
  let d3Gate: DeferredGate<Response> | undefined
  let d1Arrived = false
  let d2Arrived = false
  let d3Arrived = false
  let d3Aborted = false
  let findMissingTimeoutCount = 0

  const warnings: Array<string> = []
  const remoteEntries = new Map<string, CachedResult>()

  const customFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    httpCallCount += 1
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const path = new URL(url).pathname
    const method = (init?.method ?? "GET").toUpperCase()

    if (method === "GET" && path.startsWith("/ac/")) {
      const key = decodeURIComponent(path.slice("/ac/".length))
      const entry = remoteEntries.get(key) ?? textResult(key)
      return new Response(JSON.stringify(entry), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    }

    if (method === "GET" && path.startsWith("/cas/")) {
      const digest = path.slice("/cas/".length)
      if (digest === hd1 && d1Gate) {
        d1Arrived = true
        return d1Gate.promise
      }
      if (digest === hd2 && d2Gate) {
        d2Arrived = true
        return d2Gate.promise
      }
      if (digest === hd3 && d3Gate) {
        d3Arrived = true
        if (init?.signal?.aborted) d3Aborted = true
        init?.signal?.addEventListener("abort", () => {
          d3Aborted = true
        }, { once: true })
        return d3Gate.promise
      }
      return new Response(null, { status: 404 })
    }

    if (method === "POST" && path === "/cas/findMissing") {
      const bodyText = typeof init?.body === "string" ? init.body : ""
      const parsed = JSON.parse(bodyText) as { readonly digests: ReadonlyArray<string> }
      if (findMissingMode === "timeout") {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), {
            once: true
          })
        })
      }
      if (findMissingMode === "busy") {
        return new Response(null, { status: 429, headers: { "retry-after": "60" } })
      }
      if (findMissingMode === "denied") {
        return new Response(null, { status: 403 })
      }
      return new Response(JSON.stringify({ missing: parsed.digests }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    }

    if (method === "PUT" && path.startsWith("/cas/")) {
      return blobPutMode === "denied"
        ? new Response(null, { status: 401 })
        : new Response(null, { status: 201 })
    }

    if (method === "PUT" && path.startsWith("/ac/")) {
      return putAcStatus === 429
        ? new Response(null, { status: 429, headers: { "retry-after": "60" } })
        : new Response(null, { status: putAcStatus })
    }

    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch

  const cache = await openCache({
    workspaceRoot: root,
    endpoint,
    fetch: customFetch,
    readToken: () => readTok,
    writeToken: () => (splitCreds ? writeTok : readTok),
    warn: (line) => warnings.push(line),
    timeouts: actions.some((a) => a.kind === "findMissingTimeout") ? { get: 40, put: 40 } : { get: 5_000, put: 5_000 },
    adaptiveRestore: { mode: "off", persist: false }
  })

  const observed: Array<number> = []
  let seq = 0

  try {
    for (const action of actions) {
      seq += 1
      let lastOutcome: number = outcomeRank.ok

      switch (action.kind) {
        case "configureCreds": {
          splitCreds = action.splitCreds
          writeTok = action.hasWriteTok ? "write-secret" : undefined
          lastOutcome = outcomeRank.ok
          break
        }
        case "getMetadataOk": {
          const callsBefore = httpCallCount
          const got = await cache.get(`read-key-${seq}`)
          if (httpCallCount === callsBefore) {
            expect(got).toBeNull()
            lastOutcome = outcomeRank.degradedSkip
          } else {
            expect(got).not.toBeNull()
            lastOutcome = outcomeRank.ok
          }
          break
        }
        case "beginHydrate": {
          expect(action.siblings).toBe(3)
          const hKey = `hydrate-key-${seq}`
          remoteEntries.set(hKey, buildCasResult(hKey, [hd1, hd2, hd3]))
          d1Gate = makeGate<Response>()
          d2Gate = makeGate<Response>()
          d3Gate = makeGate<Response>()
          d1Arrived = false
          d2Arrived = false
          d3Arrived = false
          d3Aborted = false
          hydrating = true
          hydratePromise = cache.get(hKey)
          // initialRemoteTransferConcurrency = 2 -> d1 and d2 enter customFetch immediately.
          await until(() => d1Arrived && d2Arrived)
          lastOutcome = outcomeRank.ok
          break
        }
        case "downloadOk": {
          d1Gate!.resolve(new Response(hBlob1, { status: 200 }))
          // Releasing d1's transfer permit allows queued d3 to start and register its AbortSignal.
          await until(() => d3Arrived)
          lastOutcome = outcomeRank.ok
          break
        }
        case "downloadDegrade": {
          const prevDegradeCount = warnings.filter((w) => w.includes("disabled after a failure")).length
          d2Gate!.resolve(new Response(null, { status: 500 }))
          await until(() =>
            d3Aborted &&
            warnings.filter((w) => w.includes("disabled after a failure")).length > prevDegradeCount
          )
          d3Gate!.reject(new Error("aborted"))
          lastOutcome = outcomeRank.degradedSkip
          break
        }
        case "endHydrate": {
          const res = await hydratePromise
          expect(res).toBeNull()
          hydrating = false
          lastOutcome = outcomeRank.degradedSkip
          break
        }
        case "findMissingOk":
        case "findMissingTimeout":
        case "findMissingBusy":
        case "findMissingDenied":
        case "blobUploadDenied": {
          const degCountBefore = warnings.filter((w) => w.includes("disabled after a failure")).length
          const denCountBefore = warnings.filter((w) => w.includes("publication refused")).length
          const callsBefore = httpCallCount

          if (action.kind === "findMissingOk") findMissingMode = "ok"
          else if (action.kind === "findMissingTimeout") findMissingMode = "timeout"
          else if (action.kind === "findMissingBusy") findMissingMode = "busy"
          else if (action.kind === "findMissingDenied") findMissingMode = "denied"
          else findMissingMode = "ok"

          blobPutMode = action.kind === "blobUploadDenied" ? "denied" : "ok"
          putAcStatus = 200

          let publishedFlag = false
          await cache.put(`cas-put-${seq}`, buildCasResult(`cas-put-${seq}`, [blobMainDigest]), {
            cobuild: {
              id: "1".repeat(64),
              owner: "a".repeat(32),
              isCurrent: () => true,
              onPublish: (pub) => {
                publishedFlag = pub
              }
            }
          })

          const degCountAfter = warnings.filter((w) => w.includes("disabled after a failure")).length
          const denCountAfter = warnings.filter((w) => w.includes("publication refused")).length
          if (httpCallCount === callsBefore) {
            if (degCountAfter > 0) lastOutcome = outcomeRank.degradedSkip
            else lastOutcome = outcomeRank.deniedSkip
          } else if (action.kind === "findMissingOk") {
            expect(publishedFlag).toBe(true)
            findMissingTimeoutCount = 0
            lastOutcome = outcomeRank.ok
          } else if (action.kind === "findMissingTimeout") {
            findMissingTimeoutCount += 1
            lastOutcome = degCountAfter > degCountBefore ? outcomeRank.degradedSkip : outcomeRank.slowSkip
          } else if (action.kind === "findMissingBusy") {
            lastOutcome = outcomeRank.busy
          } else {
            expect(publishedFlag).toBe(false)
            expect(denCountAfter).toBe(1)
            expect(denCountAfter >= denCountBefore).toBe(true)
            lastOutcome = outcomeRank.deniedSkip
          }
          break
        }
        case "putEntry": {
          const degCountBefore = warnings.filter((w) => w.includes("disabled after a failure")).length
          const callsBefore = httpCallCount
          putAcStatus = statusHttpCode(action.status)
          let publishedFlag = false

          await cache.put(
            `ac-put-${seq}`,
            textResult(`ac-put-${seq}`),
            action.withCobuildLease
              ? {
                cobuild: {
                  id: "2".repeat(64),
                  owner: "b".repeat(32),
                  isCurrent: () => true,
                  onPublish: (pub) => {
                    publishedFlag = pub
                  }
                }
              }
              : undefined
          )

          const degCountAfter = warnings.filter((w) => w.includes("disabled after a failure")).length
          if (httpCallCount === callsBefore) {
            lastOutcome = degCountAfter > 0 ? outcomeRank.degradedSkip : outcomeRank.deniedSkip
          } else if (action.status === "ok200") {
            lastOutcome = outcomeRank.ok
          } else if (action.status === "precondition412" && action.withCobuildLease) {
            expect(publishedFlag).toBe(false)
            lastOutcome = outcomeRank.leaseLost
          } else if (action.status === "conflict409") {
            lastOutcome = outcomeRank.conflict
          } else if (action.status === "denied401" || action.status === "denied403") {
            lastOutcome = outcomeRank.deniedSkip
          } else if (action.status === "busy429") {
            lastOutcome = outcomeRank.busy
          } else {
            expect(degCountAfter).toBeGreaterThan(degCountBefore)
            lastOutcome = outcomeRank.degradedSkip
          }
          break
        }
      }

      const degradeWarnings = warnings.filter((w) => w.includes("disabled after a failure")).length
      const deniedWarnings = warnings.filter((w) => w.includes("publication refused")).length
      const degraded = degradeWarnings > 0 ? 1 : 0
      const publishDenied = deniedWarnings > 0 ? 1 : 0
      const canRead = degraded === 0 ? 1 : 0
      const canPublish = degraded === 0 && publishDenied === 0 ? 1 : 0

      observed.push(
        degraded,
        publishDenied,
        canRead,
        canPublish,
        findMissingTimeoutCount,
        hydrating ? 1 : 0,
        d3Aborted ? 1 : 0,
        degradeWarnings,
        deniedWarnings,
        lastOutcome
      )
    }

    return observed
  } finally {
    await cache.close()
    await Fs.rm(root, { recursive: true, force: true })
  }
}

type GroupAction =
  | { readonly kind: "join"; readonly preAborted: boolean; readonly preBudgetExpired: boolean }
  | { readonly kind: "waiterDetach" }
  | { readonly kind: "promiseSettle" }
  | { readonly kind: "waiterResolve" }
  | { readonly kind: "drainDetached" }

async function runOperationGroupTrace(actions: ReadonlyArray<GroupAction>): Promise<Array<number>> {
  const group = createSharedOperationGroup<string>()
  const key = "shared-key"

  interface LiveWaiter {
    readonly ac: AbortController
    readonly promise: Promise<SharedJoinResult<string>>
    done: boolean
  }

  let hasEntry = false
  let settled = false
  let aborted = false
  const activeWaiters: Array<LiveWaiter> = []
  const orphanGates: Array<DeferredGate<string>> = []
  let activeStartGate: DeferredGate<string> | undefined
  let activeGroupSignal: AbortSignal | undefined
  let totalStarted = 0
  let totalCoalesced = 0
  let detachedCount = 0

  const flushMicrotasks = async (ticks = 4): Promise<void> => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve()
    }
  }

  const observed: Array<number> = []

  for (const action of actions) {
    let lastOutcome: number = opOutcomeRank.noop

    switch (action.kind) {
      case "join": {
        if (action.preAborted) {
          const ac = new AbortController()
          ac.abort("pre-aborted")
          const res = await group.runOrJoin(key, async () => "unexpected", { signal: ac.signal })
          expect(res._tag).toBe("cancelled")
          lastOutcome = opOutcomeRank.preAborted
        } else if (action.preBudgetExpired) {
          const res = await group.runOrJoin(key, async () => "unexpected", {
            startedAtMs: performance.now() - 100,
            budgetMs: 1
          })
          expect(res._tag).toBe("budget_exceeded")
          lastOutcome = opOutcomeRank.preBudgetExceeded
        } else {
          const ac = new AbortController()
          const waiter: LiveWaiter = {
            ac,
            promise: undefined as unknown as Promise<SharedJoinResult<string>>,
            done: false
          }
          const wasEntryPresent = hasEntry
          const p = group.runOrJoin(
            key,
            (groupSignal) => {
              totalStarted += 1
              const gate = makeGate<string>()
              activeStartGate = gate
              activeGroupSignal = groupSignal
              groupSignal.addEventListener("abort", () => {
                aborted = true
                hasEntry = false
              }, { once: true })
              return gate.promise
            },
            {
              signal: ac.signal,
              onJoin: () => {
                totalCoalesced += 1
              }
            }
          ).then((res) => {
            waiter.done = true
            return res
          })
          ;(waiter as { promise: Promise<SharedJoinResult<string>> }).promise = p
          activeWaiters.push(waiter)
          if (!wasEntryPresent) {
            hasEntry = true
            settled = false
            aborted = false
            lastOutcome = opOutcomeRank.entered
          } else {
            lastOutcome = opOutcomeRank.coalesced
          }
          // Let start(groupSignal) execute on first join.
          await flushMicrotasks(2)
        }
        break
      }
      case "waiterDetach": {
        const idx = activeWaiters.findIndex((w) => !w.done)
        if (idx < 0) {
          lastOutcome = opOutcomeRank.noop
        } else {
          const w = activeWaiters[idx]!
          activeWaiters.splice(idx, 1)
          const wasSettled = settled
          const wasHasEntry = hasEntry
          w.ac.abort("waiter-detached")
          await w.promise
          if (activeWaiters.length === 0 && wasHasEntry && !wasSettled) {
            expect(activeGroupSignal?.aborted).toBe(true)
            hasEntry = false
            aborted = true
            detachedCount += 1
            if (activeStartGate) {
              orphanGates.push(activeStartGate)
              activeStartGate = undefined
            }
            lastOutcome = opOutcomeRank.detachedOrphan
          } else {
            lastOutcome = opOutcomeRank.cancelled
          }
        }
        break
      }
      case "promiseSettle": {
        if (!hasEntry && !aborted) {
          lastOutcome = opOutcomeRank.noop
        } else {
          const gate = activeStartGate
          activeStartGate = undefined
          if (gate) {
            gate.resolve("ok")
            // Advance 3 microtask turns so entry.settled becomes true before
            // current.promise.then resolves subscriber promises.
            await flushMicrotasks(3)
          }
          hasEntry = false
          settled = true
          if (aborted) detachedCount = 0
          lastOutcome = opOutcomeRank.settled
        }
        break
      }
      case "waiterResolve": {
        const idx = activeWaiters.findIndex((w) => !w.done)
        if (!settled || idx < 0) {
          lastOutcome = opOutcomeRank.noop
        } else {
          const w = activeWaiters[idx]!
          activeWaiters.splice(idx, 1)
          const res = await w.promise
          expect(res).toEqual({ _tag: "resolved", value: "ok", coalesced: expect.any(Boolean) })
          lastOutcome = opOutcomeRank.resolved
        }
        break
      }
      case "drainDetached": {
        while (orphanGates.length > 0) {
          orphanGates.shift()!.resolve("orphan-cleaned")
        }
        await group.drain(1_000)
        detachedCount = 0
        lastOutcome = opOutcomeRank.noop
        break
      }
    }

    observed.push(
      hasEntry ? 1 : 0,
      settled ? 1 : 0,
      aborted ? 1 : 0,
      activeWaiters.length,
      detachedCount,
      totalStarted,
      totalCoalesced,
      lastOutcome
    )
  }

  return observed
}

describe("remote cache circuit & operation group against Lean 4 specification", () => {
  it("keeps the Lean golden vectors current and verifies proofs when Lean is installed", () => {
    execFileSync(process.execPath, ["spec/lean/remote_cache/check.mjs", "--test"], {
      cwd: new URL("../", import.meta.url),
      timeout: 110_000,
      stdio: "inherit"
    })
  }, 120_000)

  it("matches Lean RemoteCircuit.vectors across real openCache / RemoteStore executions", async () => {
    const traceWriteDeniedPreservesReads: ReadonlyArray<CircuitAction> = [
      { kind: "findMissingDenied" },
      { kind: "getMetadataOk" },
      { kind: "putEntry", status: "ok200", withCobuildLease: false },
      { kind: "blobUploadDenied" }
    ]

    const traceFindMissingThresholdAndReset: ReadonlyArray<CircuitAction> = [
      { kind: "findMissingTimeout" },
      { kind: "findMissingTimeout" },
      { kind: "findMissingOk" },
      { kind: "findMissingTimeout" },
      { kind: "findMissingTimeout" },
      { kind: "findMissingBusy" },
      { kind: "findMissingTimeout" },
      { kind: "getMetadataOk" }
    ]

    const traceCobuildAndHydrateAbort: ReadonlyArray<CircuitAction> = [
      { kind: "putEntry", status: "conflict409", withCobuildLease: false },
      { kind: "putEntry", status: "precondition412", withCobuildLease: true },
      { kind: "beginHydrate", siblings: 3 },
      { kind: "downloadOk" },
      { kind: "downloadDegrade" },
      { kind: "endHydrate" }
    ]

    const traceSplitCredsReadOnly: ReadonlyArray<CircuitAction> = [
      { kind: "configureCreds", splitCreds: true, hasWriteTok: false },
      { kind: "putEntry", status: "ok200", withCobuildLease: false },
      { kind: "getMetadataOk" },
      { kind: "putEntry", status: "precondition412", withCobuildLease: false },
      { kind: "configureCreds", splitCreds: true, hasWriteTok: true },
      { kind: "putEntry", status: "precondition412", withCobuildLease: false },
      { kind: "getMetadataOk" }
    ]

    const observed = [
      ...(await runCircuitTraceAgainstRealCache(traceWriteDeniedPreservesReads)),
      ...(await runCircuitTraceAgainstRealCache(traceFindMissingThresholdAndReset)),
      ...(await runCircuitTraceAgainstRealCache(traceCobuildAndHydrateAbort)),
      ...(await runCircuitTraceAgainstRealCache(traceSplitCredsReadOnly))
    ]
    expect(observed).toEqual(fixture.remotecircuit)
  }, 30_000)

  it("matches Lean OperationGroup.vectors against createSharedOperationGroup", async () => {
    const traceCoalesceAndPatientWaiter: ReadonlyArray<GroupAction> = [
      { kind: "join", preAborted: false, preBudgetExpired: true },
      { kind: "join", preAborted: true, preBudgetExpired: false },
      { kind: "join", preAborted: false, preBudgetExpired: false },
      { kind: "join", preAborted: false, preBudgetExpired: false },
      { kind: "waiterDetach" },
      { kind: "promiseSettle" },
      { kind: "waiterDetach" },
      { kind: "waiterResolve" }
    ]

    const traceLastWaiterOrphanAbortAndRejoin: ReadonlyArray<GroupAction> = [
      { kind: "join", preAborted: false, preBudgetExpired: false },
      { kind: "join", preAborted: false, preBudgetExpired: false },
      { kind: "waiterDetach" },
      { kind: "waiterDetach" },
      { kind: "join", preAborted: false, preBudgetExpired: false },
      { kind: "promiseSettle" },
      { kind: "waiterResolve" },
      { kind: "drainDetached" }
    ]

    const observed = [
      ...(await runOperationGroupTrace(traceCoalesceAndPatientWaiter)),
      ...(await runOperationGroupTrace(traceLastWaiterOrphanAbortAndRejoin))
    ]
    expect(observed).toEqual(fixture.operationgroup)
  })

  it("regression (Cache.ts:2091): aborts sibling CAS hydration downloads immediately when a blob download degrades the store", async () => {
    const root = await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smithers-hydrate-degrade-abort-"))
    const d1 = sha256(Buffer.from("blob-a"))
    const d2 = sha256(Buffer.from("blob-b"))
    let siblingAborted = false
    let siblingAbortReason: unknown
    const d2Started = makeGate<void>()

    const warnings: Array<string> = []
    const entry = buildCasResult("degrade-hydrate-key", [d1, d2])

    const customFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const path = new URL(url).pathname
      if (path === `/ac/${encodeURIComponent(entry.key)}`) {
        return new Response(JSON.stringify(entry), { status: 200 })
      }
      if (path === `/cas/${d1}`) {
        await d2Started.promise
        return new Response(null, { status: 500 })
      }
      if (path === `/cas/${d2}`) {
        d2Started.resolve()
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            siblingAborted = true
            siblingAbortReason = init.signal?.reason
            reject(init.signal?.reason ?? new Error("aborted"))
          }, { once: true })
        })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch

    const cache = await openCache({
      workspaceRoot: root,
      endpoint: "https://remote-cache.example",
      fetch: customFetch,
      warn: (line) => warnings.push(line),
      adaptiveRestore: { mode: "off", persist: false }
    })

    try {
      const startedAt = performance.now()
      const got = await cache.get(entry.key)
      const elapsedMs = performance.now() - startedAt
      expect(got).toBeNull()
      expect(siblingAborted).toBe(true)
      expect(siblingAbortReason).toBeDefined()
      expect(elapsedMs).toBeLessThan(2_000)
      expect(warnings).toEqual(["smthrs: remote cache disabled after a failure: GET returned HTTP 500"])
    } finally {
      await cache.close()
      await Fs.rm(root, { recursive: true, force: true })
    }
  })

  it("regression (Cache.ts:2091): second concurrent download failure after abortReason or hydrationFailed does not re-abort", async () => {
    const root = await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smithers-hydrate-second-fail-"))
    const d1 = sha256(Buffer.from("blob-x"))
    const d2 = sha256(Buffer.from("blob-y"))
    const entry = buildCasResult("double-fail-hydrate", [d1, d2])
    const bothStarted = { count: 0, gate: makeGate<void>() }

    const customFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const path = new URL(url).pathname
      if (path === `/ac/${encodeURIComponent(entry.key)}`) {
        return new Response(JSON.stringify(entry), { status: 200 })
      }
      if (path === `/cas/${d1}` || path === `/cas/${d2}`) {
        bothStarted.count += 1
        if (bothStarted.count === 2) bothStarted.gate.resolve()
        await bothStarted.gate.promise
        return new Response(null, { status: 404 })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch

    const cache = await openCache({
      workspaceRoot: root,
      endpoint: "https://remote-cache.example",
      fetch: customFetch,
      warn: () => undefined,
      adaptiveRestore: { mode: "off", persist: false }
    })

    try {
      expect(await cache.get(entry.key)).toBeNull()
    } finally {
      await cache.close()
      await Fs.rm(root, { recursive: true, force: true })
    }
  })

  it("regression (Cache.ts:1929): concurrent independent restore does not retry 429 once another restore degraded the store", async () => {
    const root = await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smithers-concurrent-restore-429-"))
    const d500 = sha256(Buffer.from("blob-500"))
    const d429 = sha256(Buffer.from("blob-429"))
    const e500 = buildCasResult("key-500", [d500])
    const e429 = buildCasResult("key-429", [d429])
    const d500Arrived = makeGate<void>()
    const d429Arrived = makeGate<void>()
    const warnings: Array<string> = []
    let calls429 = 0

    const customFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const path = new URL(url).pathname
      if (path === `/ac/${encodeURIComponent(e500.key)}`) return new Response(JSON.stringify(e500), { status: 200 })
      if (path === `/ac/${encodeURIComponent(e429.key)}`) return new Response(JSON.stringify(e429), { status: 200 })
      if (path === `/cas/${d500}`) {
        d500Arrived.resolve()
        await d429Arrived.promise
        return new Response(null, { status: 500 })
      }
      if (path === `/cas/${d429}`) {
        calls429 += 1
        d429Arrived.resolve()
        await new Promise((resolve) => setTimeout(resolve, 40))
        return new Response(null, { status: 429 })
      }
      return new Response(null, { status: 404 })
    }) as typeof globalThis.fetch

    const cache = await openCache({
      workspaceRoot: root,
      endpoint: "https://remote-cache.example",
      fetch: customFetch,
      warn: (line) => warnings.push(line),
      adaptiveRestore: { mode: "off", persist: false }
    })

    try {
      const [r1, r2] = await Promise.all([cache.get(e500.key), cache.get(e429.key)])
      expect(r1).toBeNull()
      expect(r2).toBeNull()
      expect(calls429).toBe(1)
      expect(warnings[0]).toBe("smthrs: remote cache disabled after a failure: GET returned HTTP 500")
      expect(warnings.filter((line) => line.includes("disabled"))).toHaveLength(1)
    } finally {
      await cache.close()
      await Fs.rm(root, { recursive: true, force: true })
    }
  })

  it("covers all pure RemoteCacheCircuit transitions, warning latches, and findMissing constants", () => {
    const state = createRemoteCircuitState()
    expect(findMissingTimeoutLimit).toBe(3)
    expect(canReadRemote(state)).toBe(true)
    expect(canPublishRemote(state)).toBe(true)

    expect(recordFindMissingOutcome(state, "aborted")).toBe("degrade")
    expect(recordFindMissingOutcome(state, 500)).toBe("degrade")
    expect(recordFindMissingOutcome(state, 401)).toBe("denied")
    expect(recordFindMissingOutcome(state, 403)).toBe("denied")
    expect(recordFindMissingOutcome(state, 429)).toBe("busy")
    expect(recordFindMissingOutcome(state, "timeout")).toBe("slow")
    expect(recordFindMissingOutcome(state, "timeout")).toBe("slow")
    expect(recordFindMissingOutcome(state, 200)).toBe("ok")
    expect(state.findMissingTimeouts).toBe(0)
    expect(recordFindMissingOutcome(state, "timeout")).toBe("slow")
    expect(recordFindMissingOutcome(state, "timeout")).toBe("slow")
    expect(recordFindMissingOutcome(state, "timeout")).toBe("degrade_timeout")

    expect(recordPutEntryStatus(200, false)).toBe("published")
    expect(recordPutEntryStatus(201, false)).toBe("published")
    expect(recordPutEntryStatus("lease_lost", false)).toBe("lease_lost")
    expect(recordPutEntryStatus(412, true)).toBe("lease_lost")
    expect(recordPutEntryStatus(412, false)).toBe("degrade")
    expect(recordPutEntryStatus(401, false)).toBe("denied")
    expect(recordPutEntryStatus(403, true)).toBe("denied")
    expect(recordPutEntryStatus(429, false)).toBe("busy")
    expect(recordPutEntryStatus(409, false)).toBe("conflict")
    expect(recordPutEntryStatus(500, false)).toBe("degrade")

    expect(recordLimitWarning(state)).toBe(true)
    expect(recordLimitWarning(state)).toBe(false)
    expect(recordSlowWarning(state)).toBe(true)
    expect(recordSlowWarning(state)).toBe(false)
    expect(recordBusyWarning(state)).toBe(true)
    expect(recordBusyWarning(state)).toBe(false)
    expect(recordConflictWarning(state)).toBe(true)
    expect(recordConflictWarning(state)).toBe(false)
    expect(recordPublishDenied(state)).toBe(true)
    expect(recordPublishDenied(state)).toBe(false)
    expect(canPublishRemote(state)).toBe(false)
    expect(canReadRemote(state)).toBe(true)
    expect(recordDegrade(state)).toBe(true)
    expect(recordDegrade(state)).toBe(false)
    expect(canReadRemote(state)).toBe(false)
    expect(canPublishRemote(state)).toBe(false)

    expect(shouldAbortHydrationSiblings(false, false)).toBe(true)
    expect(shouldAbortHydrationSiblings(true, false)).toBe(false)
    expect(shouldAbortHydrationSiblings(false, true)).toBe(false)
    expect(shouldAbortHydrationSiblings(true, true)).toBe(false)
  })
})
