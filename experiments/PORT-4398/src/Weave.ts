/**
 * Flows written as steps in order, run as fast as their effects allow.
 *
 * The author calls tools one after another. Each tool says what one call reads
 * and writes. `Weave.flow` works out which calls may overlap and lowers them to
 * an ordinary `@smthrs/core` node graph, so the unmodified interpreter drives
 * the result: same journal, same replay, same retries as a graph wired by hand.
 * A run that succeeds leaves the files, and gives each step the inputs, that
 * running the steps one at a time would have.
 */
import { Effects, Node } from "@smthrs/core"
import { type Action, Flow } from "@smthrs/flow"
import { FileSet, Planned } from "@smthrs/plan"
import { Context, Option, Schema } from "effect"
import * as Regions from "./Regions.ts"

/** Folded into every callback the lowering adds, so changing their meaning re-keys the graph. */
const version = "weave/1"

/** More run-time checks than this cost more than the overlap they could allow. */
const maximumGates = 20_000

/** An action, or a flow to run as a child execution. */
interface Runnable {
  readonly annotations: Context.Context<never>
  readonly payloadSchema: Schema.Top
  readonly call: (payload: never) => Node.Any
}

type PayloadOf<A extends Runnable> = Parameters<A["call"]>[0]
type InputOf<A extends Runnable> = A["payloadSchema"]["~type.make.in"]
type SuccessOf<A extends Runnable> = Node.Success<ReturnType<A["call"]>>

export interface Tool<A extends Runnable> {
  readonly action: A
  readonly version: string
  /** The most any call may touch. It stands in until a call's own effects are known. */
  readonly ceiling: Declared
  /** What one call touches, or nothing when every call may touch the whole ceiling. */
  readonly declare: ((payload: unknown) => Declared) | undefined
  readonly restoresWorkspace: boolean
}

/** A declaration, and what it means for ordering. */
export interface Declared {
  readonly effects: Effects.Declaration
  readonly access: Regions.Access
}

export interface ToolOptions<A extends Runnable> {
  /** Bump when `effects` changes meaning: no plan digest can see inside that function. */
  readonly version: string
  /** What one call touches. Defaults to the action's own `fileBoundary`, when that is hard. */
  readonly effects?: ((payload: InputOf<A>) => Effects.Declaration) | undefined
  /** The most any call touches. Defaults to the `effects` the action was made with. */
  readonly ceiling?: Effects.Declaration | undefined
  /** Vouches that `expected` declarations name every path the step touches. */
  readonly complete?: boolean | undefined
  /**
   * The host undoes a failed attempt by restoring every file, not only this
   * step's. A retry would then erase what its neighbors wrote meanwhile, so
   * the step is ordered as if it wrote them all.
   */
  readonly restoresWorkspace?: boolean | undefined
  /** The workspace's absolute path, for tools that take absolute paths. */
  readonly root?: string | undefined
}

