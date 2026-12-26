/**
 * A workspace, tools over it, and three ways to run one list of calls: in
 * order on paper, on the real interpreter as Weave arranges it, and on the real
 * interpreter as today's options arrange it.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Effects } from "@smthrs/core"
import { FlowEngine } from "@smthrs/engine"
import { Action, Interpreter, RetryPolicy } from "@smthrs/flow"
import { Effect, Layer, Schema } from "effect"
import * as Weave from "../src/Weave.ts"

/**
 * Time that moves only when every running step is asleep. Durations are exact
 * and do not depend on how busy the machine is.
 */
export class Timeline {
  now = 0
  /** The most steps ever asleep, that is running, at once. */
  peak = 0
  private readonly asleep: Array<{ readonly at: number; readonly wake: () => void }> = []

  sleep(ms: number): Effect.Effect<void> {
    return Effect.callback<void>((resume) => {
      this.asleep.push({ at: this.now + ms, wake: () => resume(Effect.void) })
      this.peak = Math.max(this.peak, this.asleep.length)
    })
  }

  async drive<A>(work: Promise<A>): Promise<A> {
    let done = false
    const settled = work.finally(() => {
      done = true
    })
    settled.catch(() => undefined)
    while (!done) {
      // Let every fiber that can run reach its next sleep.
      for (let turn = 0; turn < 8; turn++) await new Promise((resolve) => setImmediate(resolve))
      if (this.asleep.length === 0) continue
      const at = Math.min(...this.asleep.map((sleeper) => sleeper.at))
      this.now = at
      const due = this.asleep.filter((sleeper) => sleeper.at === at)
      this.asleep.splice(0, this.asleep.length, ...this.asleep.filter((sleeper) => sleeper.at !== at))
      for (const sleeper of due) sleeper.wake()
    }
    return settled
  }
}

export interface World {
  readonly files: Map<string, string>
  /** What left the machine, in order. */
  readonly sent: Array<string>
  /** How often `flaky` was tried. */
  attempts: number
  readonly timeline: Timeline
}

export const world = (files: Readonly<Record<string, string>> = {}): World => ({
  files: new Map(Object.entries(files)),
  sent: [],
  attempts: 0,
  timeline: new Timeline()
})

const hermetic = (reads: ReadonlyArray<string>, writes: ReadonlyArray<string>): Effects.Declaration =>
  Effects.make({ reads, writes, mode: "hermetic", onConflict: "serialize", tier: "compensable" })

const anywhere = hermetic(["**"], ["**"])
const Path = Schema.String
const ms = Schema.Int

const Write = Action.make("write", { payload: { path: Path, text: Schema.String, ms }, success: Path, effects: anywhere })
const Append = Action.make("append", { payload: { path: Path, text: Schema.String, ms }, success: Path, effects: anywhere })
const Read = Action.make("read", { payload: { path: Path, ms }, success: Schema.String, effects: anywhere })
const Scan = Action.make("scan", { payload: { directory: Path, ms }, success: Schema.String, effects: anywhere })
const Bundle = Action.make("bundle", {
  payload: { directory: Path, into: Path, ms },
  success: Schema.String,
  effects: anywhere
})
const Clear = Action.make("clear", { payload: { directory: Path, ms }, success: Schema.Int, effects: anywhere })
const Choose = Action.make("choose", {
  payload: { from: Schema.Array(Path), ms },
  success: Schema.Struct({ path: Path }),
  effects: anywhere
})
const Send = Action.make("send", {
  payload: { text: Schema.String, ms },
  success: Schema.Int,
  effects: Effects.make({ reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "irreversible" })
})
/** Fails its first attempt, having written half of its text. */
const Flaky = Action.make("flaky", {
  payload: { path: Path, text: Schema.String, ms },
  success: Path,
  error: Schema.String,
  tier: "compensable",
  retryPolicy: RetryPolicy.make({ initialMs: 1, factor: 1, maxMs: 1, maxAttempts: 2 }),
  effects: anywhere
})
const Fail = Action.make("fail", { payload: { ms }, success: Schema.Void, error: Schema.String, effects: anywhere })

export const actions = { Write, Append, Read, Scan, Bundle, Clear, Choose, Send, Flaky, Fail }

