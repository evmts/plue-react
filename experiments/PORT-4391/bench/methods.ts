/** The ways to decide, each fed the same synthetic world. */

import { Baseline, Gate, Regression, type Runner } from "@smthrs/evals"
import * as ScoreGate from "@smthrs/scorers/ScoreGate"
import { Effect } from "effect"
import { Evidence, type Plan } from "../src/Evidence.ts"
import * as FixedSize from "../src/FixedSize.ts"
import type { Random } from "../src/Random.ts"
import * as World from "./World.ts"

export const plan: Plan = { margin: 0.05, passRisk: 0.05, failRisk: 0.05 }

export interface Result {
  readonly exitCode: 0 | 1 | 5
  readonly executions: number
  readonly scores: number
}

/** The scores `Runner.run` gives this world, without its overhead. `stack.test.ts` checks that they are the same. */
export const batch = (
  world: World.World,
  side: World.Side,
  random: Random,
  trials = 1,
  judging = random
): Runner.RunResult => {
  const observations = world.cases.map((): Array<Runner.Observation> => [])
  for (let trial = 0; trial < trials; trial++) {
    const answers = world.cases.map((_, index) => World.quality(world, side, index, random))
    for (const [index, answer] of answers.entries()) {
      const given = World.judge(world, answer, judging)
      const base = { case: `case-${index}`, scorer: "judge", stepKey: `${side}/case-${index}`, at }
      observations[index]!.push(
        given === undefined
          ? { ...base, kind: "inconclusive", reason: "unusable reply" }
          : { ...base, kind: "score", score: World.scoreOf(given) }
      )
    }
  }
  return {
    runId: side,
    suite: world.name,
    cases: observations.map((items, index) => ({ case: `case-${index}`, observations: items })),
    observations: observations.flat()
  }
}

const at = "2026-01-01T00:00:00.000Z"

const mean = (run: Runner.RunResult): number => {
  const scores = run.observations.flatMap((item) => item.kind === "score" ? [item.score] : [])
  return scores.reduce((sum, score) => sum + score, 0) / scores.length
}

type Mode = "command" | "documented" | "tuned"

/** Today's gate, using the original `Baseline`, `Regression` and `Gate` code. */
export const today = (
  baseline: Runner.RunResult,
  candidate: Runner.RunResult,
  mode: Mode
): 0 | 1 | 5 =>
  Effect.runSync(Effect.gen(function*() {
    const committed = yield* Baseline.fromRun(baseline)
    const [tolerances, options] = mode === "command"
      // `smthrs eval` compares with no tolerance and has no option for one.
      ? [{}, {}]
      : mode === "documented"
      // The tolerances of the guide "Gate a run in CI".
      ? [{ absolute: 0.05, relative: 0.1 }, { mean: mean(baseline) - plan.margin }]
      // Per-case findings off, and the threshold halfway between "same" and "too much worse".
      : [{ absolute: 1 }, { mean: mean(baseline) - plan.margin / 2 }]
    const report = yield* Regression.compare(committed, candidate, tolerances)
    return Gate.ciGrade(yield* Gate.check(report, options)).exitCode
  }))

/** The first `trials` trials of a run. */
const first = (run: Runner.RunResult, trials: number): Runner.RunResult => {
  const cases = run.cases.map((item) => ({ ...item, observations: item.observations.slice(0, trials) }))
  return { ...run, cases, observations: cases.flatMap((item) => item.observations) }
}

/** Every batch method, all reading the same two runs. */
export const batches = (world: World.World, random: Random): Record<string, Result> => {
  const runs = [batch(world, "baseline", random, 3), batch(world, "candidate", random, 3)] as const
  const single = [first(runs[0], 1), first(runs[1], 1)] as const
  const count = world.cases.length
  // Today's baseline is a committed file, so only the candidate's run is paid for.
  const gate = (mode: Mode): Result => ({
    exitCode: today(...single, mode),
    executions: count,
    scores: count
  })
  const fixed = (pair: readonly [Runner.RunResult, Runner.RunResult], trials: number): Result => ({
    exitCode: ScoreGate.grade(FixedSize.check(...pair, plan)).exitCode,
    executions: 2 * count * trials,
    scores: 2 * count * trials
  })
  return {
    "today, command": gate("command"),
    "today, documented": gate("documented"),
    "today, tuned mean": gate("tuned"),
    "fixed size, 1 trial": fixed(single, 1),
    "fixed size, 3 trials": fixed(runs, 3)
  }
}

export const exitCode = (evidence: Evidence): 0 | 1 | 5 =>
  evidence.decision === "pass" ? 0 : evidence.decision === "fail" ? 1 : 5

/** One duel draw, as `Duel.run` plays it. */
export const draw = (world: World.World, random: Random) => {
  const index = random.below(world.cases.length)
  const qualities = [
    World.quality(world, "baseline", index, random),
    World.quality(world, "candidate", index, random)
  ] as const
  // The synthetic agent repeats itself only when a binary answer is right.
  if (world.kind === "binary" && qualities[0] === 1 && qualities[1] === 1) return { lo: 0, hi: 0, scores: 0, qualities }
  const [old, fresh] = qualities.map((answer) => {
    const given = World.judge(world, answer, random)
    return given === undefined ? undefined : World.scoreOf(given)
  })
  return { lo: (fresh ?? 0) - (old ?? 1), hi: (fresh ?? 1) - (old ?? 0), scores: 2, qualities }
}

/** Overshoot is counted: draws in flight when the answer arrives are paid for. */
export const duel = (maxDraws: number, settings: Plan = plan, concurrency = 8) =>
(world: World.World, random: Random): Result => {
  const evidence = new Evidence(settings)
  let started = 0
  let scores = 0
  while (started < maxDraws && evidence.decision === undefined) {
    const next = draw(world, random)
    evidence.add(next)
    scores += next.scores
    started++
  }
  if (evidence.decision !== undefined) {
    for (const last = Math.min(maxDraws, started + concurrency - 1); started < last; started++) {
      scores += draw(world, random).scores
    }
  }
  return { exitCode: exitCode(evidence), executions: 2 * started, scores }
}
