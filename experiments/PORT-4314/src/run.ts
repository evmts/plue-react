/**
 * Executes one exported function and records everything a caller can observe: calls out, the order async work settles,
 * the result, mutated arguments, and timers or file handles left open.
 *
 * This is instrumentation, not a sandbox: the code under exam runs in this process, exactly as its own tests would.
 */
import ts from "typescript"
import type { Plan } from "./plan.ts"
import { type Files, resolveImport } from "./project.ts"

const FUEL = 20_000
class OutOfFuel extends Error {}
export class CannotLink extends Error {}

/** A mutated loop can run forever, so every block-bodied function and every loop turn burns fuel. */
const metered: ts.TransformerFactory<ts.SourceFile> = (context) => {
  const f = context.factory
  const burn = () => f.createExpressionStatement(f.createCallExpression(f.createIdentifier("__burn"), undefined, []))
  const body = (statement: ts.Statement) =>
    ts.isBlock(statement) ? f.updateBlock(statement, [burn(), ...statement.statements]) : f.createBlock([burn(), statement], true)
  const visit = (node: ts.Node): ts.Node => {
    const next = ts.visitEachChild(node, visit, context)
    if (ts.isForStatement(next)) return f.updateForStatement(next, next.initializer, next.condition, next.incrementor, body(next.statement))
    if (ts.isWhileStatement(next)) return f.updateWhileStatement(next, next.expression, body(next.statement))
    if (ts.isDoStatement(next)) return f.updateDoStatement(next, body(next.statement), next.expression)
    if (ts.isForOfStatement(next)) return f.updateForOfStatement(next, next.awaitModifier, next.initializer, next.expression, body(next.statement))
    return next
  }
  return (file) => ts.visitNode(file, visit) as ts.SourceFile
}

const compiled = new Map<string, string>()
const compile = (text: string): string => {
  let code = compiled.get(text)
  if (code === undefined) {
    code = ts.transpileModule(text, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      transformers: { before: [metered] }
    }).outputText
    if (compiled.size > 4000) compiled.clear()
    compiled.set(text, code)
  }
  return code
}

interface Timer { readonly id: number; readonly run: () => void; readonly every: boolean; readonly at: number }

class World {
  events: string[] = []
  pending: Array<{ name: string; settle: () => void }> = []
  timers = new Map<number, Timer>()
  handles = 0
  fuel = FUEL
  now = 1_700_000_000_000
  nextTimer = 1
  random = 0

  /** Async work that stays pending until the driver settles it, so a dropped `await` changes the recorded order. */
  later<A>(name: string, outcome: () => A): Promise<A> {
    const promise = new Promise<A>((resolve, reject) => {
      this.pending.push({
        name,
        settle: () => {
          try {
            resolve(outcome())
          } catch (error) {
            reject(error)
          }
        }
      })
    })
    promise.catch(() => {})
    return promise
  }
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const isPromise = (value: unknown): value is Promise<unknown> =>
  typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function"

const snapshot = (value: unknown, depth = 0): string => {
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "function") return "<fn>"
  if (typeof value !== "object" || value === null) return Object.is(value, -0) ? "0" : String(value)
  if (depth > 6) return "…"
  const next = (item: unknown) => snapshot(item, depth + 1)
  if (isPromise(value)) return "<Promise>"
  if (value instanceof Error) return `${value.name}: ${value.message}`
  if (value instanceof Date) return `Date(${value.getTime()})`
  if (value instanceof RegExp) return String(value)
  if (value instanceof Map) return `Map(${[...value].map(([key, item]) => `${next(key)} → ${next(item)}`).join(", ")})`
  if (value instanceof Set) return `Set(${[...value].map(next).join(", ")})`
  if (Array.isArray(value)) return `[${value.map(next).join(", ")}]`
  return `{${Object.keys(value).sort().map((key) => `${key}: ${next((value as Record<string, unknown>)[key])}`).join(", ")}}`
}

