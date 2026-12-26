import * as SecureRandom from "effect/crypto/SecureRandom"
/**
 * The adapter pinned against the contracts the durable engine enforces, using
 * runtime doubles that decorate the real in-memory `FlowRuntime`.
 *
 * The release policy requires the durable engine to
 * refuse `FlowRuntime.interruptUnsafe` with `unsafe_interrupt_unsupported`, so
 * an adapter that cancels through it cannot run one interrupt pin against the
 * only durable engine that ships. Nothing in the repository caught that,
 * because the applied suite binds the memory layer, whose `interruptUnsafe`
 * works. These cases make the refusal explicit, and bound the publication
 * confirmation the adapter ends every run with.
 */
import { FlowEngine } from "@smthrs/engine"
import { Flow, FlowRuntime } from "@smthrs/flow"
import * as Cause from "effect/Cause"
import * as EffectDigest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Latch from "effect/Latch"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as TestClock from "effect/testing/TestClock"
import * as EngineSubject from "../../src/EngineSubject.ts"
import * as FlowEngineLike from "../../src/FlowEngineLike.ts"
import { EngineUnavailableError } from "../../src/TestingError.ts"
import { describe, expect, it } from "../../src/Vitest.ts"

/** Decorates the in-memory runtime, keeping every other operation real. */
type Runtime = FlowRuntime.FlowRuntime["Service"]

const decorated = (
  decorate: (runtime: Runtime) => Partial<Runtime>
): Layer.Layer<EngineSubject.EngineSubject> =>
  FlowEngineLike.layerOver(
    Layer.effect(FlowRuntime.FlowRuntime)(
      Effect.map(
        FlowRuntime.FlowRuntime,
        (runtime) => FlowRuntime.FlowRuntime.of({ ...runtime, ...decorate(runtime) })
      )
    ).pipe(Layer.provide(FlowEngine.layerMemory))
  )

const realSubject = FlowEngineLike.layerOver(FlowEngine.layerMemory)

const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  TestClock.withLive(effect.pipe(Effect.timeout("3 seconds")))

const waiting: EngineSubject.FlowSpec = {
  name: "testing/engine-like/contract/waiting",
  steps: [{
    key: "waiting",
    sealed: false,
    kind: "step",
    run: () => Effect.never
  }]
}

const settling: EngineSubject.FlowSpec = {
  name: "testing/engine-like/contract/settling",
  steps: [{
    key: "settling",
    sealed: false,
    kind: "step",
    run: () => Effect.succeed("done")
  }]
}

const parkOnce = (name: string, resumed: Effect.Effect<string>): EngineSubject.FlowSpec => {
  let attempts = 0
  return {
    name,
    steps: [{
      key: "frontier",
      sealed: false,
      kind: "step",
      run: () => ++attempts === 1 ? Effect.interrupt : resumed
    }]
  }
}

const unsafeCalls = { count: 0 }

const countsUnsafe = decorated((real) => ({
  interruptUnsafe: (flow, executionId) =>
    Effect.suspend(() => {
      unsafeCalls.count += 1
      return real.interruptUnsafe(flow, executionId)
    })
}))

const refusesUnsafe = decorated(() => ({
  interruptUnsafe: (_flow, executionId) =>
    Effect.fail(
      new FlowRuntime.CancelRequestFailed({
        code: "unsafe_interrupt_unsupported",
        executionId,
        reason: "the durable engine has one cancellation path"
      })
    )
}))

const neverPublishes = decorated(() => ({ poll: () => Effect.succeed(Option.none()) }))

let polledResult: Flow.Result<unknown, unknown> = new Flow.Suspended()
const reportsScriptedResult = decorated(() => ({
  poll: ((_flow, _executionId) => Effect.succeed(Option.some(polledResult))) as Runtime["poll"]
}))

const missingPoll = new FlowRuntime.FlowExecutionNotFound({
  code: "execution_not_found",
  executionId: "testing/engine-like/contract/poll-failure"
})
const failsPollAndIgnoresInterrupt = decorated(() => ({
  poll: ((_flow, _executionId) => Effect.fail(missingPoll)) as Runtime["poll"],
  interrupt: ((_flow, _executionId) => Effect.void) as Runtime["interrupt"]
}))

