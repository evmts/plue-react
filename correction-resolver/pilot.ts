/** Scores the resolver against four baselines and applies the go and kill rules. */
import { Schema } from "effect"
import type { Question } from "./corpus.ts"
import { banner, bannerOneHop, newestWins, plainSearch, type Record, resolve } from "./resolver.ts"

/** Imagined thresholds from work item 34; nobody measured what agents need. */
export const thresholds = { correct: 27, margin: 6, falseWarnings: 2, supersessions: 10, baselineKill: 25 } as const

const Score = Schema.Struct({
  supersededCorrect: Schema.Int,
  controlCorrect: Schema.Int,
  /** Control questions answered with a stale warning. */
  falseWarnings: Schema.Int,
  /** Superseded questions answered wrongly without any warning. */
  silentWrong: Schema.Int,
  /** Correct answers per case kind. */
  byKind: Schema.Record(Schema.String, Schema.Int)
})
export type Score = typeof Score.Type

export const Report = Schema.Struct({
  methods: Schema.Struct({
    resolver: Score,
    plainSearch: Score,
    newestWins: Score,
    banner: Score,
    bannerOneHop: Score
  }),
  bestBaseline: Schema.Int,
  /** The synthetic benchmark alone. */
  benchmark: Schema.Literals(["pass", "fail", "kill"]),
  /** Null until someone with access counts the frozen wiki. */
  frozenSupersessions: Schema.NullOr(Schema.Int),
  /** Never `go` without a frozen count. */
  verdict: Schema.Literals(["go", "no-go", "kill", "blocked"])
})
export type Report = typeof Report.Type

const score = (
  method: typeof resolve,
  records: ReadonlyArray<Record>,
  questions: ReadonlyArray<Question>
): Score => {
  const total = { supersededCorrect: 0, controlCorrect: 0, falseWarnings: 0, silentWrong: 0 }
  const byKind: { [kind: string]: number } = {}
  for (const question of questions) {
    const result = method(records, question.query)
    const correct = result.decision === question.expected
    byKind[question.kind] = (byKind[question.kind] ?? 0) + Number(correct)
    if (question.group === "superseded") {
      total.supersededCorrect += Number(correct)
      total.silentWrong += Number(!correct && !result.staleWarning)
    } else {
      total.controlCorrect += Number(correct)
      total.falseWarnings += Number(result.staleWarning)
    }
  }
  return { ...total, byKind }
}

export const judge = (
  resolver: Pick<Score, "supersededCorrect" | "falseWarnings">,
  bestBaseline: number,
  frozenSupersessions: number | null
): Pick<Report, "benchmark" | "verdict"> => {
  const benchmark = bestBaseline >= thresholds.baselineKill
    ? "kill"
    : resolver.supersededCorrect >= thresholds.correct &&
        resolver.supersededCorrect - bestBaseline >= thresholds.margin &&
        resolver.falseWarnings <= thresholds.falseWarnings
    ? "pass"
    : "fail"
  if (benchmark === "kill") return { benchmark, verdict: "kill" }
  if (frozenSupersessions === null) return { benchmark, verdict: "blocked" }
  if (frozenSupersessions < thresholds.supersessions) return { benchmark, verdict: "kill" }
  return { benchmark, verdict: benchmark === "pass" ? "go" : "no-go" }
}

export const evaluate = (
  records: ReadonlyArray<Record>,
  questions: ReadonlyArray<Question>,
  frozenSupersessions: number | null
): Report => {
  const run = (method: typeof resolve) => score(method, records, questions)
  const methods = {
    resolver: run(resolve),
    plainSearch: run(plainSearch),
    newestWins: run(newestWins),
    banner: run(banner),
    bannerOneHop: run(bannerOneHop)
  }
  const { resolver, ...baselines } = methods
  const bestBaseline = Math.max(...Object.values(baselines).map((baseline) => baseline.supersededCorrect))
  return { methods, bestBaseline, frozenSupersessions, ...judge(resolver, bestBaseline, frozenSupersessions) }
}
