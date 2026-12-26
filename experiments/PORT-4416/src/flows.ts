/**
 * The workload every host in this experiment runs: ordinary `@smthrs/flow`
 * flows whose executions form trees. Nothing here knows which host drives it.
 *
 * `expected` is an independent oracle: plain arithmetic, no engine.
 */
import * as Capability from "@smthrs/capability/Capability"
import * as CapabilitySet from "@smthrs/capability/CapabilitySet"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node, type Planned } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

/** The declared failure of a leaf that cannot do its work. */
export class Boom extends Schema.TaggedError<Boom>()("tree/Boom", { id: Schema.String }) {}

/** One unit of outside work: waits `ms`, answers `value * value + 1`. */
export const Work = Action.make("tree/Work", {
  payload: { id: Schema.String, value: Schema.Number, ms: Schema.Number },
  success: Schema.Number
})

/** Work that always fails with {@link Boom}. */
export const Explode = Action.make("tree/Explode", {
  payload: { id: Schema.String },
  success: Schema.Number,
  error: Boom
})

/** `steps` units of work, one after another. Answers the last one's value. */
export const Leaf = Flow.make("tree/Leaf", {
  payload: { id: Schema.String, value: Schema.Number, ms: Schema.Number, steps: Schema.Number },
  success: Schema.Number,
  body: Node.capture({}, ({ id, ms, steps, value }) => {
    let node = Work.call({ id: `${id}/0`, value, ms })
    for (let step = 1; step < steps; step++) {
      node = node.pipe(Node.andThen(Work.call({ id: `${id}/${step}`, value, ms })))
    }
    return node
  })
})

/** Runs `width` leaves, each as its own execution, then one step over their sum. */
export const Fanout = Flow.make("tree/Fanout", {
  payload: {
    id: Schema.String,
    width: Schema.Number,
    ms: Schema.Number,
    steps: Schema.Number
  },
  success: Schema.Number,
  body: Node.capture({}, ({ id, ms, steps, width }) => {
    const leaves = Object.fromEntries(
      Array.from({ length: width }, (_, n) => [`leaf${n}`, Leaf.child({ id: `${id}/leaf${n}`, value: n, ms, steps })])
    )
    return Node.all(leaves).pipe(
      Node.map(Node.capture({}, (values: Readonly<Record<string, number>>) =>
        Object.values(values).reduce((sum, value) => sum + value, 0))),
      Node.bindPlanned(Node.capture({ id }, function(value: Planned.Planned<number>) {
        return Work.call({ id: `${this.id}/sum`, value, ms: 0 })
      }))
    )
  })
})

/** A three-level tree: `width` {@link Fanout}s, each with `width` leaves. */
export const Forest = Flow.make("tree/Forest", {
  payload: { id: Schema.String, width: Schema.Number, ms: Schema.Number },
  success: Schema.Number,
  body: Node.capture({}, ({ id, ms, width }) =>
    Node.all(Object.fromEntries(
      Array.from({ length: width }, (_, n) => [`fan${n}`, Fanout.child({ id: `${id}/fan${n}`, width, ms, steps: 1 })])
    )).pipe(
      Node.map(Node.capture({}, (values: Readonly<Record<string, number>>) =>
        Object.values(values).reduce((sum, value) => sum + value, 0)))
    ))
})

/** Fails with {@link Boom}. */
export const Faulty = Flow.make("tree/Faulty", {
  payload: { id: Schema.String },
  success: Schema.Number,
  error: Boom,
  body: Node.capture({}, ({ id }) => Explode.call({ id }))
})

/** Runs {@link Faulty} as its own execution, so it fails with the child's typed error. */
export const Guardian = Flow.make("tree/Guardian", {
  payload: { id: Schema.String },
  success: Schema.Number,
  error: Boom,
  body: Node.capture({}, ({ id }) => Faulty.child({ id: `${id}/faulty` }))
})

type CountFlow = Flow.Flow<
  "tree/Count",
  Schema.Struct<{ id: typeof Schema.String; value: typeof Schema.Number; rounds: typeof Schema.Number }>,
  typeof Schema.Number,
  typeof Schema.Never,
  Action.Requirement<"tree/Work">
>