let submissionError: unknown = new Error("submission refused")
const rejectsSubmission = decorated(() => ({
  execute: ((_flow, _options) => Effect.fail(submissionError)) as Runtime["execute"]
}))

// Refuses a bounded number of submissions before using the real runtime.
const refusesSubmissions = (count: number, error: unknown) =>
  decorated((real) => {
    let remaining = count
    return {
      execute: ((flow, options) =>
        Effect.suspend(() => {
          if (remaining === 0) return real.execute(flow, options)
          remaining -= 1
          return Effect.fail(error)
        })) as Runtime["execute"]
    }
  })

const cancelled = (executionId: string) =>
  Effect.gen(function*() {
    const engine = yield* EngineSubject.EngineSubject
    const running = yield* Effect.forkChild(
      engine.run({ flow: waiting, payload: undefined, executionId }),
      { startImmediately: true }
    )
    yield* Effect.yieldNow
    yield* engine.interrupt(executionId)
    expect((yield* Fiber.join(running)).status).toBe("aborted")
    return yield* engine.result(executionId)
  })

describe("FlowEngineLike honours the durable cancellation contract", () => {
  it.scoped("preserves an observed abort when the runtime no longer has the execution", () =>
    cancelled(missingPoll.executionId).pipe(
      Effect.tap((result) => Effect.sync(() => expect(result.status).toBe("aborted"))),
      Effect.provide(decorated(() => ({ poll: () => Effect.fail(missingPoll) }))),
      bounded
    ))

  it.scoped("leaves a parked attempt joinable and cancellable after a refused interrupt", () => {
    const executionId = "testing/engine-like/contract/retry-cancel"
    const refusal = new FlowRuntime.CancelRequestFailed({
      code: "cancel_request_failed",
      executionId,
      reason: "cancellation record unavailable"
    })
    let requests = 0
    const subject = decorated((real) => ({
      interrupt: (flow, id) => ++requests === 1 ? Effect.fail(refusal) : real.interrupt(flow, id)
    }))
    return Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      const flow: EngineSubject.FlowSpec = {
        name: executionId,
        steps: [{ key: "park", sealed: false, kind: "step", run: () => Effect.interrupt }]
      }
      const options = { flow, executionId, payload: undefined }
      const parked = yield* engine.run(options)
      expect(parked.status).toBe("suspended")
      expect(yield* engine.interrupt(executionId).pipe(Effect.flip)).toBe(refusal)
      expect(yield* engine.result(executionId)).toEqual(parked)
      expect(yield* engine.run(options)).toEqual(parked)

      yield* engine.interrupt(executionId)
      expect(requests).toBe(2)
      expect(yield* engine.run(options)).toEqual({ executionId, status: "aborted" })
      expect(yield* engine.resume(executionId)).toEqual({ executionId, status: "aborted" })
    }).pipe(Effect.provide(subject), bounded)
  })

  it.scoped("cancels through interrupt and never touches interruptUnsafe", () =>
    Effect.gen(function*() {
      const result = yield* cancelled("testing/engine-like/contract/cancel")
      expect(result.status).toBe("aborted")
      expect(unsafeCalls.count).toBe(0)
    }).pipe(Effect.provide(countsUnsafe)))

  it.scoped("still cancels when the runtime refuses interruptUnsafe the way the durable engine does", () =>
    Effect.gen(function*() {
      const result = yield* cancelled("testing/engine-like/contract/refused")
      expect(result.status).toBe("aborted")
    }).pipe(Effect.provide(refusesUnsafe)))
})

