/**
 * One host process: a build of a flow over the package's real SQLite engine.
 *
 * Opening a second host on the same file is a deploy. `today` is the published
 * interpreter, untouched; a policy puts `Upgrade` in its place. Both get the
 * same flow, implementations and database.
 */

import * as DurableEngineState from "@smthrs/engine-store/DurableEngineState"
import { DurableDeferred, type Flow, HumanTask, Interpreter } from "@smthrs/flow"
import { TestNodeRuntime } from "@smthrs/platform-node"
import { RunStore } from "@smthrs/run-store"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import * as Upgrade from "../src/Upgrade.ts"

export type AnyFlow = Flow.Flow<string, any, any, any, any>
export type Implementations = Layer.Layer<any, never, any>

export interface Build {
  readonly flow: AnyFlow
  readonly implementations: Implementations
  /** Absent for the published interpreter. */
  readonly policy?: Upgrade.Policy | undefined
}

export interface Settled {
  readonly status: string
  readonly value: unknown
  /** The typed code or tag a failed run ended with. */
  readonly code: string | undefined
  readonly message: string | undefined
}

const errorOf = (exit: any): { code?: string; _tag?: string; message?: string } | undefined => {
  const reason = exit?.cause?.reasons?.[0]
  return reason?.error ?? reason?.defect
}

export const open = (file: string, build: Build, hostId = "host") => {
  const { flow, implementations, policy } = build
  const registered: Layer.Layer<any, any, any> = policy === undefined
    ? Interpreter.layerWithImplementations(flow, implementations as never)
    : Upgrade.layer(flow, implementations as never, policy)
  const runtime = ManagedRuntime.make(
    registered.pipe(
      Layer.provideMerge(TestNodeRuntime.durableEngine(file, hostId)),
      Layer.provideMerge(Logger.layer([]))
    ) as Layer.Layer<any>
  )
  const run = <A>(effect: Effect.Effect<A, any, any>): Promise<A> => runtime.runPromise(effect as Effect.Effect<A>)

  const status = (id: string) =>
    Effect.flatMap(RunStore.RunStore, (runs) => Effect.map(Effect.orDie(runs.get(id)), (row) => row.status))
  const poll = (id: string) =>
    Effect.gen(function*() {
      const polled: any = yield* Effect.exit(flow.poll(id) as Effect.Effect<any>)
      const result: any = polled._tag === "Success" ? Option.getOrUndefined(polled.value) : { exit: polled }
      const exit = result?.exit
      const error = errorOf(exit)
      const settled: Settled = {
        status: yield* status(id),
        value: exit?._tag === "Success" ? exit.value : undefined,
        code: error?.code ?? error?._tag,
        message: error?.message
      }
      return settled
    })
  /** Waits until the run is neither queued nor running, and has stayed so. */
  const quiet = (id: string) =>
    Effect.gen(function*() {
      let still = 0
      for (let turn = 0; turn < 600 && still < 3; turn++) {
        const now = yield* status(id)
        still = now === "running" || now === "pending" ? 0 : now === "suspended" ? still + 1 : 3
        if (still < 3) yield* Effect.sleep("8 millis")
      }
      return yield* poll(id)
    })

  return {
    run,
    start: (id: string, payload: unknown) =>
      run(
        Effect.andThen(
          flow.execute(payload as never, { executionId: id, discard: true }) as Effect.Effect<any>,
          quiet(id)
        )
      ),
    /** Starts a run and does not wait for it to stop. */
    begin: (id: string, payload: unknown) =>
      run(flow.execute(payload as never, { executionId: id, discard: true }) as Effect.Effect<any>),
    /** Waits for a run to end, through whatever it waits for on the way. */
    finished: (id: string) =>
      run(Effect.gen(function*() {
        for (let turn = 0; turn < 1_000 && !RunStore.isTerminalRunStatus(yield* status(id)); turn++) {
          yield* Effect.sleep("10 millis")
        }
        return yield* poll(id)
      })),
    resume: (id: string) => run(Effect.andThen(Effect.exit(flow.resume(id) as Effect.Effect<any>), quiet(id))),
    settled: (id: string) => run(quiet(id)),
    /** Answers a human task with the token its link carries. */
    approve: (id: string, name = "approve", of: { readonly flow: AnyFlow; readonly id: string } = { flow, id }) =>
      run(Effect.gen(function*() {
        const deferred = HumanTask.deferred(name, 1)
        const token = DurableDeferred.tokenFromExecutionId(deferred, { flow: of.flow, executionId: of.id })
        yield* Effect.exit(DurableDeferred.succeed(deferred, { token, value: true }) as Effect.Effect<any>)
        return yield* quiet(id)
      })),
    preview: (id: string) => run(Upgrade.preview(flow, policy ?? { release: 1 }, id)),
    /** Why the run is parked, as every listing of waiting runs shows it. */
    waiting: (id: string) =>
      run(
        Effect.flatMap(DurableEngineState.DurableEngineState, (state) =>
          Effect.map(state.waiting(id), Option.getOrUndefined))
      ),
    close: () => runtime.dispose()
  }
}

export type Host = ReturnType<typeof open>
