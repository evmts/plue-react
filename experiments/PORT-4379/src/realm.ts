/**
 * The sealed interpreter a model's script runs in: a fresh QuickJS realm with
 * no host globals, no clock and no randomness, whose one door out is
 * `ctx.call`.
 *
 * It differs from the original in one way. The original settles one call,
 * then looks at the next; this one reports every call the script has issued
 * and lets the engine decide which can run at once. The script needs nothing
 * new: `Promise.all` was always how a script says "these can go together".
 *
 * This is an experiment's sandbox. It keeps the original's limits but not its
 * hardening against scripts that rewrite the realm's own intrinsics.
 */
import variant from "@jitl/quickjs-singlefile-browser-release-sync"
import { newQuickJSWASMModuleFromVariant, type QuickJSDeferredPromise } from "quickjs-emscripten-core"
import type { Json } from "./key.ts"

export type Outcome =
  | { readonly _tag: "Done"; readonly value: Json }
  | { readonly _tag: "To"; readonly script: string }
  | { readonly _tag: "Park"; readonly reason: { readonly code: string; readonly message: string } }

export interface Issued {
  readonly id: number
  readonly name: string
  readonly payload: Json
}

export interface Realm {
  /** Runs the script as far as it can go and returns the calls it issued on the way. */
  readonly step: () => { readonly calls: ReadonlyArray<Issued>; readonly end?: Outcome | { readonly failed: string } }
  readonly resolve: (id: number, value: Json) => void
  readonly close: () => void
}

const prelude = `(() => {
  const { parse, stringify } = JSON, { getPrototypeOf, keys } = Object, { isArray } = Array, { isFinite } = Number
  const plain = Object.prototype, bridge = globalThis.__issue
  const check = (value, depth) => {
    if (value === null || typeof value === "boolean" || typeof value === "string") return
    if (typeof value === "number" && isFinite(value)) return
    if (typeof value !== "object" || depth > 128) throw new TypeError("not JSON-serializable")
    const parent = getPrototypeOf(value)
    if (!isArray(value) && parent !== plain && parent !== null) throw new TypeError("not JSON-serializable")
    if (isArray(value)) for (let i = 0; i < value.length; i++) check(value[i], depth + 1)
    else for (const key of keys(value)) check(value[key], depth + 1)
  }
  const encode = (value) => { check(value, 0); return stringify(value) }
  delete globalThis.__issue; delete globalThis.Date; delete Math.random
  globalThis.ctx = Object.freeze({ call: async (name, payload = null) => {
    if (typeof name !== "string") throw new TypeError("ctx.call takes a call name")
    return parse(await bridge(name, encode(payload)))
  } })
  globalThis.done = (value = null) => ({ _tag: "Done", value })
  globalThis.to = (script) => ({ _tag: "To", script: typeof script === "string" ? script : script?.text })
  globalThis.park = (code, message = "") => ({ _tag: "Park", reason: { code, message } })
  return async (body) => encode(await body())
})()`

const outcomeOf = (value: unknown): Outcome | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const { _tag: tag, script, reason } = value as { _tag?: unknown; script?: unknown; reason?: any }
  if (tag === "Done" && "value" in value) return value as Outcome
  if (tag === "To" && typeof script === "string") return value as Outcome
  return tag === "Park" && typeof reason?.code === "string" && typeof reason.message === "string"
    ? value as Outcome
    : undefined
}

let loading: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined

/** Opens a realm on one script. A script that does not parse fails at its first step, like any other failure. */
export const open = async (script: string): Promise<Realm> => {
  const module = await (loading ??= newQuickJSWASMModuleFromVariant(variant))
  const runtime = module.newRuntime()
  runtime.setMemoryLimit(64 * 1024 * 1024)
  runtime.setMaxStackSize(256 * 1024)
  let polls = 0
  runtime.setInterruptHandler(() => ++polls > 10_000)
  const vm = runtime.newContext()
  const unsettled = new Map<number, QuickJSDeferredPromise>()
  let calls: Array<Issued> = []
  let next = 0
  vm.newFunction("issue", (name, payload) => {
    const id = next++
    const deferred = vm.newPromise()
    unsettled.set(id, deferred)
    calls.push({ id, name: vm.getString(name), payload: JSON.parse(vm.getString(payload)) })
    return deferred.handle
  }).consume((issue) => vm.setProp(vm.global, "__issue", issue))

  const messageOf = (handle: Parameters<typeof vm.dump>[0]): string => {
    const text = vm.typeof(handle) === "object" ? vm.getProp(handle, "message") : handle.dup()
    return text.consume((value) => vm.getString(value).slice(0, 8192))
  }
  const run = vm.unwrapResult(vm.evalCode(prelude))
  const body = vm.evalCode(`(async () => {\n${script}\n})`)
  const started = body.error === undefined ? vm.callFunction(run, vm.undefined, body.value) : body
  const broken = started.error === undefined ? undefined : messageOf(started.error)

  return {
    step: () => {
      if (broken !== undefined || started.error !== undefined) return { calls: [], end: { failed: broken ?? "" } }
      const jobs = runtime.executePendingJobs()
      const crashed = jobs.error === undefined ? undefined : messageOf(jobs.error)
      jobs.dispose()
      const issued = calls
      calls = []
      if (crashed !== undefined) return { calls: issued, end: { failed: crashed } }
      const state = vm.getPromiseState(started.value)
      if (state.type === "pending") return { calls: issued }
      if (state.type === "rejected") return { calls: issued, end: { failed: state.error.consume(messageOf) } }
      const outcome = outcomeOf(JSON.parse(state.value.consume((value) => vm.getString(value))))
      return { calls: issued, end: outcome ?? { failed: "the script returned no done, to or park" } }
    },
    resolve: (id, value) => {
      const deferred = unsettled.get(id)
      unsettled.delete(id)
      if (deferred === undefined) return
      vm.newString(JSON.stringify(value)).consume((text) => deferred.resolve(text))
      deferred.dispose()
    },
    close: () => {
      try {
        // A runtime freed with jobs still queued leaks what they hold, so let them finish; nobody reads what they ask.
        for (let turns = 0; runtime.hasPendingJob() && turns < 1000; turns++) runtime.executePendingJobs().dispose()
        for (const deferred of unsettled.values()) deferred.dispose()
        if (started.error === undefined) started.value.dispose()
        else started.error.dispose()
        if (body !== started && body.error === undefined) body.value.dispose()
        run.dispose()
        vm.dispose()
        runtime.dispose()
      } catch { /* a realm that blew its own stack can refuse to be torn down; its result is already known */ }
    }
  }
}
