import { LiveQuery } from "@smthrs/effect-tanstack-db"
import { Effect, Exit, Fiber, Latch, Option, Schedule, Schema, Scope, Stream, Tracer } from "effect"
import { expect, test } from "vitest"
import { ElectricCollection, ShapeSource } from "../src/index.ts"
import { eviction } from "../src/internal/Eviction.ts"
import { requests } from "../src/internal/Request.ts"

const url = "https://electric.test/v1/shape"
const headers = {
  "electric-handle": "shape",
  "electric-offset": "5_0",
  "electric-schema": JSON.stringify({ id: { type: "text" } }),
  "content-type": "application/json"
}
const change = { key: "k", value: { id: "�" }, headers: { operation: "insert" } }
const log = JSON.stringify([change, { headers: { control: "up-to-date" } }])
const metadata = { snapshot_mark: 1, xmin: "1", xmax: "2", xip_list: [] }
const snapshot = JSON.stringify({ metadata, data: [change] })

const make = (source: ShapeSource.Source, retry = Schedule.spaced("1 hour")) =>
  ElectricCollection.make({
    id: `notes:${crypto.randomUUID()}`,
    schema: Schema.Struct({ id: Schema.String }),
    getKey: (row) => row.id,
    shape: { url, params: { table: "notes" } },
    retry
  }).pipe(Effect.provideService(ShapeSource.ShapeSource, source))

test.each([503, 429])("cancels an open %i and reconnects from the same offset", async (status) => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      let cancelled = false
      const offsets: Array<string | null> = []
      const waiting = yield* Latch.make(false)
      const resent = yield* Latch.make(false)
      const collection = yield* make({
        request: (input) =>
          Effect.suspend(() => {
            offsets.push(new URL(input).searchParams.get("offset"))
            if (offsets.length > 1) return Effect.andThen(resent.open, Effect.never)
            return Effect.succeed(
              new Response(
                new ReadableStream({
                  start: (controller) => controller.enqueue(Uint8Array.of(1)),
                  cancel: () => {
                    cancelled = true
                    // Even a producer that never finishes cancelling must not block the policy.
                    return new Promise<void>(() => {})
                  }
                }),
                { status }
              )
            )
          })
      }, Schedule.spaced("1 hour").pipe(Schedule.modifyDelay(({ duration }) => Effect.as(waiting.open, duration))))
      const failed = yield* collection.sync.pipe(
        Stream.filter((event) => event._tag === "Failed"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true })
      )
      collection.tanstack.startSyncImmediate()
      yield* waiting.await
      expect(Option.getOrThrow(yield* Fiber.join(failed))).toEqual({ _tag: "Failed", status })
      expect(cancelled).toBe(true)
      expect(offsets).toEqual(["-1"])
      yield* Effect.yieldNow
      yield* collection.reconnect
      yield* resent.await
      expect(offsets).toEqual(["-1", "-1"])
    })).pipe(Effect.timeout("3 seconds"))
  )
})

test("a failed or refused subset cannot invalidate the last accepted live cursor", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const live = new Response(null, { status: 204, headers: { ...headers, "electric-cursor": "7" } })
    const accepted: Array<unknown> = []
    const events: Array<ElectricCollection.SyncEvent> = []
    let cancelled = false
    const unavailable = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true
          throw new Error("producer already stopped")
        }
      }),
      { status: 503 }
    )
    const replies = [
      live,
      unavailable,
      new Response(null, { status: 403 }),
      new Response(null, { status: 204, headers })
    ]
    const { request } = yield* requests(
      { id: "live", retry: Schedule.recurs(0) },
      { request: () => Effect.sync(() => replies.shift()!) },
      (event) => Effect.sync(() => events.push(event)),
      (cursor) => accepted.push(cursor)
    )
    const poll = `${url}?live=true&offset=5_0`
    expect(yield* request(poll, {})).toBe(live)
    for (const status of [503, 403]) {
      expect((yield* request(`${url}?subset__limit=1`, {})).status).toBe(status)
    }
    expect(cancelled).toBe(true)
    // A schema header cannot replace a live cursor, even on a bodyless poll.
    expect(yield* Effect.flip(request(poll, {}))).toMatchObject({ _tag: "Unreadable", bytes: 0 })
    expect(accepted).toEqual([{ handle: "shape", offset: "5_0" }])
    expect(events).toEqual([
      { _tag: "Sent" },
      { _tag: "Succeeded" },
      { _tag: "Sent" },
      { _tag: "Failed", status: 503 },
      { _tag: "Sent" },
      { _tag: "Sent" }
    ])
  }))
})

