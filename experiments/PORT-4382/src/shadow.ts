/**
 * A second realm that runs the cell ahead of the first one.
 *
 * It holds the same variables the run's own realm holds, because every settled
 * cell is run through it again with the answers that cell really got. Asked to
 * look ahead, it runs as much of the next cell as has arrived, answers each
 * `ctx.call` from what is known, and hands back a placeholder for what is not.
 * A placeholder survives property access, calls, awaiting and string building,
 * so the program keeps going past it, and any call whose input it reached is
 * marked `tainted` and never started. Then the realm is rolled back.
 *
 * What it reports is a prediction. A wrong one costs a reading nobody uses.
 */
import { Runtime as Zembed } from "zembed"

/** One `ctx.call` or `ctx.checkpoint` the cell reached, in issue order. */
export interface Ask {
  readonly ordinal: number
  readonly flow: string
  /** The input as JSON text, exactly as the run's own realm would encode it. */
  readonly json: string
  /** Asked against a checkpoint rather than the live tree. */
  readonly at: boolean
  /** Built from an answer that is not known yet. */
  readonly tainted: boolean
}

/** What the cell is told: a value, or that the answer is not known yet. */
export type Answer = { readonly value: unknown } | undefined

/** What one look ahead found. */
export interface Pass {
  /**
   * `done`, `failed` (the cell threw or ran out of budget), `stopped` by the
   * oracle, or `broken`: the realm itself could not be used.
   */
  readonly status: "done" | "failed" | "stopped" | "broken"
  readonly asks: number
  /** Answers that were not known. */
  readonly unknown: number
  readonly ms: number
}

/** Interpreter budget of a settled cell, the harness's own default, and of a look ahead. */
const settledChecks = 1000
const peekChecks = 100

/** A private-use code point: no tool output or cell source is expected to hold it. */
const mark = "\uE7F0"

const prelude = (task: string) => `(function (send) {
  const mark = ${JSON.stringify(mark)}
  const unknown = () => new Proxy(function () {}, traps)
  const traps = {
    get: (_, key) =>
      key === "then" ? undefined
      : key === Symbol.toPrimitive ? (hint) => hint === "number" ? NaN : mark
      : key === Symbol.iterator ? function* () {}
      : key === "toJSON" ? () => mark
      : unknown(),
    has: () => true,
    set: () => true,
    deleteProperty: () => true,
    defineProperty: () => true,
    apply: () => unknown(),
    construct: () => unknown(),
    getPrototypeOf: () => Object.prototype
  }
  for (const name of ["all", "allSettled", "race", "any"]) {
    const original = Promise[name].bind(Promise)
    Promise[name] = (items) => typeof items === "function" ? Promise.resolve(unknown()) : original(items)
  }
  const encode = (value) =>
    JSON.stringify(value === undefined ? null : value, (_, part) =>
      typeof part === "number" && part !== part ? mark : part)
  const answered = (reply) => {
    if (reply === null) return unknown()
    const value = JSON.parse(reply)
    if (value !== null && typeof value === "object" && !Object.hasOwn(value, "ok")) {
      Object.defineProperty(value, "ok", { value: true, writable: true, enumerable: false, configurable: true })
    }
    return value
  }
  let sealed = false
  let catalog = {}
  const over = { ok: false, error: { code: "run_completed", message: "This run was already completed." } }
  const ask = (flow, input, at) =>
    sealed ? Promise.resolve(over) : send([flow, input, at]).then(answered)
  const ctx = Object.freeze({
    task: ${JSON.stringify(task)},
    base: Object.freeze({ checkpoint: "base" }),
    get flows() { return catalog },
    call: (flow, input, options) => {
      if (typeof flow !== "string") return ask(mark, "null", false)
      return ask(flow, encode(input) ?? "null", options != null && options.at !== undefined)
    },
    checkpoint: () => ask("", "null", false),
    done: () => { sealed = true },
    park: () => { sealed = true },
    justify: () => {}
  })
  const quiet = () => {}
  const fixed = (name, value) =>
    Object.defineProperty(globalThis, name, { value, writable: false, enumerable: true, configurable: false })
  for (const name of ["tools", "ALL_TOOLS", "text", "image", "load", "store", "performance",
    "setTimeout", "clearTimeout", "yield_control", "exit"]) delete globalThis[name]
  // The run's realm has neither, so a cell that reaches for one must fail here too.
  delete globalThis.Date
  delete Math.random
  for (const prototype of [Array.prototype, Map.prototype, Set.prototype, Object.prototype]) Object.freeze(prototype)
  fixed("console", Object.freeze({ log: quiet, info: quiet, warn: quiet, error: quiet }))
  fixed("ctx", ctx)
  Object.defineProperty(globalThis, "__ahead", { value: (flows) => { sealed = false; if (flows) catalog = flows } })
})(tools.flow)`

