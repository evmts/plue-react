/**
 * Runs one input through one arm on a real engine and reads the result off the
 * calls themselves. The member is a stand-in that sleeps for the card's time;
 * no model is ever called.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as FlowEngine from "@smthrs/engine/FlowEngine"
import { Action, Flow, Graph, Interpreter } from "@smthrs/flow"
import { Bounded, Kanban } from "@smthrs/patterns"
import { TestNodeRuntime } from "@smthrs/platform-node"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Schema from "effect/Schema"
import { board, finishFirst } from "../src/board.ts"
import * as Capacity from "../src/capacity.ts"
import { lanes, rolling } from "../src/topology.ts"
import type { Card, Input } from "./inputs.ts"

export type Arm = "today" | "lanes" | "rolling" | "capacity"
export const arms: ReadonlyArray<Arm> = ["today", "lanes", "rolling", "capacity"]

export const Work = Action.make("bench/work", {
  payload: { column: Schema.String, item: Schema.Unknown, previous: Schema.optional(Schema.Unknown) },
  success: Schema.Unknown,
  error: Schema.Unknown
})

export interface Event {
  readonly at: number
  readonly edge: "start" | "end"
  readonly card: string
  readonly column: string
  readonly rejected: boolean
}

/** What the stand-in answers. Pure, so every arm must settle with the same record. */
export const answer = (card: Card, column: string, previous: unknown): string => `${card.id}/${column}<${String(previous ?? "")}>`

const work = (columns: ReadonlyArray<string>, events: Array<Event>) =>
  Work.toLayer(({ column, item, previous }) =>
    Effect.gen(function*() {
      const card = item as Card
      const rejected = card.reject === column
      const mark = (edge: "start" | "end") =>
        events.push({ at: performance.now(), edge, card: card.id, column, rejected })
      mark("start")
      const ms = card.ms[columns.indexOf(column)]!
      if (ms > 0) yield* Effect.sleep(ms).pipe(Effect.onInterrupt(() => Effect.sync(() => mark("end"))))
      mark("end")
      return rejected ? yield* Effect.fail({ reason: `rejected ${card.id}` }) : answer(card, column, previous)
    })
  )

/** The one-column form: arbitrary nodes in a record, as `Bounded.all` takes them. */
export const fanOut = (name: string, input: Input, bounded: (members: Readonly<Record<string, Node.Any>>) => Node.Any) =>
  Flow.make(name, {
    payload: { input: Schema.Unknown },
    success: Schema.Unknown,
    error: Schema.Unknown,
    body: Node.capture({ input: input.name }, () =>
      bounded(Object.fromEntries(input.cards.map((card) => [
        card.id,
        Work.call({ column: input.columns[0]!, item: card, previous: undefined })
      ]))))
  } as any) as Flow.Flow<any, any, any, any, any>

/** `today` is always the published package: `Bounded.all` for one column, `Kanban.make` for more. */
export const declare = (arm: Arm, input: Input, width = input.width): Flow.Flow<any, any, any, any, any> => {
  const columns = input.columns.map((name) => ({ name, flow: Work as any }))
  const single = input.columns.length === 1
  const flat = (bounded: (members: Readonly<Record<string, Node.Any>>) => Node.Any) =>
    single ? fanOut(`bench/${arm}`, input, bounded) : board({ name: `bench/${arm}`, columns, items: input.cards }, bounded)
  switch (arm) {
    case "today":
      return single
        ? fanOut("bench/today", input, (members) => Bounded.all(members as any, { concurrency: width }))
        : Kanban.make({ name: "bench/today", columns, items: input.cards, concurrency: width }) as any
    case "lanes":
      return flat((members) => lanes(members, width))
    case "rolling":
      return flat((members) => rolling(members, width))
    case "capacity":
      return flat(single
        ? (members) => Capacity.within({ calls: width }, Node.all(members as any))
        : finishFirst({ calls: width }))
  }
}

export const memory = FlowEngine.layerMemory.pipe(Layer.provideMerge(NodeCrypto.layer))
export const sqlite = (file: string) => TestNodeRuntime.durableEngine(file, "bench")

export const wire = (
  arm: Arm,
  flow: Flow.Flow<any, any, any, any, any>,
  columns: ReadonlyArray<string>,
  engine: Layer.Layer<any, any, any>,
  events: Array<Event>,
  options?: Capacity.LayerOptions
) =>
  Layer.mergeAll(
    arm === "capacity" ? Capacity.layer(flow, options) : Interpreter.layer(flow),
    work(columns, events)
  ).pipe(Layer.provideMerge(Action.layerImplementations), Layer.provideMerge(engine as any)) as Layer.Layer<any>

/** Reads widths off the event log by sweeping it. Shares no code with the pool. */
export const observe = (events: ReadonlyArray<Event>, columns: ReadonlyArray<string>) => {
  let calls = 0, live = 0, peak = 0
  const open = new Set<string>()
  let openPeak = 0
  let firstFinished: number | undefined
  for (const event of events) {
    if (event.edge === "start") {
      calls += 1
      live += 1
      peak = Math.max(peak, live)
      open.add(event.card)
      openPeak = Math.max(openPeak, open.size)
    } else {
      live -= 1
      if (event.rejected || event.column === columns.at(-1)) open.delete(event.card)
      if (!event.rejected && event.column === columns.at(-1)) firstFinished ??= event.at
    }
  }
  return { calls, peak, openPeak, firstFinished }
}

export interface Measured {
  readonly makespan: number
  readonly firstFinished: number
  readonly calls: number
  readonly peak: number
  readonly openPeak: number
  readonly nodes: number
  /** Every `card/column` in the order it ended. */
  readonly ended: ReadonlyArray<string>
  readonly value: unknown
}

export const measure = async (arm: Arm, input: Input, engine: Layer.Layer<any, any, any>): Promise<Measured> => {
  const flow = declare(arm, input)
  const events: Array<Event> = []
  const run = Effect.gen(function*() {
    const began = performance.now()
    const value = yield* flow.execute({ input: null }, { executionId: `${arm}-1` })
    return { value, began, ended: performance.now() }
  }).pipe(
    Effect.provide(wire(arm, flow, input.columns, engine, events)),
    Effect.scoped,
    Effect.provide(Logger.layer([]))
  )
  const { began, ended, value } = await Effect.runPromise(run as Effect.Effect<{ value: unknown; began: number; ended: number }>)
  const seen = observe(events, input.columns)
  return {
    makespan: ended - began,
    firstFinished: (seen.firstFinished ?? ended) - began,
    calls: seen.calls,
    peak: seen.peak,
    openPeak: seen.openPeak,
    nodes: Graph.nodes(Graph.build(flow, { input: null })).length,
    ended: events.filter((event) => event.edge === "end").map((event) => `${event.card}/${event.column}`),
    value: JSON.parse(JSON.stringify(value))
  }
}