describe("FlowEngineLike bounds its publication confirmation", () => {
  for (const fault of ["missing execution", "poll defect"] as const) {
    it.scoped(`refuses to report a successful body after a ${fault}`, () => {
      const subject = decorated(() => ({
        poll: () => fault === "missing execution" ? Effect.fail(missingPoll) : Effect.die(new Error("poll failed"))
      }))
      return Effect.gen(function*() {
        const engine = yield* EngineSubject.EngineSubject
        const executionId = missingPoll.executionId
        const options = { flow: settling, executionId, payload: undefined }
        for (const read of [engine.run(options), engine.result(executionId), engine.resume(executionId)]) {
          const error = yield* read.pipe(Effect.flip)
          expect(error).toMatchObject({ code: "engine_unavailable" })
          expect((error as EngineUnavailableError).message).toContain(`${executionId} failed while polling`)
        }
        expect(yield* engine.journal(executionId)).toHaveLength(1)
      }).pipe(Effect.provide(subject))
    })
  }

  it.scoped("fails typed instead of spinning when the runtime never publishes a result", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      const error = yield* engine.run({
        flow: settling,
        payload: undefined,
        executionId: "testing/engine-like/contract/unpublished"
      }).pipe(Effect.flip)
      expect(error._tag).toBe("EngineUnavailableError")
      expect((error as { readonly message: string }).message).toContain("did not publish its result")
    }).pipe(Effect.provide(neverPublishes)))
})

describe("FlowEngineLike confirms cancellation of parked rounds", () => {
  for (const publication of ["delayed", "missing"] as const) {
    it.scoped(`${publication} cancellation publication is bounded`, () => {
      let cancelling = false
      let polls = 0
      const subject = decorated((real) => ({
        interrupt: (flow, executionId) => {
          cancelling = true
          return real.interrupt(flow, executionId)
        },
        poll: (flow, executionId) => {
          if (cancelling && (publication === "missing" || polls++ < 3)) {
            return Effect.succeed(Option.none())
          }
          return real.poll(flow, executionId)
        }
      }))
      return Effect.gen(function*() {
        const engine = yield* EngineSubject.EngineSubject
        const executionId = `testing/engine-like/contract/cancel-${publication}`
        const flow: EngineSubject.FlowSpec = {
          name: executionId,
          steps: [{ key: "park", sealed: false, kind: "step", run: () => Effect.interrupt }]
        }
        const options = { flow, payload: undefined, executionId }
        expect((yield* engine.run(options)).status).toBe("suspended")

        if (publication === "missing") {
          const error = yield* engine.interrupt(executionId).pipe(Effect.flip)
          expect(error).toMatchObject({ code: "engine_unavailable" })
          expect((error as EngineUnavailableError).message).toContain("did not publish its cancellation result")
          expect(yield* bounded(engine.run(options).pipe(Effect.flip))).toBe(error)
        } else {
          yield* engine.interrupt(executionId)
          expect(yield* engine.resume(executionId)).toEqual({ executionId, status: "aborted" })
        }
      }).pipe(Effect.provide(subject))
    })
  }
})

