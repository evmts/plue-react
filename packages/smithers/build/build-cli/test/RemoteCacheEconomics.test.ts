import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  defaultAdaptiveRestoreOptions,
  endpointIdentifier,
  openEconomicsStore
} from "../src/internal/RemoteCacheEconomics.ts"

const roots: Array<string> = []
const workspace = async () => {
  const boundary = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smithers-costs-")))
  roots.push(boundary)
  const cacheBase = Path.join(boundary, ".flows")
  await Fs.mkdir(cacheBase)
  return {
    boundary,
    cacheBase,
    endpointKey: endpointIdentifier("https://cache.example.invalid"),
    policy: { ...defaultAdaptiveRestoreOptions, probeEverySkips: 2 }
  }
}

afterEach(async () => {
  for (const root of roots.splice(0)) await Fs.rm(root, { recursive: true, force: true })
})

const target = "Build"
const label = "//pkg:build"
const hints = { target, label, expectedExecutionMs: 100, maxRestoreWaitMs: 60 }

describe("bounded remote cache recovery", () => {
  it("remembers skips across restarts, resets on a probe and keeps anonymous keys separate", async () => {
    const opts = await workspace()
    const first = await openEconomicsStore(opts)
    first.recordSlowAbort("timeout", undefined, undefined, 100, 0, 0)
    first.recordSlowAbort("another", undefined, undefined, 100, 0, 0)
    expect(first.planPreMetadata("a", hints, 2).action).toBe("skip_slow_restore")
    await Promise.all([first.flush(), first.flush()])
    const second = await openEconomicsStore(opts)
    expect(second.planPreMetadata("b", hints, 2).action).toBe("skip_slow_restore")
    const anonymous = { expectedExecutionMs: 100 }
    expect(second.planPreMetadata("x", anonymous, 2).action).toBe("skip_slow_restore")
    expect(second.planPreMetadata("y", anonymous, 2).action).toBe("skip_slow_restore")
    expect(second.planPreMetadata("z", anonymous, 2).action).toBe("skip_slow_restore")
    expect(second.planPreMetadata("c", hints, 2)).toMatchObject({ action: "proceed", probe: true, budgetMs: 60 })
    await second.flush()
    const third = await openEconomicsStore(opts)
    expect(third.planPreMetadata("d", hints, 2).action).toBe("skip_slow_restore")
    expect(third.planPreMetadata("x", anonymous, 2).action).toBe("skip_slow_restore")
    expect(third.planPreMetadata("x", anonymous, 2)).toMatchObject({ action: "proceed", probe: true })
  })

  it("shares recovery between a skipped download and a metadata retry while respecting elapsed time", async () => {
    const store = await openEconomicsStore(await workspace())
    store.recordPublicationShape("blob", target, label, 4_096, 1)
    store.recordSlowAbort("blob", target, label, 150, 1_024, 1)
    const hydrate = (key: string, elapsed: number) => store.planHydration(key, target, label, 1, elapsed, hints, 2)
    expect(store.planPreMetadata("blob", hints, 2)).toMatchObject({
      action: "skip_slow_restore",
      estimatedBytes: 4_096
    })
    expect(hydrate("other", 10).action).toBe("skip_slow_restore")
    expect(hydrate("third", 60)).toMatchObject({ action: "budget_exceeded", budgetMs: 0, probe: false })
    expect(hydrate("third", 20)).toMatchObject({ action: "proceed", probe: true, budgetMs: 40 })
    store.recordRestoreHit("third", target, label, 10, 4_096, 1, true)
    expect(hydrate("next", 10)).toMatchObject({ action: "proceed", probe: false, budgetMs: 50 })
  })

  it("honors caller deadlines in observe mode without spending time on already available blobs", async () => {
    const opts = await workspace()
    const store = await openEconomicsStore({ ...opts, policy: { ...opts.policy, mode: "observe" } })
    expect(store.planHydration("k", target, label, 2, 60, hints, 1).action).toBe("budget_exceeded")
    expect(store.planHydration("k", target, label, 0, 60, hints, 1).action).toBe("proceed")
    expect(store.planHydration("k", target, label, 1, 50, hints, 1).budgetMs).toBe(10)
  })

  it("uses action and key history without borrowing another endpoint's latency", async () => {
    const store = await openEconomicsStore({ ...await workspace(), endpointKey: undefined })
    store.recordConcurrency(8, false)
    store.recordMetadataLatency(500)
    store.recordMetadataLatency(500)
    store.recordBlobDownload(500, 1, 2_048)
    expect(store.warmInitialConcurrency(2, 8)).toBe(2)
    store.recordExecution({ key: "a", target, label, durationMs: 100 })
    store.recordRestoreHit("a", target, label, 250, 0, 1)
    expect(store.planPreMetadata("new", hints, 1).action).toBe("proceed")
    expect(store.planHydration("new", target, label, 1, 5, hints, 1)).toMatchObject({
      action: "skip_slow_restore",
      predictedRestoreMs: 255
    })
    store.recordSlowAbort("b", undefined, undefined, 200, 0, 1)
    expect(store.planPreMetadata("b", { expectedExecutionMs: 100 }, 1)).toMatchObject({
      action: "skip_slow_restore",
      predictedRestoreMs: 300
    })
    store.recordRestoreHit("fresh", target, label, 20, 0, 1, true)
    expect(store.planHydration("other", target, label, 1, 5, hints, 1).action).toBe("proceed")
  })

  it("rejects invalid samples and forgets a consumed miss even when the clock moved backwards", async () => {
    const store = await openEconomicsStore(await workspace())
    store.recordPendingMiss("k", 20)
    expect(store.consumePendingMiss("k", 5)).toBeUndefined()
    expect(store.consumePendingMiss("k", 30)).toBeUndefined()
    store.recordExecution({ key: "k", durationMs: -1 })
    store.recordPublicationShape("k", target, label, -1, 2)
    store.recordPublicationShape("k", target, label, 0, 0)
    store.recordBlobDownload(Number.NaN, 0, 0)
    expect(store.expectedExecutionMs("k")).toBeUndefined()
    expect(store.planHydration("k", target, label, 1, 1, hints, 1)).toMatchObject({
      action: "proceed",
      estimatedBytes: 0,
      predictedRestoreMs: undefined
    })
  })
})

