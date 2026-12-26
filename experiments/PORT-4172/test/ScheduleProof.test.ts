import * as assert from "node:assert/strict"
import { describe, it } from "node:test"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Random from "effect/Random"
import * as Scheduler from "effect/Scheduler"
import * as ScheduleProof from "../src/ScheduleProof.ts"
import * as Targets from "../src/targets.ts"
import * as World from "../src/World.ts"

const prove = <A, E>(
  inputs: ReadonlyArray<A>,
  property: (input: A) => Effect.Effect<boolean, E>,
  options?: ScheduleProof.Options
) => Effect.runPromise(ScheduleProof.prove(inputs, property, options))

/** `workers` fibers that each append their letter `steps` times, one atomic operation per letter. */
const letters = (workers: number, steps: number, seen: Set<string>) => () =>
  Effect.gen(function*() {
    let word = ""
    const worker = (letter: string) =>
      Effect.gen(function*() {
        for (let step = 0; step < steps; step++) yield* Effect.sync(() => word += letter)
      })
    yield* Effect.all(Array.from({ length: workers }, (_, index) => worker("ABCD"[index]!)), {
      concurrency: "unbounded"
    })
    seen.add(word)
    return true
  })

/** Every merge of the workers' letters, computed without a scheduler. */
const merges = (left: ReadonlyArray<number>): Array<string> =>
  left.every((count) => count === 0)
    ? [""]
    : left.flatMap((count, index) =>
      count === 0
        ? []
        : merges(left.map((other, at) => at === index ? other - 1 : other)).map((rest) => "ABCD"[index] + rest)
    )

describe("coverage against an independent enumeration", () => {
  const cases = [[2, 1, 1, 2], [2, 2, 3, 6], [2, 3, 5, 20], [3, 1, 3, 6]] as const
  for (const [workers, steps, preemptions, count] of cases) {
    it(`reaches all ${count} merges of ${workers} workers with ${steps} step(s)`, async () => {
      const seen = new Set<string>()
      const report = await prove([0], letters(workers, steps, seen), { preemptions, maxSchedules: 3_000_000 })
      assert.equal(report._tag, "Verified")
      const expected = merges(Array.from({ length: workers }, () => steps))
      assert.equal(new Set(expected).size, count)
      assert.deepEqual([...seen].sort(), expected.sort())
    })
  }

  it("a bound of b reaches exactly the two-worker merges b preemptions can make", async () => {
    for (const preemptions of [0, 1, 2, 3]) {
      const seen = new Set<string>()
      await prove([0], letters(2, 3, seen), { preemptions })
      // Starting B first costs one preemption. After that each switch away from an unfinished worker costs one, and
      // switching away from a finished worker costs nothing.
      const cost = (word: string) => {
        let total = word[0] === "B" ? 1 : 0
        for (let index = 1; index < word.length; index++) {
          if (word[index] !== word[index - 1] && word.slice(index).includes(word[index - 1]!)) total++
        }
        return total
      }
      assert.deepEqual([...seen].sort(), merges([3, 3]).filter((word) => cost(word) <= preemptions).sort())
    }
  })
})

describe("bookkeeping", () => {
  it("runs exactly the schedules an independent loop over points finds", async () => {
    const property = Targets.seat(true, 1)
    const points = (schedule: ReadonlyArray<number>) =>
      World.execute(Effect.exit(property(1)), Context.empty(), { schedule, limits: World.defaultLimits }).points
    let singles = 0
    let pairs = 0
    let expanded = 0
    for (let first = 0; first < points([]); first++) {
      singles++
      const after = points([first]) - first - 1
      pairs += after
      if (after > 0) expanded++
    }
    const report = await prove([1], property, { preemptions: 2 })
    assert.deepEqual(report, {
      _tag: "Verified",
      preemptions: 2,
      complete: false,
      levels: [
        { preemptions: 0, schedules: 1 },
        { preemptions: 1, schedules: singles },
        { preemptions: 2, schedules: pairs }
      ],
      // The base schedule runs twice, and every expanded schedule once more.
      executions: 2 + 1 + singles + expanded + pairs
    })
  })
})