/** What a step that declared nothing may do: anything, irreversibly. */
const unknown = Effects.make({ reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" })

const entryPatterns = (entry: FileSet.Entry | Action.FileInput): ReadonlyArray<string> =>
  typeof entry === "string" ? [entry] : "include" in entry ? entry.include : [entry.path]

type Boundary = Action.Declared<string, never, never, never>["fileBoundary"]

/** A hard boundary is enforced by the engine, so the paths it names are all of them. */
const ofBoundary = (boundary: Action.FileBoundary, tier: Effects.Declaration["tier"]): Effects.Declaration =>
  Effects.make({
    reads: boundary.readSet.flatMap(entryPatterns),
    writes: [...boundary.writeSet.flatMap(entryPatterns), ...boundary.removes ?? []],
    mode: boundary.boundaryMode === "hard" ? "hermetic" : "expected",
    onConflict: "serialize",
    tier
  })

/** Pairs an action, or a flow run as one step, with the effects of a single call to it. */
export const tool = <A extends Runnable>(action: A, options: ToolOptions<A>): Tool<A> => {
  const { fileBoundary } = action as { readonly fileBoundary?: Boundary }
  const declared = options.ceiling ??
    Option.getOrUndefined(Context.getOption(action.annotations, Flow.EffectEnvelope))
  const declare = (effects: Effects.Declaration, complete = options.complete): Declared => ({
    effects,
    access: Regions.accessOf(effects, { root: options.root, complete })
  })
  const boundary = typeof fileBoundary === "function"
    ? (payload: unknown) => ofBoundary(fileBoundary(payload as never), declared?.tier)
    : fileBoundary === undefined
    ? undefined
    : () => ofBoundary(fileBoundary, declared?.tier)
  const effects = (options.effects ?? boundary) as ((payload: unknown) => Effects.Declaration) | undefined
  return {
    action,
    version: options.version,
    // A hard boundary holds an `expected` declaration to its paths, so they are
    // a ceiling even though the declaration does not claim to be complete.
    ceiling: declared === undefined
      ? declare(unknown)
      : declare(declared, options.complete === true || boundary !== undefined),
    declare: effects === undefined ? undefined : (payload) => declare(effects(payload)),
    restoresWorkspace: options.restoresWorkspace === true
  }
}

type Tools = Readonly<Record<string, Tool<any>>>
type ActionOf<T> = T extends Tool<infer A> ? A : never

/** One callable per tool. A call records a step and returns the value it will produce. */
export type Steps<T extends Tools> = {
  readonly [K in keyof T]: (payload: PayloadOf<ActionOf<T[K]>>) => Planned.Planned<SuccessOf<ActionOf<T[K]>>>
}

type ErrorsOf<T extends Tools> = Node.Error<ReturnType<ActionOf<T[keyof T]>["call"]>>
type ServicesOf<T extends Tools> = Node.Services<ReturnType<ActionOf<T[keyof T]>["call"]>>

export interface Step {
  readonly name: string
  readonly tool: Tool<Runnable>
  readonly payload: unknown
  readonly effects: Effects.Declaration
  readonly access: Regions.Access
}

export interface Program {
  readonly steps: ReadonlyArray<Step>
  readonly result: unknown
  /** Where the graph files the steps: a step's node id is this and its name. */
  readonly at: string
}

/** Decides what waits for what. Everything else about a flow is independent of it. */
export type Arrange = (program: Program) => Regions.Order

export const inOrder: Arrange = (program) => Regions.order(program.steps.map((step) => step.access))

const isContainer = (value: unknown): value is Record<string, unknown> | ReadonlyArray<unknown> => {
  if (typeof value !== "object" || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return Array.isArray(value) || prototype === Object.prototype || prototype === null
}

/**
 * A payload whose planned members report being read. Handing the placeholder
 * itself to `effects` is not enough: `if (input.dryRun)` on one is always true,
 * which would declare the wrong effects without any error to notice.
 */
const watched = (payload: unknown, seen: () => never): unknown => {
  if (Planned.reference(payload) !== undefined) return seen()
  if (!isContainer(payload)) return payload
  const copy: object = Array.isArray(payload) ? [] : {}
  for (const [key, value] of Object.entries(payload)) {
    Object.defineProperty(copy, key, {
      enumerable: true,
      get: () => watched(value, seen)
    })
  }
  return copy
}

const undecided = Symbol("weave/undecided")

/** What the rest of the program has to be ordered against, which a restore makes everything. */
const ordered = ({ restoresWorkspace }: Tool<Runnable>, access: Regions.Access): Regions.Access =>
  restoresWorkspace ? { ...access, writes: [...access.writes, Regions.workspace] } : access

const declareNow = (tool: Tool<Runnable>, payload: unknown): Declared => {
  if (tool.declare === undefined) return tool.ceiling
  // Sticky, so an `effects` that swallows the throw is still seen to depend on it.
  let late = false
  try {
    const declared = tool.declare(watched(payload, () => {
      late = true
      throw undecided
    }))
    if (!late) return admit(tool, declared)
  } catch (cause) {
    if (!late) throw cause
  }
  return { effects: tool.ceiling.effects, access: { ...tool.ceiling.access, late: true } }
}

/** Refuses a call whose effects leave the tool's ceiling, which other steps were ordered against. */
const admit = (tool: Tool<Runnable>, declared: Declared): Declared => {
  const { access: { commit, reads, writes } } = tool.ceiling
  const escaped = [
    // A step may read what it is allowed to write.
    ...Regions.outside([...reads, ...writes], declared.access.reads),
    ...Regions.outside(writes, declared.access.writes)
  ].map(Regions.show)
  if (declared.access.commit === true && commit !== true) escaped.push("what cannot be undone")
  if (escaped.length === 0) return declared
  throw new Error(`Weave: "${nameOf(tool)}" touches ${escaped.join(", ")}, outside what it declared`)
}

const nameOf = (tool: Tool<Runnable>): string => {
  const { _tag, name } = tool.action as { readonly _tag?: unknown; readonly name?: unknown }
  return String(_tag ?? name)
}

const record = <T extends Tools>(tools: T, at: string, body: (steps: Steps<T>) => unknown): Program => {
  const steps: Array<Step> = []
  const callable = Object.fromEntries(
    Object.entries(tools).map(([key, tool]) => [key, (payload: unknown) => {
      const name = `${steps.length}-${key}`
      const { access, effects } = declareNow(tool, payload)
      steps.push({ name, tool, payload, effects, access: ordered(tool, access) })
      return Planned.make(at + name)
    }])
  )
  const result = body(callable as unknown as Steps<T>)
  return { steps, result, at }
}

/**
 * The graph of a program: one flat `Node.all` whose members name each other.
 *
 * A wait is a reference to a member the predecessor's result does not have, so
 * it resolves to nothing and orders the two without copying the result into
 * the journal again.
 */
export const lower = (program: Program, order: Regions.Order): Node.Any => {
  const { at, steps } = program
  const members: Record<string, Node.Any> = {}
  const reference = (name: string, ...path: ReadonlyArray<string>) =>
    Planned.fromReference<any>({ node: at + name, path })
  const member = (id: number) => id < steps.length ? steps[id]!.name : `join-${id - steps.length}`
  const after = (id: number) => reference(member(id), "~settled")
  const effectsOf = (index: number) => `${steps[index]!.name}-effects`
  const isLate = (id: number) => id < steps.length && steps[id]!.access.late === true

  order.joins.forEach((ids, index) => {
    members[`join-${index}`] = Node.succeed({ after: ids.map(after) })
  })
  const gates = order.waits.reduce((sum, waits) => sum + waits.filter((wait) => wait.gated).length, 0)
  steps.forEach((step, index) => {
    const { access, payload, tool } = step
    const waits: Array<Planned.Planned<any>> = []
    if (access.late === true) {
      // The payload is settled long before the step may run. This works out the
      // real effects then, so rivals stop waiting for the ceiling.
      members[effectsOf(index)] = Node.map(
        Node.succeed(payload),
        Node.capture({ version, tool: nameOf(tool), effects: tool.version }, (settled: unknown) => {
          const { reads, writes } = ordered(tool, admit(tool, tool.declare!(settled)).access)
          return { reads, writes }
        })
      )
      waits.push(reference(effectsOf(index), "~settled"))
    }
    for (const wait of order.waits[index]!) {
      if (!wait.gated || gates > maximumGates) {
        waits.push(after(wait.on))
        continue
      }
      const gate = `${step.name}-if-${member(wait.on)}`
      const regions = (id: number) => ({ reads: steps[id]!.access.reads, writes: steps[id]!.access.writes })
      members[gate] = Node.branch(
        Node.succeed({
          earlier: isLate(wait.on) ? reference(effectsOf(wait.on)) : null,
          later: isLate(index) ? reference(effectsOf(index)) : null
        }) as Node.Node<Readonly<Record<"earlier" | "later", Regions.Access | null>>>,
        {
          if: Node.capture(
            { version, earlier: regions(wait.on), later: regions(index) },
            function(real) {
              return Regions.conflicts(real.earlier ?? this.earlier, real.later ?? this.later)
            }
          ),
          then: Node.capture({ version, wait: member(wait.on) }, () => Node.succeed(after(wait.on))),
          else: Node.capture({ version }, () => Node.succeed(null))
        }
      )
      waits.push(reference(gate, "~settled"))
    }
    // A flow runs as its own execution, so that its body sees real values.
    const action = tool.action as Runnable & { readonly child?: Runnable["call"] }
    const run = action.child === undefined ? action.call(payload as never) : action.child(payload as never)
    members[step.name] = waits.length === 0 ? run : Node.andThen(Node.succeed({ after: waits }), run)
  })
  members["result"] = Node.succeed(program.result)
  return Node.map(Node.all(members), Node.capture({ version }, (settled) => settled["result"]))
}

export interface FlowOptions<
  Payload extends Schema.Struct.Fields,
  Success extends Schema.Top,
  Error extends Schema.Top,
  T extends Tools
> {
  readonly payload: Payload
  readonly success: Success
  readonly error?: Error & ([ErrorsOf<T>] extends [Error["Type"]] ? unknown : "a tool can fail in a way this omits")
  readonly tools: T
  /** Calls tools in the order that is correct. The value it returns may hold what they return. */
  readonly body: (steps: Steps<T>, payload: Schema.Struct.Type<Payload>) => Action.PlannedPayload<Success["Type"]>
  /** How waits are chosen. The comparisons in `bench/` replace it; nothing else should. */
  readonly arrange?: Arrange | undefined
}

const programs = new WeakMap<object, (payload: never, at: string) => Program>()

export const flow = <
  const Tag extends string,
  const Payload extends Schema.Struct.Fields,
  Success extends Schema.Top,
  const T extends Tools,
  Error extends Schema.Top = Schema.Never
>(
  tag: Tag,
  options: FlowOptions<Payload, Success, Error, T>
): Flow.Flow<Tag, Schema.Struct<Payload>, Success, Error, ServicesOf<T>> => {
  const { arrange = inOrder, body, tools } = options
  const program = (payload: Schema.Struct.Type<Payload>, at: string) =>
    record(tools, at, (steps) => body(steps, payload))
  const lowered = (payload: Schema.Struct.Type<Payload>) =>
    // Node ids are positions, and a flow called inline does not start at `root`.
    // The placeholder of a first node says where this body landed.
    Node.bindPlanned(
      Node.succeed(null),
      Node.capture({ version }, (anchor) => {
        const here = Planned.reference(anchor)!.node.replace(/\.andThen$/, "")
        const recorded = program(payload, `${here}.then.map.all.`)
        return lower(recorded, arrange(recorded)) as Node.Node<any, any, any>
      })
    )
  const identity = Node.functionIdentity(body)
  const made = Flow.make(tag, {
    payload: Schema.Struct(options.payload),
    success: options.success,
    error: options.error ?? Schema.Never,
    // Only an author who captured the body has promised it means the same in
    // another process. Without that promise the wrapper must not make it.
    body: identity.algorithm === "sha256-source-ephemeral/v4"
      ? lowered
      : Node.capture({ version, body: identity.digest }, lowered)
  } as never) as unknown as Flow.Flow<Tag, Schema.Struct<Payload>, Success, Error, ServicesOf<T>>
  programs.set(made, program as never)
  return made
}

export interface Explained {
  readonly step: string
  readonly tool: string
  readonly waits: ReadonlyArray<{
    readonly for: string
    readonly why: Regions.Reason
    readonly at: string
    readonly gated: boolean
  }>
}

/** Which earlier steps each step waits for, and why, before anything runs. */
export const explain = <P extends Schema.Struct.Fields>(
  flow: Flow.Flow<string, Schema.Struct<P>, any, any, any>,
  payload: Schema.Struct.Type<P>,
  arrange: Arrange = inOrder
): ReadonlyArray<Explained> => {
  const { order, steps } = plan(flow, payload, arrange)
  const leaves = (id: number): ReadonlyArray<string> =>
    id < steps.length ? [steps[id]!.name] : order.joins[id - steps.length]!.flatMap(leaves)
  return steps.map((step, index) => ({
    step: step.name,
    tool: nameOf(step.tool),
    waits: order.waits[index]!.flatMap(({ at, gated, on, why }) =>
      leaves(on).map((name) => ({ for: name, why, at, gated }))
    )
  }))
}

/** The recorded steps of a flow, with the order `arrange` gives them. */
export const plan = <P extends Schema.Struct.Fields>(
  flow: Flow.Flow<string, Schema.Struct<P>, any, any, any>,
  payload: Schema.Struct.Type<P>,
  arrange: Arrange = inOrder
): Program & { readonly order: Regions.Order } => {
  const program = programs.get(flow)
  if (program === undefined) throw new Error(`Weave: "${flow._tag}" was not made by Weave.flow`)
  const recorded = program(payload as never, "root.flow.then.map.all.")
  return { ...recorded, order: arrange(recorded) }
}