describe("persisted cache timing samples", () => {
  it("keeps recent throttling across processes and drops stale capacity estimates", async () => {
    const opts = await workspace()
    const path = Path.join(opts.cacheBase, "economics.json")
    const store = await openEconomicsStore(opts)
    store.recordConcurrency(2, true)
    await store.flush()
    const reopened = await openEconomicsStore(opts)
    expect(reopened.warmInitialConcurrency(4, 8)).toBe(2)
    const state = JSON.parse(await Fs.readFile(path, "utf8")) as {
      endpoints: Record<string, { updatedAtMs: number; last429AtMs: number; admittedConcurrency: number }>
    }
    const host = state.endpoints[opts.endpointKey]!
    host.last429AtMs = Date.now() - 6 * 60_000
    host.admittedConcurrency = 7
    await Fs.writeFile(path, JSON.stringify(state))
    expect((await openEconomicsStore(opts)).warmInitialConcurrency(4, 8)).toBe(7)
    host.updatedAtMs = Date.now() - 16 * 60_000
    await Fs.writeFile(path, JSON.stringify(state))
    expect((await openEconomicsStore(opts)).warmInitialConcurrency(4, 8)).toBe(4)
  })

  it("preserves good rows and drops malformed entries on the next write", async () => {
    const opts = await workspace()
    const path = Path.join(opts.cacheBase, "economics.json")
    const seed = await openEconomicsStore(opts)
    seed.recordExecution({ key: "valid", target, label, durationMs: 80 })
    seed.recordConcurrency(5, false)
    await seed.flush()
    type Table = Record<string, unknown>
    const read = async () =>
      JSON.parse(await Fs.readFile(path, "utf8")) as {
        endpoints: Table
        keys: Table
        actions: Table
      }
    const state = await read()
    for (const table of [state.endpoints, state.keys, state.actions]) {
      table["a".repeat(32)] = null
      table["b".repeat(32)] = { updatedAtMs: -1 }
      table["invalid"] = Object.values(table)[0]
    }
    await Fs.writeFile(path, JSON.stringify(state))
    const reopened = await openEconomicsStore(opts)
    expect(reopened.warmInitialConcurrency(2, 8)).toBe(5)
    expect(reopened.expectedExecutionMs("valid")).toBe(80)
    expect(reopened.expectedExecutionMs("next", target, label)).toBe(80)
    reopened.recordConcurrency(6, false)
    await reopened.flush()
    const cleaned = await read()
    for (const table of [cleaned.endpoints, cleaned.keys, cleaned.actions]) expect(Object.keys(table)).toHaveLength(1)
  })

  it("starts cold for incompatible formats and can still learn a new action", async () => {
    const opts = await workspace()
    const path = Path.join(opts.cacheBase, "economics.json")
    for (const invalid of [null, { version: 2 }, { version: 1, actions: [] }]) {
      await Fs.writeFile(path, JSON.stringify(invalid))
      const store = await openEconomicsStore(opts)
      expect(store.warmInitialConcurrency(3, 8)).toBe(3)
      expect(store.expectedExecutionMs("a", target, label)).toBeUndefined()
      store.recordExecution({ key: "a", target, label, durationMs: 41 })
      await store.flush()
      expect((await openEconomicsStore(opts)).expectedExecutionMs("b", target, label)).toBe(41)
    }
  })

  it("leaves a newer sample from a second writer intact when an older process flushes", async () => {
    const opts = await workspace()
    const path = Path.join(opts.cacheBase, "economics.json")
    const first = await openEconomicsStore(opts)
    first.recordExecution({ key: "same", durationMs: 10 })
    const next = await openEconomicsStore(opts)
    next.recordExecution({ key: "same", durationMs: 42 })
    await next.flush()
    const state = JSON.parse(await Fs.readFile(path, "utf8")) as { keys: Record<string, { updatedAtMs: number }> }
    Object.values(state.keys)[0]!.updatedAtMs = Date.now() + 1_000
    await Fs.writeFile(path, JSON.stringify(state))
    await first.flush()
    expect((await openEconomicsStore(opts)).expectedExecutionMs("same")).toBe(42)
  })

  it("keeps measurements in memory if the cache directory disappears or cannot accept a rename", async () => {
    const opts = await workspace()
    const path = Path.join(opts.cacheBase, "economics.json")
    await Fs.rmdir(opts.cacheBase)
    const store = await openEconomicsStore(opts)
    store.recordExecution({ key: "local", durationMs: 20 })
    await store.flush()
    expect(store.expectedExecutionMs("local")).toBe(20)
    await Fs.mkdir(path, { recursive: true })
    store.recordExecution({ key: "second", durationMs: 25 })
    await store.flush()
    expect(await Fs.readdir(opts.cacheBase)).toEqual(["economics.json"])
    expect(store.expectedExecutionMs("second")).toBe(25)
  })
})