test("progressive queries can read a subset before the log installs, without certifying it", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const release = yield* Latch.make(false)
      const subset = yield* Latch.make(false)
      const collection = yield* ElectricCollection.make({
        id: crypto.randomUUID(),
        schema: Schema.Struct({ id: Schema.String }),
        getKey: (row) => row.id,
        shape: { url, params: { table: "notes" } },
        syncMode: "progressive",
        onValidatedResponse: (response) => response.headers.has("electric-snapshot") ? subset.open : Effect.void
      }).pipe(Effect.provideService(ShapeSource.ShapeSource, {
        request: (input) => {
          const query = new URL(input).searchParams
          if ([...query.keys()].some((name) => name.startsWith("subset__"))) {
            return Effect.succeed(new Response(snapshot, { headers: { ...headers, "electric-snapshot": "true" } }))
          }
          if (query.has("live")) return Effect.never
          return Effect.as(release.await, new Response(log, { headers: { ...headers, "electric-up-to-date": "" } }))
        }
      }))
      const applied = yield* collection.currentApplied.pipe(Effect.forkScoped({ startImmediately: true }))
      const first = yield* LiveQuery.make((q) =>
        q.from({ note: collection.tanstack }).orderBy(({ note }) => note.id).limit(1)
      )
      const loaded = yield* first.preload.pipe(Effect.forkScoped)
      yield* subset.await
      yield* collection.awaitRow((row) => row.id === change.value.id, "1 second")
      expect(applied.pollUnsafe()).toBeUndefined()
      yield* release.open
      yield* Fiber.join(loaded)
      expect((yield* first.toArray).map((row) => row.id)).toEqual([change.value.id])
      yield* Fiber.join(applied)
      yield* collection.currentApplied
      expect(collection.tanstack.size).toBe(1)
    })).pipe(Effect.timeout("3 seconds"))
  )
})

test.each([
  ["whole", snapshot],
  ["truncated", snapshot.slice(0, -1)],
  ["missing metadata", JSON.stringify({ data: [] })],
  ["invalid metadata", JSON.stringify({ metadata: { ...metadata, xmin: "bad" }, data: [] })],
  ["missing value", JSON.stringify({ metadata, data: [{ key: "k", headers: change.headers }] })],
  ["not a snapshot", log]
])("progressive %s body waits for validation and leaves the log receipt intact", async (scenario, body) => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      let complete!: () => void
      const reading = yield* Latch.make(false)
      const events: Array<string> = []
      const accepted: Array<unknown> = []
      const validated: Array<Response> = []
      const subset = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            complete = () => {
              controller.enqueue(new TextEncoder().encode(body))
              controller.close()
            }
            Latch.openUnsafe(reading)
          }
        }, { highWaterMark: 0 })
      )
      const { request } = yield* requests(
        {
          id: "progressive",
          onValidatedResponse: (response) => Effect.sync(() => void validated.push(response))
        },
        {
          request: (input) => Effect.succeed(input.includes("subset__") ? subset : new Response(log, { headers }))
        },
        (event) => Effect.sync(() => events.push(event._tag)),
        (cursor) => accepted.push(cursor)
      )
      const pending = yield* request(`${url}?subset__limit=1`, {}).pipe(Effect.result, Effect.forkScoped)
      yield* reading.await
      expect(events).toEqual(["Sent"])
      expect(validated).toEqual([])
      expect(pending.pollUnsafe()).toBeUndefined()
      const full = yield* request(`${url}?offset=-1`, {})
      expect(
        yield* Effect.promise(() => full.text())
      ).toBe(log)
      complete()
      const result = yield* Fiber.join(pending)
      if (scenario === "whole") {
        expect(result._tag).toBe("Success")
        if (result._tag === "Success") expect(yield* Effect.promise(() => result.success.text())).toBe(body)
        expect(validated[1]).toBe(subset)
        expect(events).toEqual(["Sent", "Sent", "Succeeded", "Succeeded"])
      } else {
        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "Unreadable" } })
        expect(events).toEqual(["Sent", "Sent", "Succeeded"])
        expect(validated).toHaveLength(1)
      }
      expect(accepted).toEqual([{ handle: "shape", offset: "5_0" }])
    })).pipe(Effect.timeout("3 seconds"))
  )
})

