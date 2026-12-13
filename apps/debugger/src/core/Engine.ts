/**
 * The durable engine this program hosts: one `NodeRuntime.layerHost` over
 * SQLite in the data directory. A script revision is registered when a run
 * needs it; the engine's own `RunInspection` is the only reader of runs.
 */
import { RunInspection } from "@smthrs/engine-store"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Cause from "effect/Cause"
import * as Console from "effect/Console"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import type * as Schema from "effect/Schema"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Scope from "effect/Scope"
import { Console as NodeConsole } from "node:console"
import { pathToFileURL } from "node:url"
import { compileProjectSync } from "vibelang/project"
import * as Source from "./Source.ts"
import type { Store } from "./Store.ts"

export type Inspection = RunInspection.Inspection
export type RunSummary = RunInspection.RunSummary

export class EngineError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/** The part of a flow this host calls. A script's flows are checked by its own compile, not here. */
interface ScriptFlow {
  readonly _tag: string
  readonly execute: (payload: unknown, options: { readonly executionId: string }) => Effect.Effect<unknown, unknown, never>
  readonly resume: (executionId: string) => Effect.Effect<void, never, never>
  readonly interrupt: (executionId: string) => Effect.Effect<void, unknown, never>
  readonly retryFrom: (source: string, options: { readonly step: string; readonly executionId: string }) => Effect.Effect<string, unknown, never>
}

interface Registered {
  readonly scriptId: string
  readonly revision: number
  readonly root: ScriptFlow
  readonly tags: ReadonlyArray<string>
  readonly scope: Scope.Closeable
  readonly context: Context.Context<never>
}

export interface Engine {
  /** Compiles one staged revision. An empty result means it compiles. */
  readonly compile: (scriptId: string, revision: number) => ReadonlyArray<Source.Diagnostic>
  /** Starts a run and returns once the engine has recorded it. */
  readonly start: (scriptId: string, revision: number, runId: string, input: unknown) => Promise<void>
  /** Registers a revision and resumes a run a previous process left unfinished. */
  readonly recover: (scriptId: string, revision: number, runId: string) => Promise<void>
  readonly cancel: (scriptId: string, revision: number, runId: string) => Promise<void>
  /** Runs a settled run again from one step, under the previously recorded id. */
  readonly retryFrom: (scriptId: string, revision: number, runId: string, step: string, executionId: string) => Promise<void>
  readonly inspect: (runId: string) => Promise<Inspection | undefined>
  readonly list: (runIds: ReadonlyArray<string>) => Promise<ReadonlyArray<RunSummary>>
  /** Resolves when no run started here is still executing. */
  readonly idle: () => Promise<void>
  readonly close: () => Promise<void>
}

const isFlow = (value: unknown): value is ScriptFlow =>
  (typeof value === "object" || typeof value === "function") && value !== null && "execute" in value && "poll" in value &&
  "_tag" in value && typeof value._tag === "string"

const messageOf = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

