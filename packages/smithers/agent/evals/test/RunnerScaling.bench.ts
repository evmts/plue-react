/**
 * What `Runner.run` itself costs per case, at 64, 256 and 1,024 cases and at
 * concurrency 1, 8 and 32.
 *
 * Offline by construction: the target answers from a table and the judge is a
 * `Rubric` scorer whose reply is scripted from the text it is shown. Both cost
 * microseconds, so these numbers are the framework's share of a run and say
 * nothing about a live model.
 *
 * Every shape is timed twice: through `Runner.run`, and as the same target and
 * scorer effects under a plain `Effect.forEach` at the same concurrency. The
 * difference is the runner's own work: copying case data, sampling, job
 * identities, result validation and redaction, correlation, trial statistics.
 * No score store is installed, so writing observations to SQLite is not in it.
 *
 * Checked after every timed run, outside the timed region:
 *
 * - Scores and failures: five of every sixteen cases go wrong in a different
 *   way (a wrong answer, an unparseable verdict, an unreachable judge, a typed
 *   target failure, a target defect). Each must land on its own case, in
 *   declaration order, with its cause, and only the other eleven may pass.
 * - Concurrency: the target and the judge suspend while counted, so the most
 *   seen in flight must equal the suite's concurrency, neither less nor more.
 * - No repeated work: one target call per case, one judge call per execution.
 *
 * Checked across sizes:
 *
 * - Correlating a batch reads each result's identity a fixed number of times.
 *   This count is exact, so it catches a quadratic lookup on any machine.
 * - The runner's time per case and live heap per case stay flat.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false --reporter=verbose test/RunnerScaling.bench.ts`.
 */
import * as Binding from "@smthrs/scorers/Binding"
import * as Rubric from "@smthrs/scorers/Rubric"
import { ScorerError } from "@smthrs/scorers/ScorerError"
import * as Scorers from "@smthrs/scorers/Scorers"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { setImmediate as nextTurn } from "node:timers/promises"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { type BenchResult, describe, expect, test } from "vitest"
import * as CaseExecutor from "../src/CaseExecutor.ts"
import { EvalError } from "../src/EvalError.ts"
import * as Runner from "../src/Runner.ts"
import * as Suite from "../src/Suite.ts"

setFlagsFromString("--expose-gc")
const collect = runInNewContext("gc") as () => void

const sizes = [64, 256, 1_024] as const
const concurrencies = [1, 8, 32] as const
/** At least 20 measured runs of every shape, so its p95 is not simply its maximum. */
const plans = {
  64: { iterations: 60, warmupIterations: 20, time: 0, warmupTime: 0 },
  256: { iterations: 30, warmupIterations: 8, time: 0, warmupTime: 0 },
  1_024: { iterations: 20, warmupIterations: 3, time: 0, warmupTime: 0 }
} as const

/** How a case ends. Every size repeats this cycle, so every size holds the same mix. */
type Outcome = "pass" | "wrong" | "garbled" | "unavailable" | "refused" | "crashed"
const cycle: ReadonlyArray<Outcome> = [
  ...["pass", "pass", "pass", "wrong", "pass", "refused", "pass", "pass"] as const,
  ...["pass", "crashed", "pass", "pass", "garbled", "pass", "unavailable", "pass"] as const
]
const outcomeOf = (index: number): Outcome => cycle[index % cycle.length]!
const share = (...outcomes: ReadonlyArray<Outcome>): number =>
  cycle.filter((outcome) => outcomes.includes(outcome)).length / cycle.length

/** What each outcome must read as in a run: the target's error, or the `exact` and `judge` observations. */
const recorded: Readonly<Record<Outcome, string>> = {
  pass: "exact=1 judge=1",
  wrong: "exact=0 judge=0.25",
  garbled: "exact=1 judge=could not be parsed",
  unavailable: "exact=1 judge=judge unavailable",
  refused: "target refused",
  crashed: "target crashed"
}
const causes = ["could not be parsed", "judge unavailable", "target refused", "target crashed"]
const causeIn = (text: string): string => causes.find((cause) => text.includes(cause)) ?? text

const nameOf = (index: number): string => `case-${index}`
const detail = "The change is merged, deployed and verified; the report links each receipt. ".repeat(6)
/** Tagged with the outcome, which is all the scripted judge goes by. */
const answer = (outcome: Outcome, index: number): string => `[${outcome}] Case ${index}. ${detail}`

