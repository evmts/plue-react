import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Schema from "effect/Schema"
import { memory } from "../bench/harness.ts"
import * as Capacity from "../src/capacity.ts"

/** A call that sleeps, records its edges, and then answers with its id or fails with it. */
const fields = { id: Schema.String, ms: Schema.Number, fail: Schema.optional(Schema.Boolean), after: Schema.optional(Schema.Unknown) }
export const Step = Action.make("test/step", { payload: fields, success: Schema.String, error: Schema.String })
export const Review = Action.make("test/review", { payload: fields, success: Schema.String, error: Schema.String })
export const Child = Flow.make("test/child", { payload: { id: Schema.String }, success: Schema.String, error: Schema.String, body: ({ id }) => Step.call({ id, ms: 1 }) })

export interface Seen {
  readonly log: ReadonlyArray<readonly [edge: "start" | "end" | "cut", id: string]>
  readonly peak: number
  readonly started: ReadonlyArray<string>
  readonly exit: Exit.Exit<any, any>
  readonly failure: string
}

export interface RunOptions {
  readonly wired?: "capacity" | "plain"
  readonly layer?: Capacity.LayerOptions
}

export const flowOf = (node: () => Node.Any) =>
  Flow.make("test/flow", { payload: { input: Schema.Unknown }, success: Schema.Unknown, error: Schema.Unknown, body: node } as any) as Flow.Flow<any, any, any, any, any>

export const run = async (node: () => Node.Any, options: RunOptions = {}): Promise<Seen> => {
  const log: Array<readonly ["start" | "end" | "cut", string]> = []
  let live = 0, peak = 0
  const step = ({ fail, id, ms }: { readonly id: string; readonly ms: number; readonly fail?: boolean | undefined }) =>
    Effect.gen(function*() {
      log.push(["start", id])
      live += 1
      peak = Math.max(peak, live)
      yield* Effect.sleep(ms).pipe(Effect.onInterrupt(() => Effect.sync(() => { live -= 1; log.push(["cut", id]) })))
      live -= 1
      log.push(["end", id])
      return fail === true ? yield* Effect.fail(id) : id
    })
  const flow = flowOf(node)
  const layer = Layer.mergeAll(
    options.wired === "plain" ? Interpreter.layer(flow) : Capacity.layer(flow, options.layer),
    Interpreter.layer(Child),
    Step.toLayer(step),
    Review.toLayer(step)
  ).pipe(Layer.provideMerge(Action.layerImplementations), Layer.provideMerge(memory))
  const exit = await Effect.runPromise(
    flow.execute({ input: null }, { executionId: "test-1" }).pipe(
      Effect.provide(layer as Layer.Layer<any>),
      Effect.scoped,
      Effect.provide(Logger.layer([])),
      Effect.timeout(20_000),
      Effect.exit
    ) as Effect.Effect<Exit.Exit<any, any>>
  )
  return {
    log,
    peak,
    started: log.filter(([edge]) => edge === "start").map(([, id]) => id),
    exit,
    failure: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""
  }
}

export const value = (seen: Seen): any => {
  if (Exit.isFailure(seen.exit)) throw new Error(seen.failure)
  return JSON.parse(JSON.stringify(seen.exit.value))
}

/** A small seeded generator, so a failing case can be named and replayed. */
export const seeded = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (state + 0x9e3779b9) | 0
    // Scrambled, because neighbouring seeds must not start with the same draws.
    let mixed = Math.imul(state ^ (state >>> 16), 0x45d9f3b)
    mixed = Math.imul(mixed ^ (mixed >>> 15), 0x2c1b3c6d)
    return ((mixed ^ (mixed >>> 16)) >>> 0) % below
  }
}
