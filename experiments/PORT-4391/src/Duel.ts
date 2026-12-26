/**
 * Decides whether a candidate agent is worse than its baseline, and stops as soon as that is known.
 *
 * Each draw picks one suite case at random, runs both agents on it, and scores
 * both outputs with the suite's own scorer. Draws run concurrently but are
 * counted strictly in draw order, because slow answers can also be bad answers.
 * Every finished draw is written to the `ScoreStore`, so running the same
 * comparison again continues it instead of rolling the dice again.
 */

import * as Digest from "@smthrs/core/Digest"
import type { CaseExecutor, Suite } from "@smthrs/evals"
import type * as ScoreGate from "@smthrs/scorers/ScoreGate"
import * as Scorer from "@smthrs/scorers/Scorer"
import { ScorerError } from "@smthrs/scorers/ScorerError"
import * as ScoreStore from "@smthrs/scorers/ScoreStore"
import { jobIdentity } from "@smthrs/scorers/Scoring"
import { Cause, Clock, Effect, Equal, Schema, Stream } from "effect"
import { type Decision, type Draw, Evidence } from "./Evidence.ts"
import { Random } from "./Random.ts"

/** One side of the comparison. `version` must change whenever the agent does. */
export interface Arm {
  readonly version: string
  readonly executor: CaseExecutor.Service
}

export interface Options {
  readonly baseline: Arm
  readonly candidate: Arm
  /** The largest acceptable drop in the mean score, between 0 and 1. */
  readonly margin: number
  /** The most draws to spend in total, over every run of this comparison. */
  readonly maxDraws: number
  /** The chance of passing a drop of `margin` or more. Defaults to 0.05. */
  readonly passRisk?: number | undefined
  /** The chance of failing a candidate that is not worse. Defaults to 0.05. */
  readonly failRisk?: number | undefined
  /** Draws in flight at once, each running both agents. Defaults to the suite's concurrency. */
  readonly concurrency?: number | undefined
  /**
   * Counts equal outputs as no difference without scoring them. Set it only
   * for a scorer that reads nothing but the case and the output, so not for a
   * latency scorer.
   */
  readonly skipIdentical?: boolean | undefined
}

export interface Outcome {
  readonly decision: Decision
  /** The mean score difference, and bounds that hold however often this is run. */
  readonly estimate: number
  readonly low: number
  readonly high: number
  readonly draws: number
  /** Draws read back from the store rather than run again. */
  readonly resumed: number
  /** Draws with a missing score, each counted at its worst. */
  readonly missing: number
  /** Agent runs and scorer calls started by this run. */
  readonly spent: { readonly executions: number; readonly scores: number }
  /** The same verdict in the vocabulary of `ScoreGate.grade`, which gives the exit code. */
  readonly verdict: ScoreGate.Verdict
}

const Meta = Schema.Struct({ draw: Schema.Int, case: Schema.String, lo: Schema.Finite, hi: Schema.Finite })

const refuse = (message: string, cause?: unknown): ScorerError =>
  new ScorerError({ code: "invalid_request", message, ...(cause === undefined ? {} : { cause }) })

/** A failed agent or scorer leaves a missing value. Interruption still interrupts. */
const attempt = <A, E>(label: string, effect: Effect.Effect<A, E>): Effect.Effect<A | undefined> =>
  effect.pipe(Effect.catchCause((cause) =>
    Cause.hasInterrupts(cause)
      ? Effect.interrupt
      : Effect.logDebug(`${label} gave no value`, cause).pipe(Effect.as(undefined))
  ))

const readBack = (
  store: ScoreStore.Service,
  key: string,
  scorerKey: string
): Effect.Effect<Map<number, Draw>, ScorerError> =>
  Effect.gen(function*() {
    const draws = new Map<number, Draw>()
    for (let offset = 0;;) {
      const page = yield* store.observations(key, scorerKey, { offset })
      for (const observation of page) {
        const { draw, hi, lo } = yield* Schema.decodeUnknownEffect(Meta)(
          observation.kind === "score" ? observation.meta : undefined
        ).pipe(Effect.mapError((cause) => refuse("A stored draw cannot be read", cause)))
        draws.set(draw, { lo, hi })
      }
      offset += page.length
      if (page.length < ScoreStore.maxObservations) return draws
    }
  })

const signed = (value: number): string => `${value < 0 ? "" : "+"}${value.toFixed(3)}`

const verdictOf = (decision: Decision, draws: number, margin: number, range: string): ScoreGate.Verdict => {
  if (decision === "pass") return { _tag: "Passed", inconclusive: [] }
  if (decision === "fail") {
    return { _tag: "Failed", reasons: [`worse than the baseline: ${range} after ${draws} draws`], inconclusive: [] }
  }
  return {
    _tag: "Inconclusive",
    reasons: [`cannot rule out a drop of ${margin}: ${range} after ${draws} draws; raise maxDraws to continue`]
  }
}