/** Counts calls, and the most of them that were in flight at once. */
interface Gauge {
  calls: number
  active: number
  peak: number
}
const targets: Gauge = { calls: 0, active: 0, peak: 0 }
const judges: Gauge = { calls: 0, active: 0, peak: 0 }
const reset = () => {
  for (const gauge of [targets, judges]) Object.assign(gauge, { calls: 0, active: 0, peak: 0 })
}

/** Stays in flight across one scheduler yield, as a call to a model would across its reply. */
const inFlight = <A, E>(gauge: Gauge, settle: () => Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    gauge.calls++
    gauge.active++
    if (gauge.active > gauge.peak) gauge.peak = gauge.active
    return Effect.yieldNow
  }).pipe(Effect.andThen(Effect.suspend(() => {
    gauge.active--
    return settle()
  })))

const target = { name: "runner-scaling" } as const
const executor = CaseExecutor.make((suiteCase) =>
  inFlight(targets, (): Effect.Effect<CaseExecutor.Execution, EvalError> => {
    const index = Number(suiteCase.name.slice("case-".length))
    const outcome = outcomeOf(index)
    if (outcome === "refused") return Effect.fail(new EvalError({ code: "executor", message: "target refused" }))
    if (outcome === "crashed") return Effect.die(new TypeError("target crashed"))
    return Effect.succeed({
      output: answer(outcome, index),
      stepKey: `runner-scaling/${suiteCase.name}`,
      latencyMs: 0,
      target
    })
  })
)

const verdict = (mark: number, reason: string): string =>
  `Here is my verdict.\n{"scores": {"correct": ${mark}, "clear": ${mark}}, "reason": "${reason}"}`
/** The scripted judge: its reply depends only on the outcome tag in the output it is shown. */
const judge: Rubric.Judge<ScorerError> = ({ prompt }) =>
  inFlight(judges, () => {
    if (prompt.includes("[wrong]")) return Effect.succeed(verdict(2, "It does not answer the question."))
    if (prompt.includes("[garbled]")) return Effect.succeed("I would rather not put a number on this.")
    if (prompt.includes("[unavailable]")) {
      return Effect.fail(new ScorerError({ code: "inconclusive", message: "judge unavailable" }))
    }
    return Effect.succeed(verdict(5, "It answers the question and links the evidence."))
  })

const exact = Binding.make({ scorer: Scorers.exact(), appliesTo: target })
const judged = Binding.make({
  scorer: Rubric.make({
    id: "packages/smithers/agent/evals/test/RunnerScaling/judge",
    version: "1",
    name: "judge",
    criteria: [
      { id: "correct", question: "Does it answer the question?", low: "Answers another one", high: "Answers it fully" },
      { id: "clear", question: "Is it easy to follow?", low: "Dense jargon", high: "Anyone could follow it" }
    ],
    judge
  }),
  appliesTo: target
})

const suiteOf = (
  size: number,
  concurrency: number,
  bindings: ReadonlyArray<Suite.Binding> = [exact, judged]
): Suite.Suite =>
  Effect.runSync(Suite.make({
    name: "runner-scaling",
    concurrency,
    bindings,
    cases: Array.from({ length: size }, (_, index) => {
      const outcome = outcomeOf(index)
      return {
        name: nameOf(index),
        input: { context: `user: is change ${index} live yet?`, focus: "One paragraph with the evidence." },
        expected: answer(outcome === "wrong" ? "pass" : outcome, index)
      }
    })
  }))

const runOptions = { runId: "runner-scaling", at: "2026-01-01T00:00:00.000Z" } as const
const throughRunner = (suite: Suite.Suite, options: Partial<Runner.RunOptions> = {}): Promise<Runner.RunResult> =>
  Effect.runPromise(
    Runner.run(suite, { ...runOptions, ...options }).pipe(Effect.provideService(CaseExecutor.CaseExecutor, executor))
  )

/** The same targets, then the same scorers, at the same concurrency, and none of the runner's bookkeeping. */
const workAlone = (suite: Suite.Suite): Promise<ReadonlyArray<Exit.Exit<{ readonly score: number }, unknown>>> => {
  const { concurrency } = suite
  return Effect.runPromise(
    Effect.forEach(suite.cases, (suiteCase) => Effect.exit(executor.run(suiteCase)), { concurrency }).pipe(
      Effect.flatMap((executions) => {
        const scores = executions.flatMap((execution, index) => {
          if (Exit.isFailure(execution)) return []
          const { expected: groundTruth, input } = suite.cases[index]!
          const { output } = execution.value
          return suite.bindings.map(({ scorer }) => Effect.suspend(() => scorer.score({ input, output, groundTruth })))
        })
        return Effect.forEach(scores, (score) => Effect.exit(score), { concurrency })
      })
    )
  )
}