describe("FlowEngineLike keeps one settlement per attempt", () => {
  it.scoped("isolates anonymous executions in two adapters sharing the same runtime", () =>
    Effect.gen(function*() {
      const first = yield* FlowEngineLike.make()
      const second = yield* FlowEngineLike.make()
      const options = { flow: settling, payload: "same", idempotencyKey: "same" }
      const left = yield* first.run(options)
      const right = yield* second.run(options)
      expect(left).toMatchObject({ status: "completed", value: "done" })
      expect(right).toMatchObject({ status: "completed", value: "done" })
      expect(right.executionId).not.toBe(left.executionId)
      expect(yield* first.run(options)).toEqual(left)
      expect(yield* second.run(options)).toEqual(right)
      expect(yield* first.journal(left.executionId)).toHaveLength(1)
      expect(yield* second.journal(right.executionId)).toHaveLength(1)
    }).pipe(
      Effect.provide([FlowEngine.layerMemory, EffectDigest.layerWebCrypto, SecureRandom.layerWebCrypto]),
      bounded
    ))

  it.scoped("joins a concurrent resume that won while checking publication", () =>
    Effect.gen(function*() {
      const entered = yield* Latch.make()
      const release = yield* Latch.make()
      let pause = false
      let drives = 0
      const subject = decorated((real) => ({
        poll: (flow, id) => {
          if (!pause) return real.poll(flow, id)
          pause = false
          return Effect.andThen(entered.open, Effect.andThen(release.await, real.poll(flow, id)))
        },
        resume: (flow, id) => {
          drives++
          return real.resume(flow, id)
        }
      }))
      yield* Effect.gen(function*() {
        const engine = yield* EngineSubject.EngineSubject
        const executionId = "testing/engine-like/contract/concurrent-resume"
        const flow = parkOnce(executionId, Effect.succeed("done"))
        expect((yield* engine.run({ flow, executionId, payload: undefined })).status).toBe("suspended")
        pause = true
        const slow = yield* engine.resume(executionId).pipe(Effect.forkChild({ startImmediately: true }))
        yield* entered.await
        const winner = yield* engine.resume(executionId)
        expect(winner).toEqual({ executionId, status: "completed", value: "done" })
        yield* release.open
        expect(yield* Fiber.join(slow)).toEqual(winner)
        expect(drives).toBe(1)
      }).pipe(Effect.provide(subject))
    }).pipe(bounded))

  for (const failure of ["defect", "interruption", "failed recovery poll", "defect after admission"] as const) {
    it.scoped(`releases joiners and preserves retry after a resume ${failure}`, () =>
      Effect.gen(function*() {
        const entered = yield* Latch.make()
        const release = yield* Latch.make()
        const finish = yield* Latch.make()
        const defect = new Error("resume failed")
        let failPoll = false
        let requests = 0
        const subject = decorated((real) => ({
          resume: (flow, id) =>
            Effect.gen(function*() {
              if (++requests > 1) return yield* real.resume(flow, id)
              if (failure === "defect after admission") yield* real.resume(flow, id)
              yield* entered.open
              yield* release.await
              failPoll = failure === "failed recovery poll"
              return yield* Effect.die(defect)
            }),
          poll: (flow, id) => {
            if (!failPoll) return real.poll(flow, id)
            failPoll = false
            return Effect.fail(missingPoll)
          }
        }))
        yield* Effect.gen(function*() {
          const engine = yield* EngineSubject.EngineSubject
          const executionId = `testing/engine-like/contract/resume-${failure}`
          const flow = parkOnce(executionId, Effect.as(finish.await, "done"))
          const options = { flow, executionId, payload: undefined }
          const parked = yield* engine.run(options)
          expect(parked.status).toBe("suspended")
          const first = yield* engine.resume(executionId).pipe(Effect.forkChild({ startImmediately: true }))
          yield* entered.await
          const joiner = yield* engine.run(options).pipe(Effect.forkChild({ startImmediately: true }))
          if (failure === "interruption") yield* Fiber.interrupt(first)
          else yield* release.open
          const exit = yield* Fiber.await(first)
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) {
            if (failure === "interruption") expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
            else expect(Cause.squash(exit.cause)).toBe(defect)
          }
          yield* finish.open
          const done = { executionId, status: "completed", value: "done" }
          expect(yield* Fiber.join(joiner)).toEqual(failure === "defect after admission" ? done : parked)
          expect(yield* engine.resume(executionId)).toEqual(done)
          expect(yield* engine.run(options)).toEqual(done)
          expect(requests).toBe(failure === "defect after admission" ? 1 : 2)
        }).pipe(Effect.provide(subject))
      }).pipe(bounded))
  }

  it.scoped("joins a live body through resume without losing its settlement", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      const started = yield* Latch.make()
      const release = yield* Latch.make()
      const executionId = "testing/engine-like/contract/live-resume"
      const flow: EngineSubject.FlowSpec = {
        name: executionId,
        steps: [{
          key: "gated",
          sealed: false,
          kind: "step",
          run: () => Effect.andThen(started.open, release.await).pipe(Effect.as("done"))
        }]
      }
      const options = { flow, executionId, payload: undefined }
      const first = yield* engine.run(options).pipe(Effect.forkChild({ startImmediately: true }))
      yield* started.await
      const resume = yield* engine.resume(executionId).pipe(Effect.forkChild({ startImmediately: true }))
      const joiner = yield* engine.run(options).pipe(Effect.forkChild({ startImmediately: true }))
      yield* release.open
      for (const fiber of [first, resume, joiner]) {
        expect(yield* Fiber.join(fiber)).toEqual({ executionId, status: "completed", value: "done" })
      }
      expect(yield* engine.journal(executionId)).toHaveLength(1)
    }).pipe(Effect.provide(realSubject), bounded))

  it.scoped("claims the id and idempotency key before registration yields", () =>
    Effect.gen(function*() {
      const entered = yield* Latch.make()
      const release = yield* Latch.make()
      let registrations = 0
      const subject = decorated((real) => ({
        register: (flow, execute, options) =>
          Effect.suspend(() => {
            const register = real.register(flow, execute, options)
            return ++registrations === 1
              ? Effect.andThen(entered.open, Effect.andThen(release.await, register))
              : register
          })
      }))
      yield* Effect.gen(function*() {
        const engine = yield* EngineSubject.EngineSubject
        const executionId = "testing/engine-like/contract/register"
        const options = { flow: settling, executionId, idempotencyKey: "register-once", payload: undefined }
        const first = yield* engine.run(options).pipe(Effect.forkChild({ startImmediately: true }))
        yield* entered.await
        const byId = yield* engine.run({ flow: settling, executionId, payload: undefined })
          .pipe(Effect.forkChild({ startImmediately: true }))
        const byKey = yield* engine.run({ ...options, executionId: "ignored" })
          .pipe(Effect.forkChild({ startImmediately: true }))
        expect(registrations).toBe(1)
        expect(yield* engine.run({ ...options, payload: "different" }).pipe(Effect.flip))
          .toMatchObject({ code: "execution_conflict", field: "payload" })
        yield* release.open
        for (const fiber of [first, byId, byKey]) {
          expect(yield* Fiber.join(fiber)).toEqual({ executionId, status: "completed", value: "done" })
        }
        expect(yield* engine.journal(executionId)).toHaveLength(1)
        expect(registrations).toBe(1)
      }).pipe(Effect.provide(subject))
    }).pipe(bounded))
})