/** One unit of work a round, handing off (`.to()`) until no round is left. */
export const Count: CountFlow = Flow.make("tree/Count", {
  payload: { id: Schema.String, value: Schema.Number, rounds: Schema.Number },
  success: Schema.Number,
  body: Node.capture({}, ({ id, rounds, value }: { readonly id: string; readonly value: number; readonly rounds: number }) =>
    Work.call({ id: `${id}/round${rounds}`, value, ms: 0 }).pipe(
      Node.branch({
        if: Node.capture({ rounds }, function() {
          return this.rounds <= 1
        }),
        then: Node.capture({}, (next) => Flow.done(next)),
        else: Node.capture({ id, rounds }, function(next) {
          return Count.to({ id: this.id, value: next, rounds: this.rounds - 1 })
        })
      })
    ))
})

/** Runs {@link Count} as its own execution and waits for its last round. */
export const Relay = Flow.make("tree/Relay", {
  payload: { id: Schema.String, value: Schema.Number, rounds: Schema.Number },
  success: Schema.Number,
  body: Node.capture({}, ({ id, rounds, value }) => Count.child({ id: `${id}/count`, value, rounds }))
})

/** Parks until someone outside answers it. */
export const Hold = Flow.make("tree/Hold", {
  payload: { id: Schema.String },
  success: Schema.Number,
  body: Node.capture({}, () => Flow.park({ reason: "approval", token: "hold" }))
})

/** Runs {@link Hold} as its own execution and waits on it. */
export const Keeper = Flow.make("tree/Keeper", {
  payload: { id: Schema.String },
  success: Schema.Number,
  body: Node.capture({}, ({ id }) => Hold.child({ id: `${id}/hold` }))
})

/** Races a quick leaf against one that never answers: the loser is cancelled. */
export const Race = Flow.make("tree/Race", {
  payload: { id: Schema.String, value: Schema.Number },
  success: Schema.Number,
  body: Node.capture({}, ({ id, value }) =>
    Node.race({
      quick: Leaf.child({ id: `${id}/quick`, value, ms: 0, steps: 1 }),
      never: Hold.child({ id: `${id}/never` })
    }))
})

/** Answers which of two capabilities the running step holds. */
export const Authority = Action.make("tree/Authority", {
  payload: { id: Schema.String },
  success: Schema.Array(Schema.String)
})

/** Runs {@link Authority} under whatever ceiling its caller left it. */
export const Probe = Flow.make("tree/Probe", {
  payload: { id: Schema.String },
  success: Schema.Array(Schema.String),
  body: Node.capture({}, ({ id }) => Authority.call({ id }))
})

/** May only read files, and runs {@link Probe} as its own execution: the child must not gain more. */
export const Fenced = Flow.make("tree/Fenced", {
  payload: { id: Schema.String },
  success: Schema.Array(Schema.String),
  capabilities: ["fs:read:/workspace/**"],
  body: Node.capture({}, ({ id }) => Probe.child({ id: `${id}/probe` }))
})

/**
 * An arbitrary tree: a number is a leaf's value, a list is a node that sums its
 * children and does one more step, and `"x"` is a leaf that fails.
 */
export type Shape = number | "x" | ReadonlyArray<Shape>

type ShapedFlow = Flow.Flow<
  "tree/Shaped",
  Schema.Struct<{ id: typeof Schema.String; shape: typeof Schema.String }>,
  typeof Schema.Number,
  typeof Boom,
  Action.Requirement<"tree/Work"> | Action.Requirement<"tree/Explode">
>

type ShapedBody = Node.Node<number, Boom, Action.Requirement<"tree/Work"> | Action.Requirement<"tree/Explode">>

const total = Node.capture({}, (values: Readonly<Record<string, number>>) =>
  Object.values(values).reduce((sum, value) => sum + value, 0) % 1_000)

/** Runs a {@link Shape}, given as JSON: every child of every node is its own execution. */
export const Shaped: ShapedFlow = Flow.make("tree/Shaped", {
  payload: { id: Schema.String, shape: Schema.String },
  success: Schema.Number,
  error: Boom,
  body: Node.capture({}, ({ id, shape }: { readonly id: string; readonly shape: string }): ShapedBody => {
    const parsed = JSON.parse(shape) as Shape
    if (parsed === "x") return Explode.call({ id })
    if (typeof parsed === "number") return Work.call({ id, value: parsed, ms: 0 })
    if (parsed.length === 0) return Work.call({ id, value: 0, ms: 0 })
    return Node.all(Object.fromEntries(
      parsed.map((child, n) => [`n${n}`, Shaped.child({ id: `${id}.${n}`, shape: JSON.stringify(child) })])
    )).pipe(
      Node.map(total),
      Node.bindPlanned(Node.capture({ id }, function(value: Planned.Planned<number>) {
        return Work.call({ id: this.id, value, ms: 0 })
      }))
    )
  })
})