describe("verdicts", () => {
  const minimum = { seat: 1, snapshot: 1, swap: 2, handover: 3, permit: 1, locks: 1 } as const
  for (const name of Object.keys(minimum) as Array<keyof typeof minimum>) {
    it(`${name}: finds the failure with the fewest preemptions and verifies the repair`, async () => {
      const broken = await prove([1], Targets[name](false, 1), { preemptions: 3 })
      assert.equal(broken._tag, "Falsified")
      if (broken._tag !== "Falsified") return
      assert.equal(broken.counterexample.schedule.length, minimum[name])
      assert.equal(broken.levels.length, minimum[name])
      const repaired = await prove([1], Targets[name](true, 1), { preemptions: 3 })
      assert.equal(repaired._tag, "Verified")
    })
  }

  it("does not claim more than its bound: a three-preemption failure verifies at two", async () => {
    const report = await prove([1], Targets.handover(false, 1), { preemptions: 2 })
    assert.equal(report._tag, "Verified")
    assert.equal(report._tag === "Verified" && report.complete, false)
    assert.match(ScheduleProof.format(report), /up to 2 preemption\(s\)/)
  })

  it("is complete when the program has no point left to preempt", async () => {
    const report = await prove([1, 2], () => Effect.succeed(true), { preemptions: 5 })
    assert.deepEqual(report, {
      _tag: "Verified",
      preemptions: 0,
      complete: true,
      levels: [{ preemptions: 0, schedules: 2 }],
      executions: 4
    })
  })

  it("checks every input, and reports the one that fails", async () => {
    const report = await prove([0, 1, 2], (n) => Targets.seat(n !== 2, 0)(n), { preemptions: 1 })
    assert.equal(report._tag === "Falsified" && report.counterexample.input, 2)
  })

  it("reports typed errors and defects as failures", async () => {
    for (const property of [() => Effect.fail("no"), () => Effect.die("no")]) {
      const report = await prove([0], property)
      assert.equal(report._tag === "Falsified" && report.counterexample.failure._tag, "Failed")
    }
  })

  it("states the exact size of a level that does not fit, and the levels it covered", async () => {
    const full = await prove([1], Targets.seat(true, 5), { preemptions: 2 })
    assert.equal(full._tag, "Verified")
    if (full._tag !== "Verified") return
    const short = await prove([1], Targets.seat(true, 5), { preemptions: 2, maxSchedules: 100 })
    assert.equal(short._tag, "OutOfBudget")
    if (short._tag !== "OutOfBudget") return
    assert.deepEqual(short.levels, full.levels.slice(0, 2))
    assert.deepEqual(short.next, full.levels[2])
    assert.ok(short.executions <= 100)
  })

  it("rejects options and inputs that would make a proof vacuous", async () => {
    await assert.rejects(prove([], () => Effect.succeed(true)))
    await assert.rejects(prove([0], () => Effect.succeed(true), { preemptions: -1 }))
    await assert.rejects(prove([0], () => Effect.succeed(true), { maxSchedules: 0 }))
  })
})

describe("refusals", () => {
  const reason = async (property: () => Effect.Effect<boolean>, options?: ScheduleProof.Options) => {
    const report = await prove([0], property, options)
    return report._tag === "Refused" ? report.reason : report._tag
  }

  it("refuses ambient randomness, clocks and timers", async () => {
    assert.equal(await reason(() => Effect.sync(() => Math.random() >= 0)), "Escaped")
    assert.equal(await reason(() => Effect.sync(() => Date.now() > 0)), "Escaped")
    assert.equal(await reason(() => Effect.map(Random.next, (n) => n >= 0)), "Escaped")
    assert.equal(await reason(() => Effect.sync(() => clearTimeout(setTimeout(() => {}, 0)) === undefined)), "Escaped")
  })

  it("restores the ambient functions", async () => {
    const before = [Math.random, Date.now, setTimeout, setImmediate, queueMicrotask, performance.now]
    await prove([0], () => Effect.sync(() => Math.random() >= 0))
    assert.deepEqual([Math.random, Date.now, setTimeout, setImmediate, queueMicrotask, performance.now], before)
  })

  /** Two workers whose number of steps changes from one execution to the next. */
  const varying = (step: Effect.Effect<void>, extraOf: (execution: number) => number = (n) => n % 3) => {
    let executions = 0
    return () =>
      Effect.gen(function*() {
        executions++
        const extra = extraOf(executions)
        const worker = Effect.gen(function*() {
          for (let index = 0; index < 3 + extra; index++) yield* step
        })
        yield* Effect.all([worker, worker], { concurrency: "unbounded" })
        return true
      })
  }

  it("refuses a number of steps that varies between executions", async () => {
    assert.equal(await reason(varying(Effect.sync(() => {}))), "Nondeterministic")
    assert.equal(await reason(varying(Effect.sync(() => {})), { preemptions: 0 }), "Nondeterministic")
  })

  it("notices a change that starts later, in a repeated schedule or before a preemption", async () => {
    // Executions 1 and 2 are the base schedule, 3 repeats it for its children, and 4 onwards are the children.
    const step = Effect.sync(() => {})
    const repeated = await prove([0], varying(step, (n) => n === 3 ? 1 : 0))
    assert.deepEqual(repeated._tag === "Refused" && [repeated.reason, repeated.schedule], ["Nondeterministic", []])
    const child = await prove([0], varying(step, (n) => n >= 4 ? 1 : 0), { preemptions: 1 })
    assert.deepEqual(child._tag === "Refused" && [child.reason, child.schedule.length], ["Nondeterministic", 1])
  })

  it("known limit: variation that never reaches a run-loop check is not detected", async () => {
    // `Effect.gen` steps through finished values inline, where the runtime can't preempt and no check can see it.
    assert.equal(await reason(varying(Effect.void)), "Verified")
  })

  it("refuses a failure that does not repeat", async () => {
    let executions = 0
    assert.equal(await reason(() => Effect.sync(() => ++executions !== 1)), "Nondeterministic")
  })

  it("refuses endless programs, whether or not they suspend", async () => {
    const limits = { maxSteps: 500, maxOps: 5_000 }
    assert.equal(await reason(() => Effect.forever(Effect.void), { limits }), "Limited")
    assert.equal(await reason(() => Effect.forever(Effect.sleep(1)), { limits }), "Limited")
  })

  it("refuses when a finalizer never finishes", async () => {
    const stuck = Effect.never.pipe(Effect.onInterrupt(() => Effect.never))
    assert.equal(
      await reason(() => Effect.gen(function*() {
        yield* Effect.forkDetach(stuck)
        yield* Effect.yieldNow
        return true
      })),
      "Unreleased"
    )
  })
})