export const make = (store: Store, hostId: string): Engine => {
  const host = NodeRuntime.layerHost(
    // No capability rules: a script's actions reach no file, process or network through the guarded host.
    { filename: store.engineFile, workspaceRoot: store.workspace, owner: { hostId }, rules: [], signals: [] },
    Layer.empty
  )
  const runtime = ManagedRuntime.make(
    RunInspection.layerWith({ unknownFlows: "asStored" }).pipe(
      Layer.provideMerge(host),
      // Standard output belongs to the command's answer and to MCP's stdio frames.
      Layer.provideMerge(Layer.succeed(Logger.LogToStderr, true)),
      // The engine's own progress lines stay out of the terminal; a script's logs still reach its run's journal.
      Layer.provideMerge(Logger.layer([])),
      // A script's `Console.log` must not reach standard output either: it would break MCP's stdio frames.
      Layer.provideMerge(Layer.succeed(Console.Console, new NodeConsole(process.stderr, process.stderr)))
    ) as Layer.Layer<RunInspection.RunInspection, unknown, never>
  )
  const registered = new Map<string, Registered>()
  const owners = new Map<string, string>()
  const active = new Map<string, Promise<unknown>>()
  const keyOf = (scriptId: string, revision: number) => `${scriptId}@${revision}`

  const running = async (key: string): Promise<boolean> => {
    for (const [runId, owner] of owners) {
      if (owner !== key) continue
      const view = await inspect(runId)
      if (view === undefined) continue
      if (view.run.status === "running" || view.run.status === "pending" || view.run.status === "suspended") return true
      // A settled run never runs again under this id; stop asking about it.
      owners.delete(runId)
    }
    return false
  }

  // One registration at a time: two first runs of different revisions must not both pass the
  // collision check before either has registered.
  let queue: Promise<unknown> = Promise.resolve()
  const register = (scriptId: string, revision: number): Promise<Registered> => {
    const next = queue.then(() => registerNow(scriptId, revision))
    queue = next.catch(() => undefined)
    return next
  }

  const registerNow = async (scriptId: string, revision: number): Promise<Registered> => {
    const key = keyOf(scriptId, revision)
    const existing = registered.get(key)
    if (existing !== undefined) return existing
    let module: Record<string, unknown>
    try {
      module = await import(pathToFileURL(store.scriptFile(scriptId, revision)).href)
    } catch (error) {
      throw new EngineError("load_failed", error instanceof Error ? error.message.split("\n").slice(0, 12).join("\n") : String(error))
    }
    const root = module.default
    if (!isFlow(root)) throw new EngineError("load_failed", "The script's default export is not a flow")
    const flows = Object.values(module).filter(isFlow)
    const tags = flows.map((flow) => flow._tag)
    // The source check reads tags from text; this reads the tags the module really declared.
    const outside = tags.find((tag) => !Source.inScope(scriptId, tag))
    if (root._tag !== scriptId || outside !== undefined) {
      throw new EngineError("tag_refused", `Flow "${outside ?? root._tag}" is outside script "${scriptId}"`)
    }
    // One body per tag: a newer revision replaces an older one only when the older has nothing running.
    for (const [otherKey, other] of registered) {
      if (!other.tags.some((tag) => tags.includes(tag))) continue
      if (await running(otherKey)) {
        throw new EngineError("revision_busy", `Revision ${other.revision} of "${other.scriptId}" still has a run in flight; wait for it or cancel it`)
      }
      await runtime.runPromise(Scope.close(other.scope, Exit.void))
      registered.delete(otherKey)
    }
    const implementations = (Layer.isLayer(module.layer) ? module.layer : Layer.empty) as Layer.Layer<never>
    const interpreters = flows.map((flow) => Interpreter.layer(flow as unknown as Flow.Flow<string, Flow.AnyStructSchema, Schema.Top, Schema.Top, never>)) as unknown as [
      Layer.Layer<never>
    ]
    const registration = Layer.mergeAll(...interpreters).pipe(
      Layer.provideMerge(implementations),
      Layer.provideMerge(Action.layerImplementations)
    ) as unknown as Layer.Layer<never>
    const scope = Scope.makeUnsafe()
    const built = await runtime.runPromiseExit(Layer.buildWithScope(registration, scope))
    if (Exit.isFailure(built)) {
      await runtime.runPromise(Scope.close(scope, Exit.void))
      throw new EngineError("register_failed", messageOf(built.cause))
    }
    const entry: Registered = { scriptId, revision, root, tags, scope, context: built.value }
    registered.set(key, entry)
    return entry
  }

  const inspect = async (runId: string): Promise<Inspection | undefined> => {
    const exit = await runtime.runPromiseExit(Effect.gen(function*() {
      const service = yield* RunInspection.RunInspection
      return yield* service.inspect(runId, { limit: RunInspection.maximumJournalPage })
    }))
    return Exit.isSuccess(exit) ? exit.value : undefined
  }

  const drive = (entry: Registered, runId: string, effect: Effect.Effect<unknown, unknown, never>): void => {
    owners.set(runId, keyOf(entry.scriptId, entry.revision))
    const settled = runtime.runPromiseExit(effect).finally(() => active.delete(runId))
    active.set(runId, settled)
  }

  /** Keeps a run the engine drives by itself (a retry) counted as in flight until it settles. */
  const watch = (entry: Registered, runId: string): void => {
    owners.set(runId, keyOf(entry.scriptId, entry.revision))
    const settled = (async () => {
      for (;;) {
        const view = await inspect(runId)
        if (view === undefined || (view.run.status !== "running" && view.run.status !== "pending")) return
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    })().finally(() => active.delete(runId))
    active.set(runId, settled)
  }

  return {
    compile: (scriptId, revision) => {
      const file = store.scriptFile(scriptId, revision)
      const result = compileProjectSync({ project: file.replace(/flow\.vibe$/, "tsconfig.json") })
      return result.errors.map((error) => ({
        line: error.line ?? 1,
        column: error.column ?? 1,
        code: error.code,
        message: error.text.split(store.root).join("<data>")
      }))
    },
    start: async (scriptId, revision, runId, input) => {
      const entry = await register(scriptId, revision)
      drive(entry, runId, Effect.provide(entry.root.execute(input, { executionId: runId }), entry.context))
      const settled = active.get(runId)!
      // The engine writes the run before its first step; wait for that record, never for the result.
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await inspect(runId) !== undefined) return
        if (!active.has(runId)) break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      if (await inspect(runId) === undefined) {
        // Nothing was recorded: the payload did not decode, or the engine refused the run.
        const exit = await settled as Exit.Exit<unknown, unknown>
        throw new EngineError("start_failed", Exit.isFailure(exit) ? messageOf(exit.cause).split("\n").slice(0, 4).map((line) => line.trim()).join(" ").slice(0, 300) : "The engine did not record the run")
      }
    },
    recover: async (scriptId, revision, runId) => {
      const entry = await register(scriptId, revision)
      drive(entry, runId, Effect.provide(entry.root.resume(runId), entry.context))
    },
    cancel: async (scriptId, revision, runId) => {
      const view = await inspect(runId)
      if (view === undefined || (view.run.status !== "running" && view.run.status !== "pending" && view.run.status !== "suspended")) {
        throw new EngineError("not_running", "That run is not in flight")
      }
      const entry = await register(scriptId, revision)
      const exit = await runtime.runPromiseExit(Effect.provide(entry.root.interrupt(runId), entry.context))
      if (Exit.isFailure(exit)) throw new EngineError("cancel_refused", messageOf(exit.cause))
    },
    retryFrom: async (scriptId, revision, runId, step, executionId) => {
      const entry = await register(scriptId, revision)
      const exit = await runtime.runPromiseExit(Effect.provide(entry.root.retryFrom(runId, { step, executionId }), entry.context))
      if (Exit.isFailure(exit)) throw new EngineError("retry_refused", messageOf(exit.cause))
      watch(entry, exit.value)
    },
    inspect,
    list: async (runIds) => {
      const runs: Array<RunSummary> = []
      // The engine lists at most `maximumListPage` ids at a time.
      for (let from = 0; from < runIds.length; from += RunInspection.maximumListPage) {
        const page = runIds.slice(from, from + RunInspection.maximumListPage)
        const listed = await runtime.runPromise(
          Effect.gen(function*() {
            const service = yield* RunInspection.RunInspection
            return yield* service.list({ runIds: page, roots: false, limit: RunInspection.maximumListPage })
          })
        )
        runs.push(...listed.runs)
      }
      return runs
    },
    idle: async () => {
      while (active.size > 0) await Promise.allSettled([...active.values()])
    },
    close: async () => {
      for (const entry of registered.values()) await runtime.runPromise(Scope.close(entry.scope, Exit.void))
      await runtime.dispose()
    }
  }
}
