/**
 * Exhaustive verification of an Effect program over every fiber schedule with at most `preemptions` preemptions.
 *
 * Random schedule search answers "no failure found". `prove` answers "no failure exists" within a bound it states, or
 * gives a failing schedule that has the fewest preemptions any failure of these inputs can have. When it can't stand
 * behind either answer it says so: a program whose control flow is not a function of its input and schedule is refused.
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Exit from "effect/Exit"
import * as World from "./World.ts"

export { note, step } from "./World.ts"

export type Property<A, E, R> = (input: A) => Effect.Effect<boolean, E, R>

export interface Options {
  /** Largest number of preemptions in one execution to cover. Defaults to 2. */
  readonly preemptions?: number
  /** Executions to spend. A level that does not fit is not started. Defaults to 1,000,000. */
  readonly maxSchedules?: number
  readonly limits?: Partial<World.Limits>
}

export type Failure =
  | { readonly _tag: "ReturnedFalse" }
  | { readonly _tag: "Failed"; readonly exit: Exit.Exit<unknown, unknown> }
  | { readonly _tag: "Deadlock" }

/** How many distinct schedules a preemption count has. The count is exact and known before the level runs. */
export interface Level {
  readonly preemptions: number
  readonly schedules: number
}

export interface Counterexample<A> {
  readonly input: A
  readonly failure: Failure
  /** Pass this to `replay`. Its length is the number of preemptions. */
  readonly schedule: ReadonlyArray<number>
  readonly timeline: ReadonlyArray<string>
}

export type Report<A> =
  | {
    /** Every schedule with at most `preemptions` preemptions passes, for every input. */
    readonly _tag: "Verified"
    readonly preemptions: number
    /** True when no schedule has more preemptions, so the result covers every schedule there is. */
    readonly complete: boolean
    readonly levels: ReadonlyArray<Level>
    readonly executions: number
  }
  | {
    readonly _tag: "Falsified"
    readonly counterexample: Counterexample<A>
    /** Levels that were covered without a failure. */
    readonly levels: ReadonlyArray<Level>
    readonly executions: number
  }
  | {
    /** `levels` were covered; `next` did not fit in `maxSchedules`. */
    readonly _tag: "OutOfBudget"
    readonly levels: ReadonlyArray<Level>
    readonly next: Level
    readonly executions: number
  }
  | {
    /** No claim can be made about this program. */
    readonly _tag: "Refused"
    readonly reason: "Nondeterministic" | "Escaped" | "Limited" | "Unreleased"
    readonly detail: string
    readonly input: A
    readonly schedule: ReadonlyArray<number>
    readonly executions: number
  }

interface Node {
  readonly input: number
  readonly schedule: ReadonlyArray<number>
  readonly points: number
  readonly digest: number
}

/** Time spent before the driver lets its own fiber be interrupted and the host run other work. */
const sliceMillis = 10

const failureOf = (run: World.Execution): Failure | undefined => {
  if (run.ending === "Deadlock") return { _tag: "Deadlock" }
  const exit = run.exit!
  if (exit._tag === "Failure") return { _tag: "Failed", exit }
  return exit.value === true ? undefined : { _tag: "ReturnedFalse" }
}

const describe = (failure: Failure | undefined): string =>
  failure === undefined
    ? "passed"
    : failure._tag === "Failed" && failure.exit._tag === "Failure"
    ? `Failed:${failure.exit.cause.reasons.map((reason) => reason._tag).join("+")}`
    : failure._tag

const firstAfter = (schedule: ReadonlyArray<number>): number => (schedule[schedule.length - 1] ?? -1) + 1

const programOf = <A, E, R>(property: Property<A, E, R>, input: A): World.Program =>
  Effect.exit(Effect.suspend(() => property(input))) as World.Program