/** Every flow, for an object's `flows`. */
export const flows: ReadonlyArray<Flow.Any> = [
  Leaf,
  Fanout,
  Forest,
  Faulty,
  Guardian,
  Count,
  Relay,
  Hold,
  Keeper,
  Race,
  Probe,
  Fenced,
  Shaped
]

/** Runs a step's body: a host's way to observe, delay, fail or abort it. */
export type Perform = (step: { readonly id: string; readonly ms: number }) => Effect.Effect<void>

/** Registers every flow, `perform` standing for each step's outside work. */
export const registration = (perform: Perform) => {
  const steps = Layer.mergeAll(
    Work.toLayer(({ id, ms, value }) => Effect.as(perform({ id, ms }), value * value + 1)),
    Authority.toLayer(({ id }) =>
      perform({ id, ms: 0 }).pipe(
        Effect.andThen(CapabilitySet.current),
        Effect.map((held) =>
          (["fs:read", "fs:write"] as const).filter((action) =>
            CapabilitySet.allows(held, Capability.make(action, "/workspace/notes.md"))
          )
        )
      )
    ),
    Explode.toLayer(({ id }) => Effect.andThen(perform({ id, ms: 0 }), Effect.fail(new Boom({ id }))))
  )
  return Layer.mergeAll(
    Interpreter.layerWithImplementations(Leaf, steps),
    Interpreter.layerWithImplementations(Fanout, steps),
    Interpreter.layerWithImplementations(Forest, steps),
    Interpreter.layerWithImplementations(Faulty, steps),
    Interpreter.layerWithImplementations(Guardian, steps),
    Interpreter.layerWithImplementations(Count, steps),
    Interpreter.layerWithImplementations(Relay, steps),
    Interpreter.layerWithImplementations(Hold, steps),
    Interpreter.layerWithImplementations(Keeper, steps),
    Interpreter.layerWithImplementations(Race, steps),
    Interpreter.layerWithImplementations(Probe, steps),
    Interpreter.layerWithImplementations(Fenced, steps),
    Interpreter.layerWithImplementations(Shaped, steps)
  ).pipe(Layer.provideMerge(Action.layerImplementations))
}

/** What each flow must answer, and the steps it must run, computed without any engine. */
export const expected = {
  leaf: (value: number) => value * value + 1,
  fanout: (id: string, width: number, steps: number) => {
    const values = Array.from({ length: width }, (_, n) => n * n + 1)
    const sum = values.reduce((left, right) => left + right, 0)
    return {
      value: sum * sum + 1,
      steps: [
        ...values.flatMap((_, n) => Array.from({ length: steps }, (_, step) => `${id}/leaf${n}/${step}`)),
        `${id}/sum`
      ].sort()
    }
  },
  forest: (id: string, width: number) => {
    const fans = Array.from({ length: width }, (_, n) => expected.fanout(`${id}/fan${n}`, width, 1))
    return {
      value: fans.reduce((sum, fan) => sum + fan.value, 0),
      steps: fans.flatMap((fan) => fan.steps).sort()
    }
  },
  count: (id: string, value: number, rounds: number) => {
    let current = value
    const steps: Array<string> = []
    for (let left = rounds; left >= 1; left--) {
      steps.push(`${id}/count/round${left}`)
      current = current * current + 1
    }
    return { value: current, steps: steps.sort() }
  },
  /** `undefined` when a leaf fails, which must fail the whole tree. */
  shape: (id: string, shape: Shape): { readonly value: number; readonly steps: ReadonlyArray<string> } | undefined => {
    if (shape === "x") return undefined
    if (typeof shape === "number") return { value: shape * shape + 1, steps: [id] }
    const children = shape.map((child, n) => expected.shape(`${id}.${n}`, child))
    let sum = 0
    const steps = [id]
    for (const child of children) {
      if (child === undefined) return undefined
      sum += child.value
      steps.push(...child.steps)
    }
    const value = sum % 1_000
    return { value: value * value + 1, steps: steps.sort() }
  }
}