describe("FlowEngineLike projects every runtime result", () => {
  it.scoped("reports a known live execution as suspended when poll has no result", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      const started = yield* Latch.make()
      const executionId = "testing/engine-like/contract/live-result"
      const running = yield* engine.run({
        flow: {
          name: "testing/engine-like/contract/live-result",
          steps: [{
            key: "waiting",
            sealed: false,
            kind: "step",
            run: () => Effect.andThen(started.open, Effect.never)
          }]
        },
        payload: undefined,
        executionId
      }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* started.await

      expect(yield* engine.result(executionId)).toEqual({ executionId, status: "suspended" })
      yield* engine.interrupt(executionId)
      expect((yield* Fiber.join(running)).status).toBe("aborted")
    }).pipe(Effect.provide(realSubject)))

  it.scoped("distinguishes suspension, success, handoff, failure, and interruption", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      const started = yield* Latch.make()
      const executionId = "testing/engine-like/contract/result-projection"
      const running = yield* engine.run({
        flow: {
          name: "testing/engine-like/contract/result-projection",
          steps: [{
            key: "waiting",
            sealed: false,
            kind: "step",
            run: () => Effect.andThen(started.open, Effect.never)
          }]
        },
        payload: undefined,
        executionId
      }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* started.await

      polledResult = new Flow.Suspended()
      expect(yield* engine.result(executionId)).toEqual({ executionId, status: "suspended" })

      polledResult = new Flow.Complete({ exit: Exit.succeed(undefined) })
      expect(yield* engine.result(executionId)).toEqual({ executionId, status: "completed" })

      polledResult = new Flow.Complete({ exit: Exit.succeed("published") })
      expect(yield* engine.result(executionId)).toEqual({ executionId, status: "completed", value: "published" })

      polledResult = new Flow.Handoff({ flow: "next-round", payload: { cursor: 2 } })
      const handoff = yield* engine.result(executionId)
      expect(handoff.status).toBe("failed")
      expect(handoff.value).toMatchObject({ code: "engine_unavailable" })
      expect((handoff.value as EngineUnavailableError).message).toContain("handed off to flow next-round")

      const refused = new EngineUnavailableError({ message: "runtime refusal" })
      polledResult = new Flow.Complete({ exit: Exit.fail(refused) })
      expect(yield* engine.result(executionId)).toMatchObject({
        executionId,
        status: "failed",
        value: { code: "engine_unavailable", message: "runtime refusal" }
      })

      polledResult = new Flow.Complete({ exit: Exit.failCause(Cause.interrupt()) })
      expect(yield* engine.result(executionId)).toEqual({ executionId, status: "aborted" })

      yield* engine.interrupt(executionId)
      expect((yield* Fiber.join(running)).status).toBe("aborted")
    }).pipe(Effect.provide(reportsScriptedResult)))

  it.scoped("reports poll failure until an explicit interrupt marks the execution aborted", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      const started = yield* Latch.make()
      const executionId = "testing/engine-like/contract/poll-failure"
      yield* engine.run({
        flow: {
          name: "testing/engine-like/contract/poll-failure",
          steps: [{
            key: "waiting",
            sealed: false,
            kind: "step",
            run: () => Effect.andThen(started.open, Effect.never)
          }]
        },
        payload: undefined,
        executionId
      }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* started.await

      const error = yield* engine.result(executionId).pipe(Effect.flip)
      expect(error).toMatchObject({ code: "engine_unavailable" })
      expect((error as EngineUnavailableError).message).toContain("failed while polling")

      yield* engine.interrupt(executionId)
      expect(yield* engine.result(executionId)).toEqual({ executionId, status: "aborted" })
    }).pipe(Effect.provide(failsPollAndIgnoresInterrupt)))
})