describe("the world", () => {
  it("keeps virtual time and wakes timers in deadline order, then in the order they were set", async () => {
    const order: Array<string> = []
    const report = await prove([0], () =>
      Effect.gen(function*() {
        order.length = 0
        const sleeper = (name: string, hours: number) =>
          Effect.andThen(Effect.sleep(`${hours} hours`), Effect.sync(() => order.push(name)))
        yield* Effect.all([sleeper("b", 2), sleeper("a", 1), sleeper("c", 2)], { concurrency: "unbounded" })
        return order.join("") === "abc"
      }), { preemptions: 0 })
    assert.equal(report._tag, "Verified")
  })

  it("can be interrupted while it searches", async () => {
    const options = { preemptions: 3, maxSchedules: 1e9 }
    const fiber = Effect.runFork(ScheduleProof.prove([1], Targets.seat(true, 60), options))
    await new Promise((resolve) => setTimeout(resolve, 50))
    const start = performance.now()
    await Effect.runPromise(Fiber.interrupt(fiber))
    assert.ok(performance.now() - start < 1_000)
  })

  it("provides the services the property needs", async () => {
    const Limit = Context.Reference<number>("test/Limit", { defaultValue: () => 0 })
    const report = await Effect.runPromise(
      ScheduleProof.prove([1], (n) => Effect.map(Effect.service(Limit), (limit) => n < limit)).pipe(
        Effect.provideService(Limit, 5)
      )
    )
    assert.equal(report._tag, "Verified")
  })
})

describe("counterexamples are real", () => {
  /** Effect's own scheduler and queue. Only the moment of preemption is overridden, to follow a recorded schedule. */
  class Following extends Scheduler.MixedScheduler {
    readonly checks: ReadonlySet<number>
    count = 0
    constructor(checks: ReadonlySet<number>) {
      super()
      this.checks = checks
    }
    override shouldYield(): boolean {
      return this.checks.has(this.count++)
    }
  }

  it("one preemption at some run-loop check fails under Effect's MixedScheduler too", async () => {
    for (const name of ["seat", "snapshot"] as const) {
      const outcomes = async (repaired: boolean) => {
        const failures: Array<number> = []
        for (let check = 0; check < 80; check++) {
          const exit = await Effect.runPromiseExit(
            Effect.withFiber((fiber) =>
              Effect.promise(() =>
                Effect.runPromiseWith(
                  Context.add(fiber.context, Scheduler.Scheduler, new Following(new Set([check])))
                )(Targets[name](repaired, 1)(1))
              )
            )
          )
          if (Exit.isSuccess(exit) && !exit.value) failures.push(check)
        }
        return failures
      }
      assert.notEqual((await outcomes(false)).length, 0)
      assert.equal((await outcomes(true)).length, 0)
    }
  })

  it("replays to the same timeline every time, and passes on the repaired program", async () => {
    const report = await prove([1], Targets.handover(false, 1), { preemptions: 3 })
    assert.equal(report._tag, "Falsified")
    if (report._tag !== "Falsified") return
    const repeat = ScheduleProof.replay(report.counterexample, Targets.handover(false, 1))
    for (let index = 0; index < 100; index++) {
      const again: ScheduleProof.Replay = await Effect.runPromise(repeat)
      assert.deepEqual(again.timeline, report.counterexample.timeline)
      assert.equal(again.failure?._tag, "ReturnedFalse")
    }
    const repaired = await Effect.runPromise(ScheduleProof.replay(report.counterexample, Targets.handover(true, 1)))
    assert.equal(repaired.failure, undefined)
  })

  it("an execution under a schedule past the last point is reported as not reached", () => {
    const run = World.execute(Effect.exit(Effect.succeed(true)), Context.empty(), {
      schedule: [99],
      limits: World.defaultLimits
    })
    assert.equal(run.digestAtLast, undefined)
  })
})
