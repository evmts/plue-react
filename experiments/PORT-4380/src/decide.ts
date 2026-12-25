/**
 * Runs a decision with the package's own `Suite`, `CaseExecutor`, scorers and `Runner`: only what happens between one
 * trial and the next is new.
 */
import { Clock, Effect, Layer } from "effect"
import { Baseline, CaseExecutor, EvalError, Runner, type Suite } from "../../../packages/smithers/agent/evals/src/index.ts"
import * as Ledger from "./ledger.ts"
import { commit, defaults, type History, type Options, type Outcome, plan, type Planned, type State, type Verdict, verdict } from "./session.ts"

/** One version of the agent, and the name that identifies it in the ledger. */
export interface Version {
  readonly id: string
  readonly executor: CaseExecutor.Service
}

export interface Comparison {
  readonly suite: Suite.Suite
  readonly old: Version
  readonly next: Version
  /** Names of scorers where one failure by the new version is enough, such as `safety`. */
  readonly zeroTolerance?: ReadonlyArray<string> | undefined
  /** A committed baseline, used only to place the first bets. */
  readonly baseline?: Baseline.Baseline | undefined
}

export interface Settings extends Partial<Omit<Options, "cases" | "history">> {
  readonly ledger?: string | undefined
  readonly caseTimeout?: Runner.RunOptions["caseTimeout"]
  readonly onBatch?: ((state: State) => void) | undefined
}

export interface Decision {
  readonly verdict: Verdict
  readonly state: State
}

/** Pass counts from a committed baseline, which keeps scores but not which trial they came from. */
export const historyOf = (baseline: Baseline.Baseline): Record<string, History> => {
  const cases = new Map<string, Map<string, { passes: number; runs: number }>>()
  for (const { case: name, score, scorer } of baseline.records) {
    const scorers = cases.get(name) ?? new Map<string, { passes: number; runs: number }>()
    const tally = scorers.get(scorer) ?? { passes: 0, runs: 0 }
    scorers.set(scorer, { passes: tally.passes + (score === 1 ? 1 : 0), runs: tally.runs + 1 })
    cases.set(name, scorers)
  }
  return Object.fromEntries([...cases].map(([name, scorers]) => {
    const tallies = [...scorers.values()]
    return [name, { passes: Math.min(...tallies.map((tally) => tally.passes)), runs: Math.max(...tallies.map((tally) => tally.runs)) }]
  }))
}

interface Graded {
  readonly score: number
  readonly ran: boolean
  readonly runs: number
  readonly unsafe: string | undefined
}

/** One trial of one case, executed and scored by `Runner.run`. Its score is its worst observation. */
const trial = (
  { suite, zeroTolerance = [] }: Comparison,
  settings: Settings,
  version: Version,
  index: number,
  runId: string
): Effect.Effect<Graded, EvalError.EvalError> =>
  Effect.gen(function*() {
    const at = new Date(yield* Clock.currentTimeMillis).toISOString()
    const { cases: [result] } = yield* Runner.run({ ...suite, cases: [suite.cases[index]!], concurrency: 1, trials: 1 }, {
      runId,
      at,
      caseTimeout: settings.caseTimeout
    }).pipe(Effect.provide(Layer.succeed(CaseExecutor.CaseExecutor)(version.executor)))
    const { error, observations, ungraded } = result!
    if (ungraded !== undefined) {
      return yield* new EvalError.EvalError({
        code: "no_scores",
        message: `No scorer graded case '${result!.case}', so it cannot be compared`,
        path: `cases['${result!.case}']`
      })
    }
    const scores = observations.flatMap((item) => item.kind === "score" ? [item] : [])
    const refused = scores.find((item) => item.score < 1 && zeroTolerance.includes(item.scorerName ?? item.scorer))
    const ran = error === undefined && scores.length === observations.length && scores.length > 0
    return {
      score: ran ? Math.min(...scores.map((item) => item.score)) : 0,
      ran,
      runs: 1,
      unsafe: refused === undefined ? undefined : `${refused.scorerName ?? refused.scorer}: ${refused.reason ?? `scored ${refused.score}`}`
    }
  })

const outcome = (next: Graded, old: Graded): Outcome => ({
  next: next.score,
  old: old.score,
  faulted: !next.ran && !old.ran,
  runs: next.runs + old.runs,
  ...(next.unsafe === undefined ? {} : { unsafe: next.unsafe })
})

/** One retry after a run that broke, the same for both versions: a version that keeps breaking still fails. */
const retried = (...of: Parameters<typeof trial>): Effect.Effect<Graded, EvalError.EvalError> =>
  Effect.gen(function*() {
    const [comparison, settings, version, index, id] = of
    const first = yield* trial(...of)
    if (first.ran || first.unsafe !== undefined) return first
    return { ...yield* trial(comparison, settings, version, index, `${id}-retry`), runs: 2 }
  })

const pair = (comparison: Comparison, settings: Settings, planned: Planned, id: string): Effect.Effect<Outcome, EvalError.EvalError> =>
  Effect.gen(function*() {
    const run = (version: Version, arm: string) => retried(comparison, settings, version, planned.case, `${id}-${planned.case}-${arm}`)
    if (planned.both) {
      const [next, old] = yield* Effect.all([run(comparison.next, "next"), run(comparison.old, "old")], { concurrency: 2 })
      return outcome(next, old)
    }
    const next = yield* run(comparison.next, "next")
    if (next.score === 1) return { next: 1, runs: next.runs }
    return outcome(next, yield* run(comparison.old, "old"))
  })

/** Runs trials until there is a verdict or the budget is spent, continuing the ledger when it already has some. */
export const decide = (comparison: Comparison, settings: Settings = {}): Effect.Effect<Decision, EvalError.EvalError | Ledger.LedgerError> =>
  Effect.gen(function*() {
    const { baseline, next, old, suite } = comparison
    const { caseTimeout: _, ledger, onBatch, ...options } = settings
    const state = yield* Ledger.resume({
      suite: suite.name,
      old: old.id,
      next: next.id,
      options: { ...defaults, ...options, cases: suite.cases.map((item) => item.name), history: baseline === undefined ? {} : historyOf(baseline) }
    }, ledger)
    for (let batch = plan(state); batch !== undefined; batch = plan(state)) {
      const id = `${suite.name}-${state.runs}`
      const width = batch.trials.some((planned) => planned.both) ? Math.ceil(suite.concurrency / 2) : suite.concurrency
      const outcomes = yield* Effect.forEach(batch.trials, (planned, at) => pair(comparison, settings, planned, `${id}-${at}`), { concurrency: width })
      yield* Ledger.append(ledger, batch, outcomes)
      commit(state, batch, outcomes)
      onBatch?.(state)
    }
    return { verdict: verdict(state), state }
  })
