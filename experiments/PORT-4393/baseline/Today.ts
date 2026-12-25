/**
 * What a person can build with `@smthrs/triggers` now, run on the package's
 * own scheduler, store and webhook door.
 *
 * Two ways exist. A cron trigger starts a polling flow that looks for the
 * situation and starts the real work. Or a webhook starts one run for every
 * event, and each run has to find out for itself whether it matters.
 */
import { Engine, type Row } from "../src/Engine.ts"
import { before, type Event, type Situation, type Start } from "../src/Situation.ts"
import {
  Channels,
  Control,
  DurableWriter,
  Effect,
  Layer,
  next,
  NodeDatabase,
  Redacted,
  Schema,
  TestClock,
  Triggers
} from "./Smithers.ts"

const { Scheduler, SqlTriggerStore, TriggerStore, Webhook } = Triggers

export interface Polled {
  readonly starts: Array<Start & { readonly startedAt: number }>
  /** Runs of the polling flow. */
  readonly polls: number
  /** The ones that found nothing. */
  readonly idle: number
  /** Milliseconds the package spent on each tick, polling flow excluded. */
  readonly tickMs: Array<number>
}

/**
 * One cron trigger, one polling flow for every situation. The poll is as good
 * as a poll can be: it takes everything new since the last one in the order it
 * happened, finds exactly what the matcher finds in it, and costs nothing.
 * Only when it looks is the scheduler's.
 */
export const poll = async (
  situations: ReadonlyArray<Situation>,
  rows: ReadonlyArray<Row & { readonly kind: "event" }>,
  options: {
    readonly cron: string
    readonly since: number
    readonly until: number
    /** When a tick looks, after each minute begins. The command line polls each second, so 500 on average. */
    readonly phase?: number
    readonly step?: number
    readonly down?: (now: number) => boolean
    readonly catchUp?: "none" | "one"
  }
): Promise<Polled> => {
  const starts: Polled["starts"] = []
  let polls = 0
  let idle = 0
  let row = 0
  let now = options.since
  let looked = options.since
  let inPoll = 0
  const engine = new Engine(situations, {
    next,
    since: () => options.since,
    onStart: (start) => starts.push({ ...start, startedAt: now })
  })
  const runner = Scheduler.layerNoopRunner({
    start: (input: { readonly idempotencyKey: string }) =>
      Effect.sync(() => {
        const began = performance.now()
        const found = starts.length
        const from = row
        while (row < rows.length && rows[row]!.now <= now) row++
        const fresh = rows.slice(from, row).sort((a, b) => before(a.event, b.event) ? -1 : 1)
        for (const { event } of fresh) engine.ingest(event, Math.max(looked, Math.min(event.at, now)))
        engine.advance(now)
        looked = now
        polls++
        if (starts.length === found) idle++
        inPoll += performance.now() - began
        return input.idempotencyKey
      })
  })
  const database = Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename: ":memory:" }))
  const layer = Layer.mergeAll(SqlTriggerStore.layer.pipe(Layer.provide(database)), runner, TestClock.layer())
  const tickMs: Array<number> = []
  const phase = options.phase ?? 500
  const step = options.step ?? 60_000
  await Effect.runPromise(Effect.gen(function*(): Generator<any, void, any> {
    const store = yield* TriggerStore.TriggerStore
    yield* TestClock.setTime(options.since)
    yield* store.register({
      id: "look-for-situations",
      flowId: "watch/poll",
      input: {},
      cron: options.cron,
      timezone: "UTC",
      overlap: "skip",
      catchUp: options.catchUp ?? "none",
      maxCatchUp: options.catchUp === "one" ? 1 : 0,
      enabled: true
    })
    let since: number | undefined
    for (now = options.since + phase; now <= options.until; now += step) {
      if (options.down?.(now) === true) continue
      yield* TestClock.setTime(now)
      inPoll = 0
      const began = performance.now()
      since = (yield* Scheduler.tick({ since })).watermark
      tickMs.push(performance.now() - began - inPoll)
    }
  }).pipe(Effect.provide(layer)))
  return { starts, polls, idle, tickMs }
}

/** How long one tick takes while `count` triggers wait for tomorrow. */
export const idleTick = async (count: number, ticks: number): Promise<Array<number>> => {
  const database = Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename: ":memory:" }))
  const layer = Layer.mergeAll(
    SqlTriggerStore.layer.pipe(Layer.provide(database)),
    Scheduler.layerNoopRunner(),
    TestClock.layer()
  )
  const begin = Date.parse("2026-01-05T12:00:00.000Z")
  const took: Array<number> = []
  await Effect.runPromise(Effect.gen(function*(): Generator<any, void, any> {
    const store = yield* TriggerStore.TriggerStore
    yield* TestClock.setTime(begin)
    for (let index = 0; index < count; index++) {
      yield* store.register({
        id: `nightly-${index}`,
        flowId: "report",
        input: {},
        cron: `${index % 60} 3 * * *`,
        timezone: "UTC",
        overlap: "skip",
        catchUp: "none",
        maxCatchUp: 0,
        enabled: true
      })
    }
    let since: number | undefined
    for (let tick = 0; tick < ticks; tick++) {
      yield* TestClock.setTime(begin + tick * 1_000)
      const began = performance.now()
      since = (yield* Scheduler.tick({ since })).watermark
      took.push(performance.now() - began)
    }
  }).pipe(Effect.provide(layer)))
  return took
}

/** Runs started when a verified webhook starts one flow for each event. */
export const oneRunEach = async (events: ReadonlyArray<Event>): Promise<number> => {
  let runs = 0
  const unused = () => Effect.die("unused")
  const control = Layer.succeed(
    Control.Control,
    Control.make({
      plan: (input: { readonly flowId: string }) =>
        Effect.sync(() => {
          const envelope = { capabilities: [], flows: [], budget: {} }
          const target = { _tag: "Plan", planId: "plan", digest: "digest", envelope }
          return {
            planId: "plan",
            flowId: input.flowId,
            digest: "digest",
            inputSummary: "",
            envelope,
            deployClass: false,
            nodes: [],
            approval: { target, scope: "run", idempotencyKey: "approval" }
          }
        }),
      run: () => Effect.sync(() => ({ _tag: "Accepted", receiptId: "receipt", runId: `run-${++runs}` })),
      approve: unused,
      deny: unused,
      steer: unused,
      signal: unused,
      cancel: unused,
      resume: unused,
      pause: unused,
      list: unused,
      watch: unused
    })
  )
  const door = Webhook.make({
    name: "events",
    schema: Schema.Struct({ type: Schema.String, at: Schema.Number, data: Schema.Unknown }),
    credential: Redacted.make({ id: "events", name: "events" }),
    verify: () => Effect.void,
    inbound: (payload: unknown) => ({ start: { flowId: "watch/one-event", input: payload } })
  })
  await Effect.runPromise(Effect.gen(function*(): Generator<any, void, any> {
    yield* door.register
    for (const { at, data, id, type } of events) {
      const body = new TextEncoder().encode(JSON.stringify({ type, at, data }))
      yield* door.ingest({ body, headers: {}, idempotencyKey: id })
    }
  }).pipe(Effect.provide(Channels.layerMemory.pipe(Layer.provide(control)))))
  return runs
}
