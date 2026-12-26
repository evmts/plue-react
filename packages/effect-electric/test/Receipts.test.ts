import { Persistence } from "@smthrs/effect-tanstack-db"
import { BrowserCollectionCoordinator, createBrowserWASQLitePersistence } from "@tanstack/browser-db-sqlite-persistence"
import { Cause, Effect, Exit, Fiber, Latch, Layer, Option, Schema, Stream } from "effect"
import { rmSync } from "node:fs"
import { expect, onTestFinished, test } from "vitest"
import { ElectricCollection, ShapeSource } from "../src/index.ts"
import { databaseFile, eventually, persistenceOn, storedRows } from "./local.ts"

const persisted = (id: string) =>
  ElectricCollection.make({
    id,
    schema: Schema.Struct({ id: Schema.String }),
    getKey: (row) => row.id,
    shape: { url: "https://electric.test/v1/shape", params: { table: "notes" } },
    persist: { schemaVersion: 1 }
  })

test("an unread eviction fails when the first database read fails, and drops its subscription", async () => {
  let rejectRead!: (reason: Error) => void
  let entered = false
  const read = new Promise<never>((_, reject) => {
    rejectRead = reject
  })
  let closed = false
  const broken = Persistence.layer({
    open: () => ({
      execute: () => {
        entered = true
        return read
      },
      close: () => {
        closed = true
      }
    }),
    make: (database) => createBrowserWASQLitePersistence({ database })
  })
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const notes = yield* persisted(crypto.randomUUID())
      const reset = yield* notes.evict.pipe(Effect.forkScoped({ startImmediately: true }))
      yield* eventually(() => entered)
      expect(reset.pollUnsafe()).toBeUndefined()
      rejectRead(new Error("unreadable database"))
      const exit = yield* Fiber.await(reset).pipe(Effect.timeout("3 seconds"))
      expect(Exit.isFailure(exit) && exit.cause.toString()).toContain("SyncFailed")
      const again = yield* Effect.exit(notes.evict).pipe(Effect.timeout("3 seconds"))
      expect(Exit.isFailure(again)).toBe(true)
    })).pipe(
      Effect.provide(broken),
      Effect.provideService(ShapeSource.ShapeSource, { request: () => Effect.never })
    )
  )
  expect(closed).toBe(true)
})

test("a synchronous restore refused during cleanup fails eviction without leaving a waiter", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const notes = yield* persisted(crypto.randomUUID()).pipe(
        Effect.provideService(Persistence.Persistence, { persistence: Option.none() }),
        Effect.provideService(ShapeSource.ShapeSource, { request: () => Effect.never })
      )
      let duringCleanup: Exit.Exit<void> | undefined
      const off = notes.tanstack._onCleanupStart(() => {
        duringCleanup = Effect.runSyncExit(notes.evict)
      })
      yield* Effect.promise(() => notes.tanstack.cleanup())
      off()
      expect(duringCleanup && Exit.isFailure(duringCleanup) && Cause.squash(duringCleanup.cause))
        .toBeInstanceOf(ElectricCollection.SyncFailed)
      yield* notes.evict
      expect(notes.tanstack.size).toBe(0)
    })).pipe(Effect.timeout("3 seconds"))
  )
})

const source = (empty: boolean): ShapeSource.Source => ({
  request: (input) => {
    if (new URL(input).searchParams.has("live")) return Effect.never
    return Effect.succeed(Response.json([
      ...(empty ? [] : [{ key: "k", value: { id: "k" }, headers: { operation: "insert" } }]),
      { headers: { control: "up-to-date" } }
    ], {
      headers: {
        "electric-handle": "notes",
        "electric-offset": "5_0",
        "electric-schema": JSON.stringify({ id: { type: "text" } }),
        "electric-up-to-date": ""
      }
    }))
  }
})

const deviceFile = () => {
  const path = databaseFile()
  onTestFinished(() => rmSync(path, { force: true }))
  return path
}

test.each([false, true])("a watcher must decode the installed log (empty=%s)", async (empty) => {
  const path = deviceFile()
  const device = crypto.randomUUID()
  const id = crypto.randomUUID()
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const open = (service: ShapeSource.Source) =>
        Effect.gen(function*() {
          const persistence = yield* Layer.build(persistenceOn(path, device))
          return yield* persisted(id).pipe(
            Effect.provide(persistence),
            Effect.provideService(ShapeSource.ShapeSource, service)
          )
        })
      const writer = yield* open(source(empty))
      yield* writer.preload
      yield* writer.currentApplied
      const release = yield* Latch.make(false)
      const watcher = yield* open(ShapeSource.gated(source(empty), Stream.fromEffect(Effect.as(release.await, true))))
      yield* watcher.restored
      expect(watcher.tanstack.size).toBe(empty ? 0 : 1)
      const waiting = yield* watcher.currentApplied.pipe(Effect.forkScoped({ startImmediately: true }))
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* release.open
      yield* watcher.preload
      yield* Fiber.join(waiting)
      yield* watcher.currentApplied
      expect(watcher.tanstack.has("k")).toBe(!empty)
    })).pipe(Effect.timeout("5 seconds"))
  )
})

test("an eviction during the first durable commit cannot certify the retired batch", async () => {
  const path = deviceFile()
  const device = crypto.randomUUID()
  const id = crypto.randomUUID()
  let release!: () => void
  let entered = false
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  class Delayed extends BrowserCollectionCoordinator {
    override async requestApplyCommittedTx(
      ...args: Parameters<BrowserCollectionCoordinator["requestApplyCommittedTx"]>
    ) {
      entered = true
      await held
      return super.requestApplyCommittedTx(...args)
    }
  }
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      let serving = true
      const notes = yield* persisted(id).pipe(Effect.provideService(ShapeSource.ShapeSource, {
        request: (url, init) => serving ? source(false).request(url, init) : Effect.never
      }))
      const applied = yield* notes.currentApplied.pipe(Effect.forkScoped({ startImmediately: true }))
      try {
        notes.tanstack.startSyncImmediate()
        yield* eventually(() => entered)
        serving = false
        const reset = yield* notes.evict.pipe(Effect.forkScoped({ startImmediately: true }))
        expect(reset.pollUnsafe()).toBeUndefined()
        release()
        yield* Fiber.join(reset)
        expect(notes.tanstack.size).toBe(0)
        expect(storedRows(path, id)).toBe(0)
        expect(applied.pollUnsafe()).toBeUndefined()
      } finally {
        release()
      }
    })).pipe(
      Effect.provide(persistenceOn(path, device, () => new Delayed({ dbName: device }))),
      Effect.timeout("5 seconds")
    )
  )
})