describe("cache timing file changes during reads", () => {
  it("discards a replaced file and a short read even if the remaining prefix is valid JSON", async () => {
    const opts = await workspace()
    const path = Path.join(opts.cacheBase, "economics.json")
    const original = await openEconomicsStore(opts)
    original.recordExecution({ key: "original", durationMs: 24 })
    await original.flush()
    const data = await Fs.readFile(path)
    const replaced = await openEconomicsStore({
      ...opts,
      measurements: {
        beforeOpen: async (file) => {
          const info = await Fs.lstat(file, { bigint: true })
          await Fs.rename(file, file + ".old")
          await Fs.writeFile(file, data)
          return info
        },
        afterOpen: (handle) => handle.stat({ bigint: true })
      }
    })
    expect(replaced.expectedExecutionMs("original")).toBeUndefined()
    await Fs.appendFile(path, "   ")
    const shortened = await openEconomicsStore({
      ...opts,
      measurements: {
        beforeOpen: (file) => Fs.lstat(file, { bigint: true }),
        afterOpen: async (handle) => {
          const info = await handle.stat({ bigint: true })
          await Fs.truncate(path, data.byteLength)
          return info
        }
      }
    })
    expect(shortened.expectedExecutionMs("original")).toBeUndefined()
    expect((await openEconomicsStore(opts)).expectedExecutionMs("original")).toBe(24)
  })

  it("does not borrow measurements from another workspace or follow a cyclic file", async () => {
    const opts = await workspace()
    const other = await workspace()
    const seed = await openEconomicsStore(other)
    seed.recordExecution({ key: "elsewhere", durationMs: 54 })
    await seed.flush()
    const foreign = await openEconomicsStore({ ...opts, cacheBase: other.cacheBase })
    expect(foreign.expectedExecutionMs("elsewhere")).toBeUndefined()
    foreign.recordExecution({ key: "foreign", durationMs: 79 })
    await foreign.flush()
    expect((await openEconomicsStore(other)).expectedExecutionMs("foreign")).toBeUndefined()
    const path = Path.join(opts.cacheBase, "economics.json")
    await Fs.symlink(path, path)
    const cyclic = await openEconomicsStore(opts)
    cyclic.recordExecution({ key: "local", durationMs: 22 })
    await cyclic.flush()
    expect(await Fs.readlink(path)).toBe(path)
  })

  it("keeps the last good snapshot when the serialized data exceeds the file budget", async () => {
    const opts = await workspace()
    const original = await openEconomicsStore(opts)
    original.recordExecution({ key: "known", durationMs: 18 })
    await original.flush()
    const path = Path.join(opts.cacheBase, "economics.json")
    const saved = await Fs.readFile(path)
    // Exercise the store's own size limit independently of normal endpoint hashing.
    const oversized = await openEconomicsStore({ ...opts, endpointKey: "a".repeat(512 * 1_024) })
    oversized.recordConcurrency(3, false)
    oversized.recordExecution({ key: "known", durationMs: 500 })
    await oversized.flush()
    expect(await Fs.readFile(path)).toEqual(saved)
    expect((await openEconomicsStore(opts)).expectedExecutionMs("known")).toBe(18)
  })

  it("checks metadata again when an anonymous aborted download has no remaining estimate", async () => {
    const store = await openEconomicsStore({ ...await workspace(), endpointKey: undefined })
    const estimate = { expectedExecutionMs: 100 }
    store.recordSlowAbort("k", undefined, undefined, 100, 0, 1)
    expect(store.planPreMetadata("k", estimate, 1).action).toBe("skip_slow_restore")
    expect(store.planPreMetadata("k", estimate, 1)).toMatchObject({ action: "proceed", probe: false })
  })

  it("does not skip a small transfer that fits a revised budget", async () => {
    const store = await openEconomicsStore(await workspace())
    store.recordSlowAbort("k", target, label, 100, 0, 1)
    expect(store.planPreMetadata("k", hints, 2).action).toBe("skip_slow_restore")
    expect(store.planPreMetadata("k", { ...hints, expectedExecutionMs: 2_000 }, 2).action).toBe("proceed")
    expect(store.planPreMetadata("k", { expectedExecutionMs: 2_000 }, 2).action).toBe("proceed")
  })
})