test("closing during restoration unsubscribes and interrupts all callers of a shared eviction", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const reset = eviction({
        id: "restoring",
        coordinator: undefined,
        stop: () => undefined,
        start: () => {
          throw new Error("No controls were acquired")
        },
        failure: (cause) => new ElectricCollection.SyncFailed({ cause })
      })
      let subscriptions = 0
      const evict = reset.evict(() => {
        subscriptions++
        return () => void subscriptions--
      })
      const first = yield* evict.pipe(Effect.forkScoped({ startImmediately: true }))
      const second = yield* evict.pipe(Effect.forkScoped({ startImmediately: true }))
      expect(subscriptions).toBe(1)
      reset.close()
      expect(subscriptions).toBe(0)
      expect(Exit.hasInterrupts(yield* Fiber.await(first))).toBe(true)
      expect(Exit.hasInterrupts(yield* Fiber.await(second))).toBe(true)
      expect(Exit.hasInterrupts(yield* Effect.exit(evict))).toBe(true)
    })).pipe(Effect.timeout("3 seconds"))
  )
})

test("closing the collection terminates streams and interrupts waits in the parent scope", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const child = yield* Scope.make()
      const collection = yield* Scope.provide(make({ request: () => Effect.never }), child)
      yield* collection.evict
      expect(collection.tanstack.status).toBe("idle")
      const sync = yield* collection.sync.pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }))
      const applied = yield* collection.applied.pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }))
      const waiting = yield* collection.currentApplied.pipe(Effect.forkScoped({ startImmediately: true }))
      collection.tanstack.startSyncImmediate()
      const match = yield* collection.awaitMatch(() => false, "1 minute").pipe(
        Effect.flip,
        Effect.forkScoped({ startImmediately: true })
      )
      yield* Scope.close(child, Exit.void)
      expect(yield* Fiber.join(match)).toBeInstanceOf(ElectricCollection.SyncFailed)
      yield* Fiber.await(sync)
      yield* Fiber.await(applied)
      expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true)
      expect(Exit.hasInterrupts(yield* Effect.exit(collection.currentApplied))).toBe(true)
    })).pipe(Effect.timeout("3 seconds"))
  )
})

test("each stop wait ends as its session is evicted, without a reconnect", async () => {
  const waits: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      if (options.name === "electric.shape.stopped.wait") waits.push(span)
      return span
    }
  })
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const collection = yield* make({ request: () => Effect.succeed(Response.json({}, { status: 403 })) })
      collection.tanstack.startSyncImmediate()
      for (let i = 1; i <= 4; i++) {
        yield* Effect.suspend(() =>
          waits.length === i && waits.slice(0, -1).every((span) => span.status._tag === "Ended")
            ? Effect.void
            : Effect.fail("wait")
        ).pipe(Effect.retry({ schedule: Schedule.spaced("5 millis"), times: 200 }))
        expect(waits.at(-1)!.status._tag).toBe("Started")
        if (i < 4) yield* collection.evict
      }
    })).pipe(Effect.provideService(Tracer.Tracer, tracer))
  )
  expect(waits.every((span) => span.status._tag === "Ended")).toBe(true)
})

test("faults preserve bodyless replies and distinguish a failed read from a failed cancellation", async () => {
  let cancelled = 0
  let calls = 0
  const source: ShapeSource.Source = {
    request: () =>
      Effect.sync(() => {
        calls++
        if (calls === 1) return new Response(null, { status: 204, headers })
        if (calls === 2) {
          return new Response(
            new ReadableStream({
              cancel() {
                cancelled++
                throw new Error("already closed")
              }
            }),
            { headers }
          )
        }
        return new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error("connection dropped"))
            }
          })
        )
      })
  }
  await Effect.runPromise(
    Effect.gen(function*() {
      const faulty = yield* ShapeSource.ShapeSource
      const faults = yield* ShapeSource.Faults
      const send = faulty.request(url, {})
      yield* faults.refuse(403)
      expect((yield* send).status).toBe(403)
      yield* faults.corrupt()
      const idle = yield* send
      expect(idle.status).toBe(204)
      expect(idle.body).toBeNull()
      const corrupt = yield* send
      expect(yield* Effect.promise(() => corrupt.text())).toBe("[{")
      expect(cancelled).toBe(1)
      yield* faults.cut(1)
      expect(yield* Effect.flip(send)).toBeInstanceOf(ShapeSource.RequestFailed)
      const closed = ShapeSource.gated(faulty, Stream.empty)
      const pending = yield* closed.request(url, {}).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      expect(pending.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(pending)
      expect(calls).toBe(3)
    }).pipe(Effect.provide(ShapeSource.layerFaulty()), Effect.provideService(ShapeSource.ShapeSource, source))
  )
})