export interface Trace {
  readonly text: string
  /** The code rejected its own input (a built-in TypeError or RangeError), so the input is outside its domain. */
  readonly outOfDomain: boolean
}

/** One linked copy of the project. Module state persists between calls; findings are re-confirmed on a fresh copy. */
export class Instance {
  private world = new World()
  private readonly modules = new Map<string, Record<string, unknown>>()
  private readonly files: Files
  constructor(files: Files) {
    this.files = files
  }

  private load(file: string): Record<string, unknown> {
    const done = this.modules.get(file)
    if (done !== undefined) return done
    const module = { exports: {} as Record<string, unknown> }
    this.modules.set(file, module.exports)
    const self = this
    const require = (specifier: string): unknown => {
      const target = resolveImport(self.files, file, specifier)
      if (target !== undefined) return self.load(target)
      if (specifier === "node:fs/promises") return { open: (path: string) => self.open(path) }
      throw new CannotLink(`${file} imports ${specifier}`)
    }
    class VirtualDate extends Date {
      constructor(...args: ReadonlyArray<unknown>) {
        super(...((args.length === 0 ? [self.world.now] : args) as [number]))
      }
      static now(): number {
        return self.world.now
      }
    }
    const timer = (every: boolean) => (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
      const world = self.world
      const id = world.nextTimer++
      world.timers.set(id, { id, every, at: world.now + ms, run: () => run(...args) })
      return id
    }
    const cancel = (id: number) => void self.world.timers.delete(id)
    const math = Object.create(Math, {
      random: { value: () => (self.world.random = (self.world.random * 0.618 + 0.37) % 1) }
    }) as Math
    const quiet = { log() {}, warn() {}, error() {}, info() {}, debug() {} }
    const scope: Record<string, unknown> = {
      exports: module.exports,
      module,
      require,
      __burn: () => {
        if ((self.world.fuel -= 1) < 0) throw new OutOfFuel()
      },
      setTimeout: timer(false),
      setInterval: timer(true),
      clearTimeout: cancel,
      clearInterval: cancel,
      Date: VirtualDate,
      Math: math,
      console: quiet,
      process: undefined,
      globalThis: undefined,
      global: undefined,
      fetch: undefined,
      crypto: undefined
    }
    new Function(...Object.keys(scope), compile(this.files[file]))(...Object.values(scope))
    return module.exports
  }

  private open(path: string): Promise<unknown> {
    const world = this.world
    world.events.push(`open ${path}`)
    return world.later(`open ${path}`, () => {
      if (path === "") throw new Error("ENOENT")
      world.handles += 1
      return {
        readFile: () => world.later("readFile", () => {
          if (path === "a") throw new Error("EIO")
          return `contents of ${path}`
        }),
        close: () => {
          world.handles -= 1
          return world.later("close", () => undefined)
        }
      }
    })
  }