/** Every case must have been called once, and the suite's concurrency reached and never passed. */
const expectWork = (suite: Suite.Suite) => {
  const size = suite.cases.length
  const executed = size * (1 - share("refused", "crashed"))
  const judgeCalls = suite.bindings.some(({ scorer }) => scorer === judged.scorer) ? executed : 0
  expect({ targets, judges }).toEqual({
    targets: { calls: size, active: 0, peak: suite.concurrency },
    judges: { calls: judgeCalls, active: 0, peak: judgeCalls === 0 ? 0 : suite.concurrency }
  })
}

/** One line per case: its name and what the run recorded for it. */
const ledger = (result: Runner.RunResult): ReadonlyArray<string> =>
  result.cases.map((entry) =>
    `${entry.case}: ${
      entry.error !== undefined
        ? causeIn(entry.error.message)
        : entry.observations.map((observation) =>
          `${observation.scorerName}=${observation.kind === "score" ? observation.score : causeIn(observation.reason)}`
        ).join(" ")
    }`
  )

/** Every score, every failure and every statistic of a full run, against the outcome table. */
const expectAccounted = (suite: Suite.Suite, result: Runner.RunResult) => {
  expect(ledger(result)).toEqual(suite.cases.map((_, index) => `${nameOf(index)}: ${recorded[outcomeOf(index)]}`))
  expect(result.observations).toEqual(result.cases.flatMap((entry) => entry.observations))
  expect(result.trials).toMatchObject({ cases: suite.cases.length, allPass: share("pass"), passAt1: share("pass") })
}

const p50 = ({ latency }: BenchResult): number => latency.p50
/** Nearest rank over the retained samples, which Vitest keeps in ascending order. */
const p95 = ({ latency }: BenchResult): number => latency.samples![Math.ceil(0.95 * latency.samplesCount) - 1]!
const perCase = (ms: number, size: number): string => `${((ms * 1_000) / size).toFixed(1).padStart(6)} µs`

/** One size timed both ways; the runner's own cost is what the medians differ by. */
interface Timed {
  readonly label: string
  readonly size: number
  readonly runner: BenchResult
  readonly alone: BenchResult
}
const overhead = ({ alone, runner }: Timed): number => p50(runner) - p50(alone)
const report = (title: string, rows: ReadonlyArray<Timed>) => {
  const width = Math.max(...rows.map(({ label }) => label.length))
  const lines = rows.map((row) =>
    [
      `  ${row.label.padEnd(width)}`,
      `runner p50 ${perCase(p50(row.runner), row.size)} p95 ${perCase(p95(row.runner), row.size)}`,
      `work alone p50 ${perCase(p50(row.alone), row.size)} p95 ${perCase(p95(row.alone), row.size)}`,
      `overhead ${perCase(overhead(row), row.size)}`,
      `n=${row.runner.latency.samplesCount}`
    ].join("  ")
  )
  console.log(`\n${title}, per case\n${lines.join("\n")}`)
}