/** Opens a shadow realm on a zembed runtime. */
export const open = (runtime: Runtime, options: { readonly task: string; readonly memoryBytes: number }) => {
  const limits = { memoryBytes: options.memoryBytes }
  let session: Zembed.Session | undefined = runtime.sessions.open({ limits })
  const first = session.spawn({ source: prelude(options.task) }).state
  if (first.status !== "done") throw new Error("The shadow prelude did not run", { cause: first.error })
  let committed = session.snapshot()

  const restored = () => session ??= runtime.sessions.restore({ limits, snapshot: committed })
  const discard = () => {
    session?.close()
    session = undefined
  }

  const run = (
    program: string,
    flows: unknown,
    oracle: (ask: Ask) => Answer | "stop",
    keep: boolean
  ): Pass => {
    const from = performance.now()
    let asks = 0
    let unknown = 0
    let status: Pass["status"] = "failed"
    try {
      const realm = restored()
      realm.spawn({ source: `__ahead(${flows === undefined ? "" : JSON.stringify(flows)})` })
      const cell = realm.spawn({ source: program, limits: { maxChecks: keep ? settledChecks : peekChecks } })
      let state = cell.state
      const queue: Array<Zembed.Call> = []
      for (;;) {
        for (const event of state.events) if (event.type === "tool") queue.push(event)
        const next = queue.shift()
        if (state.status !== "waiting" || next === undefined) break
        const [flow, json, at] = next.type === "tool" ? next.input as [string, string, boolean] : ["", "null", false]
        const tainted = json.includes(mark) || flow.includes(mark)
        const answer = oracle({ ordinal: asks++, flow, json, at, tainted })
        if (answer === "stop") {
          status = "stopped"
          break
        }
        if (answer === undefined) unknown++
        state = cell.resolve({ id: next.id, value: answer === undefined ? null : JSON.stringify(answer.value) ?? "null" })
      }
      if (status !== "stopped" && state.status === "done") status = "done"
      if (keep && status !== "stopped") committed = realm.snapshot()
    } catch {
      // The realm of this look is lost. The last committed snapshot is not.
      status = "broken"
    }
    discard()
    return { status, asks, unknown, ms: performance.now() - from }
  }

  return {
    /** Runs a program and forgets it, reporting every call it reaches. */
    peek: (program: string, flows: unknown, oracle: (ask: Ask) => Answer | "stop") => run(program, flows, oracle, false),
    /** Runs a settled program with its real answers and keeps what it bound. */
    commit: (program: string, flows: unknown, oracle: (ask: Ask) => Answer | "stop") => run(program, flows, oracle, true),
    close: discard
  }
}

/** An open shadow realm. */
export type Shadow = ReturnType<typeof open>

/** The runtime shadow realms are opened on. */
export type Runtime = Zembed.Runtime

/** Loads the runtime once; opening realms on it is cheap. */
export const load = (): Promise<Runtime> => Zembed.create({ sandbox: {} })