/** Compares two agents over a suite with exactly one scorer. */
export const run = (
  suite: Suite.Suite,
  options: Options
): Effect.Effect<Outcome, ScorerError, ScoreStore.ScoreStore> =>
  Effect.gen(function*() {
    const { baseline, candidate, margin, maxDraws } = options
    const passRisk = options.passRisk ?? 0.05
    const failRisk = options.failRisk ?? 0.05
    const concurrency = options.concurrency ?? suite.concurrency
    const binding = suite.bindings[0]
    if (binding === undefined || suite.bindings.length > 1 || binding.sampling !== "all") {
      return yield* refuse("A duel needs a suite with exactly one unsampled scorer binding")
    }
    for (const [name, value] of Object.entries({ maxDraws, concurrency })) {
      if (!Number.isSafeInteger(value) || value < 1) return yield* refuse(`${name} must be a positive integer`)
    }
    if (baseline.version === candidate.version) {
      return yield* refuse("The baseline and the candidate have the same version")
    }
    const evidence = yield* Effect.try({
      try: () => new Evidence({ margin, passRisk, failRisk }),
      catch: (cause) => refuse(String(cause), cause)
    })
    const { appliesTo, scorer } = binding

    // Everything that gives the evidence its meaning. Change any of it and the
    // comparison starts from nothing; `maxDraws` and `concurrency` are left out
    // because changing them only continues it. The schedule follows from the
    // key, so no one can pick a lucky one.
    const key = yield* Effect.try({
      try: () =>
        `duel:${
          Digest.digest(Digest.canonical({
            suite: suite.name,
            cases: suite.cases,
            scorer: scorer.scorerKey,
            truth: binding.groundTruth ?? null,
            context: binding.context ?? null,
            versions: [baseline.version, candidate.version],
            margin,
            passRisk,
            failRisk
          }))
        }`,
      catch: (cause) => refuse("The suite has no stable identity", cause)
    })
    const random = new Random(key)
    const schedule = Array.from({ length: maxDraws }, () => suite.cases[random.below(suite.cases.length)]!)
    const store = yield* ScoreStore.ScoreStore
    const known = yield* readBack(store, key, scorer.scorerKey)
    const spent = { executions: 0, scores: 0 }

    const execute = (arm: Arm, suiteCase: Suite.Case) =>
      attempt(
        `${arm.version} on ${suiteCase.name}`,
        Effect.suspend(() => {
          spent.executions++
          return arm.executor.run(structuredClone(suiteCase))
        })
      )

    const grade = (suiteCase: Suite.Case, execution: CaseExecutor.Execution | undefined) => {
      if (execution === undefined || execution.target !== appliesTo) return Effect.succeed(undefined)
      // As in `Runner.run`, a declared `null` is ground truth; only an absent value defers to the binding.
      const groundTruth = suiteCase.expected === undefined ? binding.groundTruth : suiteCase.expected
      return attempt(
        `${scorer.name} on ${suiteCase.name}`,
        Effect.suspend(() => {
          spent.scores++
          return scorer.score({
            input: structuredClone(suiteCase.input),
            output: structuredClone(execution.output),
            latencyMs: execution.latencyMs,
            ...(groundTruth === undefined ? {} : { groundTruth: structuredClone(groundTruth) }),
            ...(binding.context === undefined ? {} : { context: structuredClone(binding.context) })
          })
        }).pipe(Effect.flatMap(Scorer.validate), Effect.map((result) => result.score))
      )
    }

    const play = (index: number): Effect.Effect<Draw, ScorerError> =>
      Effect.gen(function*() {
        const suiteCase = schedule[index]!
        const [before, after] = yield* Effect.all(
          [execute(baseline, suiteCase), execute(candidate, suiteCase)],
          { concurrency: 2 }
        )
        const identical = options.skipIdentical === true && before !== undefined && after !== undefined &&
          Equal.equals(before.output, after.output)
        // Equal outputs have equal expected scores, so scoring both adds only noise and cost.
        const [old, fresh] = identical
          ? [0, 0]
          : yield* Effect.all([grade(suiteCase, before), grade(suiteCase, after)], { concurrency: 2 })
        const draw = { lo: (fresh ?? 0) - (old ?? 1), hi: (fresh ?? 1) - (old ?? 0) }
        yield* store.recordOnce(jobIdentity([key, String(index)]), {
          kind: "score",
          targetStepKey: key,
          scorerKey: scorer.scorerKey,
          // A store score lives in [0, 1]: here 0.5 is a tie and 1 a clear win for the candidate.
          score: ((draw.lo + draw.hi) / 2 + 1) / 2,
          meta: { draw: index, case: suiteCase.name, ...draw },
          at: yield* Clock.currentTimeMillis
        })
        return draw
      })

    // Stored draws come first and cost nothing, so a finished comparison answers at once.
    let resumed = 0
    while (evidence.decision === undefined && resumed < maxDraws && known.has(resumed)) {
      evidence.add(known.get(resumed++)!)
    }
    if (evidence.decision === undefined && resumed < maxDraws) {
      yield* Stream.range(resumed, maxDraws - 1).pipe(
        Stream.mapEffect((index) => known.has(index) ? Effect.succeed(known.get(index)!) : play(index), {
          concurrency
        }),
        // Results leave `mapEffect` in draw order. The stop interrupts whatever is still in flight.
        Stream.takeUntil((draw) => evidence.add(draw) !== undefined),
        Stream.runDrain
      )
    }

    const { decision, draws } = evidence
    const { estimate, high, low } = evidence.interval()
    return {
      decision,
      estimate,
      low,
      high,
      draws: draws.length,
      resumed: draws.filter((_, index) => known.has(index)).length,
      missing: draws.filter((draw) => draw.lo !== draw.hi).length,
      spent,
      verdict: verdictOf(
        decision,
        draws.length,
        margin,
        `${signed(estimate)}, between ${signed(low)} and ${signed(high)},`
      )
    }
  }).pipe(Effect.withSpan("Duel.run", { attributes: { suite: suite.name, candidate: options.candidate.version } }))