describe("Runner.run framework overhead", () => {
  test("counts: every case accounted for, concurrency reached, correlation linear", async () => {
    const readsPerScore: Array<number> = []
    for (const size of sizes) {
      for (const concurrency of concurrencies) {
        const suite = suiteOf(size, concurrency)
        const inline = Runner.makeInline()
        let reads = 0
        reset()
        const result = await throughRunner(suite, {
          scorer: {
            ...inline,
            runBatchCorrelated: (jobs, options) =>
              inline.runBatchCorrelated!(jobs, options).pipe(
                Effect.map((results) =>
                  results.map(({ identity, observation }) => ({
                    observation,
                    get identity() {
                      reads++
                      return identity
                    }
                  }))
                )
              )
          }
        })
        expectWork(suite)
        expectAccounted(suite, result)
        readsPerScore.push(reads / result.observations.length)
      }
    }
    expect(readsPerScore[0]).toBeGreaterThan(0)
    expect(readsPerScore).toEqual(readsPerScore.map(() => readsPerScore[0]))
  })

  for (const concurrency of concurrencies) {
    test(`time per case at concurrency ${concurrency}`, async ({ bench }) => {
      const rows: Array<Timed> = []
      for (const size of sizes) {
        const suite = suiteOf(size, concurrency)
        const label = `${size} cases at concurrency ${concurrency}`

        let result: Runner.RunResult | undefined
        const runner = await bench(`Runner.run, ${label}`, {
          retainSamples: true,
          beforeEach: reset,
          afterEach: () => {
            expectWork(suite)
            expectAccounted(suite, result!)
          }
        }, async () => {
          result = await throughRunner(suite)
        }).run(plans[size])

        let exits: Awaited<ReturnType<typeof workAlone>> = []
        const alone = await bench(`work alone, ${label}`, {
          retainSamples: true,
          beforeEach: reset,
          afterEach: () => {
            expectWork(suite)
            // The control reached the runner's scores, and failed where the runner recorded a failed scorer.
            expect(exits.map((exit) => Exit.isSuccess(exit) ? exit.value.score : "inconclusive")).toEqual(
              result!.observations.map((entry) => entry.kind === "score" ? entry.score : entry.kind)
            )
          }
        }, async () => {
          exits = await workAlone(suite)
        }).run(plans[size])

        rows.push({ label: `${size} cases`, size, runner, alone })
      }
      report(`two scorers at concurrency ${concurrency}`, rows)
      // Linear work keeps this ratio near 1; quadratic work takes it towards 16.
      const [small, , large] = rows
      expect((overhead(large!) / large!.size) / (overhead(small!) / small!.size)).toBeLessThan(2)
    }, 120_000)
  }

  test("where the time goes: execution, a pure score, a judged score, a deadline", async ({ bench }) => {
    const size = 256
    const rows: Array<Timed> = []
    for (
      const { bindings, label, options } of [
        { label: "no scorer", bindings: [], options: {} },
        { label: "exact", bindings: [exact], options: {} },
        { label: "exact + judge", bindings: [exact, judged], options: {} },
        { label: "exact + judge + deadline", bindings: [exact, judged], options: { caseTimeout: "1 minute" } }
      ] as const
    ) {
      const suite = suiteOf(size, 8, bindings)
      const hooks = { retainSamples: true, beforeEach: reset, afterEach: () => expectWork(suite) }
      const runner = await bench(`Runner.run, ${label}`, hooks, async () => {
        await throughRunner(suite, options)
      }).run(plans[size])
      const alone = await bench(`work alone, ${label}`, hooks, async () => {
        await workAlone(suite)
      }).run(plans[size])
      rows.push({ label, size, runner, alone })
    }
    report(`${size} cases at concurrency 8`, rows)
  }, 120_000)

  test("heap per case: live once scored, held by the result, released with it", async () => {
    const heap = () => {
      collect()
      return process.memoryUsage().heapUsed
    }
    const measure = async (size: number) => {
      const suite = suiteOf(size, 8)
      const inline = Runner.makeInline()
      await nextTurn()
      const baseline = heap()
      let live = 0
      const results = [
        await throughRunner(suite, {
          scorer: {
            ...inline,
            runBatchCorrelated: (jobs, options) =>
              inline.runBatchCorrelated!(jobs, options).pipe(Effect.tap(() =>
                Effect.sync(() => {
                  live = heap() - baseline
                })
              ))
          }
        })
      ]
      await nextTurn()
      const held = heap() - baseline
      const cases = results.pop()!.cases.length
      await nextTurn()
      return { size, cases, live, held, left: heap() - baseline }
    }
    // The largest run first, so code and caches allocated once are in every baseline.
    await measure(sizes.at(-1)!)
    const rows: Array<Awaited<ReturnType<typeof measure>>> = []
    for (const size of sizes) rows.push(await measure(size))
    const kib = (bytes: number): string => `${(bytes / 1_024).toFixed(2).padStart(8)} KiB`
    const lines = rows.map(({ held, left, live, size }) =>
      [
        `  ${String(size).padStart(4)} cases`,
        `live once scored ${kib(live / size)}/case`,
        `held by the result ${kib(held / size)}/case`,
        `left once released ${kib(left)}`
      ].join("  ")
    )
    console.log(`\nheap after a forced collection, concurrency 8\n${lines.join("\n")}`)
    const [small, , large] = rows
    expect(rows.map(({ cases }) => cases)).toEqual(sizes)
    expect(large!.live / large!.size).toBeLessThan(2 * small!.live / small!.size)
    // Requests, jobs and copies are dropped with the run, and the result with its last reference.
    expect(large!.held).toBeLessThan(large!.live)
    expect(large!.left).toBeLessThan(large!.held / 2)
  })
})