  private build(plan: Plan): unknown {
    switch (plan.k) {
      case "v": return plan.v
      case "u": return undefined
      case "x": throw new Error("injected failure")
      case "a": return plan.i.map((item) => this.build(item))
      case "s": return new Set(plan.i.map((item) => this.build(item)))
      case "m": return new Map(plan.e.map(([key, value]) => [this.build(key), this.build(value)]))
      case "d": return new Date(plan.v)
      case "o": {
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(plan.p)) out[key] = this.build(plan.p[key])
        return out
      }
      case "f": {
        const world = this.world
        let turn = 0
        return (...args: unknown[]) => {
          if ((world.fuel -= 1) < 0) throw new OutOfFuel()
          const outcome = plan.r.length === 0 ? ({ k: "u" } as const) : plan.r[turn++ % plan.r.length]
          world.events.push(`call ${plan.n}(${args.map((arg) => snapshot(arg)).join(", ")})`)
          return plan.a ? world.later(plan.n, () => this.build(outcome)) : this.build(outcome)
        }
      }
    }
  }

  run(file: string, name: string, plans: ReadonlyArray<Plan>): Trace | Promise<Trace> {
    const world = (this.world = new World())
    const target = this.load(file)[name] as (...args: unknown[]) => unknown
    const args = plans.map((plan) => this.build(plan))
    let outOfDomain = false
    const fail = (error: unknown, verb: string): void => {
      if (error instanceof OutOfFuel || error instanceof RangeError && /call stack/.test(error.message)) world.events.push("never finishes")
      else {
        outOfDomain ||= error instanceof TypeError || error instanceof RangeError
        world.events.push(`${verb} ${snapshot(error)}`)
      }
    }
    const finish = (): Trace => {
      if (args.length > 0) world.events.push(`arguments after: ${args.map((arg) => snapshot(arg)).join(", ")}`)
      if (world.timers.size > 0) world.events.push(`timers left running: ${world.timers.size}`)
      if (world.handles !== 0) world.events.push(`file handles left open: ${world.handles}`)
      return { text: world.events.join("\n"), outOfDomain }
    }
    let result: unknown
    try {
      result = target(...args)
    } catch (error) {
      fail(error, "throws")
      if (world.pending.length === 0 && world.timers.size === 0) return finish()
      return this.settleAll(world, fail).then(finish)
    }
    if (!isPromise(result)) {
      world.events.push(`returns ${snapshot(result)}`)
      if (world.pending.length === 0 && world.timers.size === 0) return finish()
    }
    return this.drive(world, result, fail).then(finish)
  }

  private async drive(world: World, result: unknown, fail: (error: unknown, verb: string) => void): Promise<void> {
    if (isPromise(result)) {
      let settled = false
      result.then(
        (value) => {
          settled = true
          world.events.push(`resolves ${snapshot(value)}`)
        },
        (error) => {
          settled = true
          fail(error, "rejects")
        }
      )
      for (let step = 0; step < 200; step += 1) {
        await nextTurn()
        if (settled) break
        if (!this.advance(world, fail)) break
      }
      if (!settled) world.events.push("never settles")
    }
    this.tick(world, fail)
    if (typeof result === "function" && result.length === 0) {
      world.events.push("caller invokes the returned function")
      try {
        ;(result as () => unknown)()
      } catch (error) {
        fail(error, "throws")
      }
      this.tick(world, fail)
    }
    await this.settleAll(world, fail)
  }

  /** Settles the oldest async call, else fires the earliest one-shot timer. */
  private advance(world: World, fail: (error: unknown, verb: string) => void): boolean {
    const work = world.pending.shift()
    if (work !== undefined) {
      world.events.push(`settle ${work.name}`)
      work.settle()
      return true
    }
    const timer = [...world.timers.values()].filter((item) => !item.every).sort((a, b) => a.at - b.at || a.id - b.id)[0]
    if (timer === undefined) return false
    world.timers.delete(timer.id)
    world.now = Math.max(world.now, timer.at)
    try {
      timer.run()
    } catch (error) {
      fail(error, "timer throws")
    }
    return true
  }

  private tick(world: World, fail: (error: unknown, verb: string) => void): void {
    for (const timer of [...world.timers.values()]) {
      if (!timer.every) continue
      try {
        timer.run()
      } catch (error) {
        fail(error, "timer throws")
      }
    }
  }

  private async settleAll(world: World, fail: (error: unknown, verb: string) => void): Promise<void> {
    for (let step = 0; step < 50; step += 1) {
      await nextTurn()
      if (world.pending.length === 0 || !this.advance(world, fail)) return
    }
  }
}

// Dropping an `await` can orphan a rejection. That is the behaviour under test, not a harness failure.
let guarded = false
export const tolerateOrphanedRejections = (): void => {
  if (guarded) return
  guarded = true
  process.on("unhandledRejection", () => {})
}