const natural = (label: string, value: number, minimum: number): number => {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${label} must be a safe integer of at least ${minimum}`)
  }
  return value
}

/** Checks the property on every input under every schedule with at most `options.preemptions` preemptions. */
export const prove = <A, E, R>(
  inputs: ReadonlyArray<A>,
  property: Property<A, E, R>,
  options?: Options
): Effect.Effect<Report<A>, never, R> =>
  Effect.contextWith((context: Context.Context<R>) => {
    const bound = natural("preemptions", options?.preemptions ?? 2, 0)
    const budget = natural("maxSchedules", options?.maxSchedules ?? 1_000_000, 1)
    // A proof over no inputs would hold for any program.
    natural("inputs.length", inputs.length, 1)
    const limits: World.Limits = { ...World.defaultLimits, ...options?.limits }
    const services = context as Context.Context<never>
    let executions = 0

    const run = (input: number, schedule: ReadonlyArray<number>, extra?: { digests?: boolean; timeline?: boolean }) => {
      executions++
      return World.execute(programOf(property, inputs[input]!), services, { schedule, limits, ...extra })
    }
    const refuse = (
      reason: Extract<Report<A>, { _tag: "Refused" }>["reason"],
      detail: string,
      input: number,
      schedule: ReadonlyArray<number>
    ): Report<A> => ({ _tag: "Refused", reason, detail, input: inputs[input]!, schedule, executions })

    /** What makes an execution unusable as evidence, whatever its outcome. */
    const objection = (input: number, schedule: ReadonlyArray<number>, result: World.Execution) => {
      if (result.escapes.length > 0) return refuse("Escaped", `used ${result.escapes.join(", ")}`, input, schedule)
      if (result.ending === "Limited") return refuse("Limited", "reached maxSteps or maxOps", input, schedule)
      if (!result.released) return refuse("Unreleased", "a fiber or finalizer did not finish", input, schedule)
      return undefined
    }

    const falsify = (
      input: number,
      schedule: ReadonlyArray<number>,
      failure: Failure,
      levels: ReadonlyArray<Level>
    ): Report<A> => {
      const again = run(input, schedule, { timeline: true })
      const second = again.ending === "Limited" ? "limited" : describe(failureOf(again))
      if (second !== describe(failure)) {
        return refuse("Nondeterministic", `${describe(failure)}, then ${second}`, input, schedule)
      }
      const counterexample = { input: inputs[input]!, failure, schedule, timeline: again.timeline }
      return { _tag: "Falsified", counterexample, levels, executions }
    }

    function* search(): Generator<void, Report<A>> {
      const levels: Array<Level> = []
      let frontier: Array<Node> = []
      for (let input = 0; input < inputs.length; input++) {
        const result = run(input, [])
        const refused = objection(input, [], result)
        if (refused !== undefined) return refused
        const failure = failureOf(result)
        if (failure !== undefined) return falsify(input, [], failure, levels)
        // Even a bound of zero compares two executions, so a program that varies on its own is not certified.
        const again = run(input, [])
        if (again.digest !== result.digest || failureOf(again) !== undefined) {
          return refuse("Nondeterministic", "two executions of the same schedule differ", input, [])
        }
        frontier.push({ input, schedule: [], points: result.points, digest: result.digest })
        yield
      }
      levels.push({ preemptions: 0, schedules: inputs.length })

      for (let preemptions = 1;; preemptions++) {
        let schedules = 0
        let parents = 0
        for (const node of frontier) {
          const children = Math.max(0, node.points - firstAfter(node.schedule))
          schedules += children
          if (children > 0) parents++
        }
        if (schedules === 0 || bound === 0) {
          return { _tag: "Verified", preemptions: preemptions - 1, complete: schedules === 0, levels, executions }
        }
        // Each expanded parent also runs once more, to give its children the control flow they must share with it.
        if (executions + schedules + parents > budget) {
          return { _tag: "OutOfBudget", levels, next: { preemptions, schedules }, executions }
        }
        const next: Array<Node> = []
        let beyond = false
        for (const node of frontier) {
          const first = firstAfter(node.schedule)
          if (first >= node.points) continue
          const parent = run(node.input, node.schedule, { digests: true })
          const refused = objection(node.input, node.schedule, parent)
          if (refused !== undefined) return refused
          const changed = failureOf(parent)
          if (parent.digest !== node.digest || changed !== undefined) {
            return refuse("Nondeterministic", "two executions of the same schedule differ", node.input, node.schedule)
          }
          for (let point = first; point < node.points; point++) {
            const schedule = [...node.schedule, point]
            const result = run(node.input, schedule)
            const refused = objection(node.input, schedule, result)
            if (refused !== undefined) return refused
            if (result.digestAtLast !== parent.digests[point]) {
              return refuse("Nondeterministic", `control flow before point ${point} changed`, node.input, schedule)
            }
            const failure = failureOf(result)
            if (failure !== undefined) return falsify(node.input, schedule, failure, levels)
            // The last level is only asked whether any schedule lies beyond it, so its nodes need not be kept.
            if (preemptions < bound) {
              next.push({ input: node.input, schedule, points: result.points, digest: result.digest })
            } else if (result.points > point + 1) beyond = true
            yield
          }
        }
        levels.push({ preemptions, schedules })
        if (preemptions === bound) return { _tag: "Verified", preemptions, complete: !beyond, levels, executions }
        frontier = next
      }
    }

    const iterator = search()
    const loop: Effect.Effect<Report<A>> = Effect.suspend(() => {
      const until = performance.now() + sliceMillis
      while (true) {
        const step = iterator.next()
        if (step.done === true) return Effect.succeed(step.value)
        if (performance.now() >= until) return Effect.flatMap(Effect.yieldNow, () => loop)
      }
    })
    return loop
  })

export interface Replay {
  readonly ending: World.Ending
  readonly failure: Failure | undefined
  readonly timeline: ReadonlyArray<string>
}

/** Runs one schedule again and returns its failure, if it still fails, with the timeline. */
export const replay = <A, E, R>(
  counterexample: Pick<Counterexample<A>, "input" | "schedule">,
  property: Property<A, E, R>,
  limits?: Partial<World.Limits>
): Effect.Effect<Replay, never, R> =>
  Effect.contextWith((context: Context.Context<R>) =>
    Effect.sync(() => {
      const result = World.execute(
        programOf(property, counterexample.input),
        context as Context.Context<never>,
        {
          schedule: counterexample.schedule,
          limits: { ...World.defaultLimits, ...limits },
          timeline: true
        }
      )
      return {
        ending: result.ending,
        failure: result.ending === "Limited" ? undefined : failureOf(result),
        timeline: result.timeline
      }
    })
  )

/** One report in the words a developer needs to act on it. */
export const format = (report: Report<unknown>): string => {
  const covered = (levels: ReadonlyArray<Level>) =>
    levels.map((level) => `${level.schedules} with ${level.preemptions}`).join(", ") || "none"
  switch (report._tag) {
    case "Verified":
      return report.complete
        ? `VERIFIED for every schedule (${covered(report.levels)})`
        : `VERIFIED for every schedule with up to ${report.preemptions} preemption(s) (${covered(report.levels)})`
    case "Falsified": {
      const { failure, input, schedule, timeline } = report.counterexample
      return [
        `FALSIFIED: ${describe(failure)} for ${JSON.stringify(input)}`,
        `No failure has fewer than ${schedule.length} preemption(s); replay with [${schedule.join(", ")}]`,
        ...timeline.map((line) => `  ${line}`)
      ].join("\n")
    }
    case "OutOfBudget":
      return `OUT OF BUDGET: covered ${covered(report.levels)}; ` +
        `${report.next.preemptions} preemption(s) needs ${report.next.schedules} more schedules`
    case "Refused":
      return `REFUSED (${report.reason}): ${report.detail}, input ${JSON.stringify(report.input)}, ` +
        `schedule [${report.schedule.join(", ")}]`
  }
}