describe("FlowEngineLike preserves typed submission failures", () => {
  it.scoped("maps foreign failures and passes FlowCycleDetected through", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject

      submissionError = new Error("submission refused")
      const unavailable = yield* engine.run({
        flow: { ...settling, name: "testing/engine-like/contract/submission-refused" },
        payload: undefined,
        executionId: "testing/engine-like/contract/submission-refused"
      }).pipe(Effect.flip)
      expect(unavailable).toMatchObject({ code: "engine_unavailable" })
      expect((unavailable as EngineUnavailableError).message).toContain("submission refused")

      submissionError = new FlowRuntime.FlowCycleDetected({ path: ["parent", "child", "parent"] })
      const cycle = yield* engine.run({
        flow: { ...settling, name: "testing/engine-like/contract/submission-cycle" },
        payload: undefined,
        executionId: "testing/engine-like/contract/submission-cycle"
      }).pipe(Effect.flip)
      expect(cycle).toMatchObject({
        code: "flow_cycle_detected",
        path: ["parent", "child", "parent"]
      })
    }).pipe(Effect.provide(rejectsSubmission)))
})

describe("FlowEngineLike forgets a refused submission", () => {
  const flow = { ...settling, name: "testing/engine-like/contract/resubmitted" }

  for (
    const failure of [
      { error: new Error("submission refused"), code: "engine_unavailable" },
      {
        error: new FlowRuntime.FlowCycleDetected({ path: ["parent", "child", "parent"] }),
        code: "flow_cycle_detected"
      }
    ]
  ) {
    for (const identity of ["executionId", "idempotencyKey"] as const) {
      it.scoped(`submits again under the same ${identity} after ${failure.code}`, () =>
        Effect.gen(function*() {
          const engine = yield* EngineSubject.EngineSubject
          const id = `resubmitted-${identity}-${failure.code}`
          const options = { flow, payload: undefined, [identity]: id }

          for (const _ of [1, 2]) {
            const refused = yield* engine.run(options).pipe(Effect.flip)
            expect(refused).toMatchObject({ code: failure.code })
            if (failure.error instanceof FlowRuntime.FlowCycleDetected) expect(refused).toBe(failure.error)
            if (identity === "executionId") {
              // The engine never accepted the execution, so there is nothing to report.
              expect(yield* engine.result(id).pipe(Effect.flip))
                .toMatchObject({ code: "engine_unavailable" })
            }
          }

          const completed = yield* engine.run(options)
          expect(completed).toMatchObject({ status: "completed", value: "done" })
          expect(yield* engine.result(completed.executionId)).toEqual(completed)
          expect(yield* engine.run(options)).toEqual(completed)
        }).pipe(Effect.provide(refusesSubmissions(2, failure.error))))

      it.scoped(`wakes concurrent ${identity} joiners after ${failure.code}`, () =>
        Effect.gen(function*() {
          const entered = yield* Latch.make()
          const release = yield* Latch.make()
          const id = `concurrent-${identity}-${failure.code}`
          const retainedId = `${id}-retained`
          let submissions = 0
          const runtime = decorated((real) => ({
            execute: ((flow, options) =>
              Effect.suspend(() => {
                if (options.executionId === retainedId) return real.execute(flow, options)
                submissions += 1
                return submissions === 1
                  ? Effect.andThen(entered.open, Effect.andThen(release.await, Effect.fail<unknown>(failure.error)))
                  : real.execute(flow, options)
              })) as Runtime["execute"]
          }))
          yield* Effect.gen(function*() {
            const engine = yield* EngineSubject.EngineSubject
            const options = {
              flow,
              payload: undefined,
              executionId: id,
              ...(identity === "idempotencyKey" ? { idempotencyKey: `${id}-key` } : {})
            }
            const retainedOptions = { flow, payload: undefined, executionId: retainedId, idempotencyKey: retainedId }
            const retained = yield* engine.run(retainedOptions)
            const first = yield* engine.run(options).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
            yield* entered.await
            const joiner = yield* engine.run({
              ...options,
              executionId: identity === "idempotencyKey" ? `${id}-ignored` : id
            }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
            const alias = `${id}-alias`
            const aliasJoiner = yield* engine.run({ ...options, idempotencyKey: alias })
              .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
            expect(submissions).toBe(1)
            yield* release.open
            for (const fiber of [first, joiner, aliasJoiner]) {
              const exit = yield* Fiber.join(fiber)
              expect(Exit.isFailure(exit)).toBe(true)
              if (Exit.isFailure(exit)) {
                const error = Cause.squash(exit.cause)
                expect(error).toMatchObject({ code: failure.code })
                if (failure.error instanceof FlowRuntime.FlowCycleDetected) expect(error).toBe(failure.error)
              }
            }
            expect(yield* engine.result(id).pipe(Effect.flip)).toMatchObject({ code: "engine_unavailable" })
            expect(yield* engine.run(options)).toMatchObject({ status: "completed", value: "done" })
            expect(submissions).toBe(2)
            // The refused attempt releases aliases added by concurrent callers,
            // while claims belonging to other executions remain idempotent.
            expect(yield* engine.run({ flow, payload: "different", idempotencyKey: alias }))
              .toMatchObject({ status: "completed", value: "done" })
            expect(yield* engine.run(retainedOptions)).toEqual(retained)
          }).pipe(Effect.provide(runtime))
        }))
    }
  }
})

describe("FlowEngineLike Web Crypto", () => {
  it.scoped("provides fresh random byte arrays of the requested length", () =>
    Effect.gen(function*() {
      const crypto = yield* SecureRandom.SecureRandom
      const first = yield* crypto.randomBytes(16)
      const second = yield* crypto.randomBytes(7)

      expect(first).toBeInstanceOf(Uint8Array)
      expect(first).toHaveLength(16)
      expect(second).toHaveLength(7)
      expect(second).not.toBe(first)
    }).pipe(Effect.provide(FlowEngineLike.layerMemory)))
})

it.scoped("settles separate executions of the same flow against their own input", () =>
  Effect.gen(function*() {
    const engine = yield* EngineSubject.EngineSubject
    const flow = { name: "testing/engine-like/contract/echo", steps: [] }
    const [left, right] = yield* Effect.all(
      ["left", "right"].map((payload) => engine.run({ flow, payload, executionId: payload })),
      { concurrency: 2 }
    )
    expect(left).toMatchObject({ executionId: "left", status: "completed", value: "left" })
    expect(right).toMatchObject({ executionId: "right", status: "completed", value: "right" })
  }).pipe(Effect.provide(realSubject)))