export const tools = {
  write: Weave.tool(Write, { version: "1", effects: ({ path }) => hermetic([], [path]) }),
  append: Weave.tool(Append, { version: "1", effects: ({ path }) => hermetic([path], [path]) }),
  read: Weave.tool(Read, { version: "1", effects: ({ path }) => hermetic([path], []) }),
  scan: Weave.tool(Scan, { version: "1", effects: ({ directory }) => hermetic([`${directory}/**`], []) }),
  bundle: Weave.tool(Bundle, { version: "1", effects: ({ directory, into }) => hermetic([`${directory}/**`], [into]) }),
  clear: Weave.tool(Clear, { version: "1", effects: ({ directory }) => hermetic([], [`${directory}/**`]) }),
  choose: Weave.tool(Choose, { version: "1", effects: () => hermetic([], []) }),
  send: Weave.tool(Send, { version: "1" }),
  fail: Weave.tool(Fail, { version: "1", effects: () => hermetic([], []) })
}

type Handlers = {
  readonly [K in keyof typeof actions]: (
    world: World,
    payload: Schema.Struct.Type<(typeof actions)[K]["payloadSchema"]["fields"]>
  ) => { readonly begin?: () => unknown; readonly end: (seen: any) => unknown }
}

const under = (world: World, directory: string) =>
  [...world.files].filter(([path]) => directory === "**" || path.startsWith(`${directory}/`)).sort()
const listing = (world: World, directory: string) =>
  under(world, directory).map(([path, text]) => `${path}=${text}`).join(";")

/** Each tool reads when it starts and writes when it ends, so an overlap that should not happen shows. */
export const handlers: Handlers = {
  Write: ({ files }, { path, text }) => ({ end: () => (files.set(path, text), path) }),
  Append: ({ files }, { path, text }) => ({
    begin: () => files.get(path) ?? "",
    end: (seen: string) => (files.set(path, seen + text), path)
  }),
  Read: ({ files }, { path }) => ({ begin: () => files.get(path) ?? "(none)", end: (seen) => seen }),
  Scan: (world, { directory }) => ({ begin: () => listing(world, directory), end: (seen) => seen }),
  Bundle: (world, { directory, into }) => ({
    begin: () => listing(world, directory),
    end: (seen: string) => (world.files.set(into, `[${seen}]`), into)
  }),
  Clear: (world, { directory }) => ({
    end: () => under(world, directory).map(([path]) => world.files.delete(path)).length
  }),
  Choose: (_, { from, ms }) => ({ end: () => ({ path: from[ms % from.length]! }) }),
  Send: ({ sent }, { text }) => ({ end: () => sent.push(text) }),
  Flaky: (world, { path, text }) => ({
    end: () => {
      const failing = world.attempts++ === 0
      world.files.set(path, failing ? "half" : text)
      return failing ? Effect.fail("try again") : path
    }
  }),
  Fail: () => ({ end: () => Effect.fail("failed") })
}

const implementations = (world: World) =>
  (Object.keys(actions) as Array<keyof typeof actions>).map((key) =>
    // The table erases what `handlers` checks per action.
    (actions[key] as any).toLayer((payload: { readonly ms: number }) =>
      Effect.gen(function*() {
        const { begin, end } = handlers[key](world, payload as never)
        const seen = begin?.()
        yield* world.timeline.sleep(payload.ms)
        const result = end(seen)
        return Effect.isEffect(result) ? yield* (result as Effect.Effect<unknown>) : result
      })
    ) as Layer.Layer<never>
  ).reduce((all, one) => Layer.merge(all, one))

/** What a compensable step undoes with before a retry: here, as with a working-copy snapshot, every file. */
const snapshots = ({ files }: World) =>
  Layer.succeed(FlowEngine.SnapshotBoundary, {
    snapshot: () => Effect.sync(() => new Map(files)),
    restore: (before) =>
      Effect.sync(() => {
        files.clear()
        for (const [path, text] of before as Map<string, string>) files.set(path, text)
      }),
    diff: () => Effect.void
  })

/** Runs a flow over `world` with the published engine and interpreter. `more` implements tools not defined here. */
export const run = async (
  flow: ReturnType<typeof Weave.flow<any, any, any, any, any>>,
  world: World,
  payload: object = {},
  more: Layer.Layer<never> = Layer.empty
) => {
  const layer = Layer.mergeAll(implementations(world), more, Interpreter.layer(flow as never) as Layer.Layer<never>).pipe(
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(snapshots(world)),
    Layer.provideMerge(NodeCrypto.layer)
  )
  const execution = (flow as any).execute(payload, { executionId: "run" }) as Effect.Effect<unknown>
  const value = await world.timeline.drive(Effect.runPromise(execution.pipe(Effect.provide(layer)) as Effect.Effect<unknown>))
  return { value, files: Object.fromEntries([...world.files].sort()), sent: world.sent, ms: world.timeline.now }
}
