/**
 * A synthetic agent and a synthetic judge. No model is called anywhere.
 *
 * Every number here is an assumption drawn from seeded distributions, not a
 * measurement of a real model. The agent answers with a true quality in
 * [0, 1]; the judge reads it and gives three marks from 1 to 5 with noise. The
 * noise is logistic, so the expected score, and with it the true difference
 * between two agents, can be computed instead of estimated.
 */

import { CaseExecutor, Suite } from "@smthrs/evals"
import * as Binding from "@smthrs/scorers/Binding"
import * as Rubric from "@smthrs/scorers/Rubric"
import { Effect } from "effect"
import { Random } from "../src/Random.ts"

export type Side = "baseline" | "candidate"

export interface World {
  readonly name: string
  /** `graded` answers vary in quality; `binary` answers are right or wrong and the judge is exact. */
  readonly kind: "graded" | "binary"
  /** Each case's typical quality, or its chance of a right answer. */
  readonly cases: ReadonlyArray<number>
  /** How much of the drop each case takes. */
  readonly weights: ReadonlyArray<number>
  /** The drop applied to the candidate, found by `withDrop`. */
  readonly drop: number
  readonly runNoise: number
  readonly judgeNoise: number
  /** The chance that any reply is unusable, and the quality below which every reply is. */
  readonly judgeFailure: number
  readonly unusableBelow: number
}

const clamp = (value: number, low = 0, high = 1): number => Math.max(low, Math.min(high, value))
const marks = [2, 3, 4, 5]
const logit = (chance: number): number => Math.log(chance / (1 - chance)) * Math.sqrt(3) / Math.PI
const above = (distance: number, noise: number): number =>
  noise === 0 ? (distance >= 0 ? 1 : 0) : 1 / (1 + Math.exp(-distance / noise * Math.PI / Math.sqrt(3)))

const typical = (world: World, side: Side, index: number): number =>
  world.cases[index]! - (side === "candidate" ? world.drop * world.weights[index]! : 0)

/** One agent run: the quality of the answer it gives. */
export const quality = (world: World, side: Side, index: number, random: Random): number => {
  const base = typical(world, side, index)
  return world.kind === "binary"
    ? random.next() < clamp(base) ? 1 : 0
    : clamp(base + world.runNoise * logit(random.next()))
}

/** One judge call: three marks, or nothing usable. */
export const judge = (world: World, answer: number, random: Random): ReadonlyArray<number> | undefined => {
  const unusable = random.next() < world.judgeFailure
  const given = [0, 1, 2].map(() => {
    const noise = random.next()
    return clamp(Math.round(1 + 4 * (answer + world.judgeNoise * logit(noise))), 1, 5)
  })
  return unusable || answer < world.unusableBelow ? undefined : given
}

/** The score `Rubric` makes of those marks. */
export const scoreOf = (given: ReadonlyArray<number>): number =>
  (given.reduce((sum, mark) => sum + mark, 0) / given.length - 1) / 4

const steps = 100

/** The mean score of one case, computed exactly up to a fine grid over run noise. */
export const expected = (world: World, side: Side, index: number): number => {
  const base = typical(world, side, index)
  if (world.kind === "binary") return clamp(base)
  let sum = 0
  for (let step = 0; step < steps; step++) {
    const answer = clamp(base + world.runNoise * logit((step + 0.5) / steps))
    for (const mark of marks) sum += above(answer - (mark - 1.5) / 4, world.judgeNoise)
  }
  return sum / steps / 4
}

const average = (world: World, side: Side): number =>
  world.cases.reduce((sum, _, index) => sum + expected(world, side, index), 0) / world.cases.length

/** The true mean difference over the suite, candidate minus baseline. */
export const difference = (world: World): number => average(world, "candidate") - average(world, "baseline")

/** The same world with the candidate's drop set so that the true difference is `target`. */
export const withDrop = (world: World, target: number): World => {
  if (target === 0) return { ...world, drop: 0 }
  const goal = average(world, "baseline") + target
  let low = target < 0 ? 0 : -1
  let high = target < 0 ? 1 : 0
  for (let step = 0; step < 16; step++) {
    const drop = (low + high) / 2
    if (average({ ...world, drop }, "candidate") > goal) low = drop
    else high = drop
  }
  return { ...world, drop: high }
}

const evenly = (count: number): ReadonlyArray<number> => Array.from({ length: count }, () => 1)

export const graded = (count: number, options: Partial<World> = {}): World => {
  const random = new Random(`graded/${count}`)
  return {
    name: "graded",
    kind: "graded",
    cases: Array.from({ length: count }, () => 0.55 + 0.4 * random.next()),
    weights: evenly(count),
    drop: 0,
    runNoise: 0.12,
    judgeNoise: 0.15,
    judgeFailure: 0,
    unusableBelow: -1,
    ...options
  }
}

/** Seven cases in ten are almost always right, two are a coin flip, one is almost always wrong. */
export const binary = (count: number, options: Partial<World> = {}): World => ({
  ...graded(count),
  name: "binary",
  kind: "binary",
  cases: Array.from({ length: count }, (_, index) => index % 10 < 7 ? 0.95 : index % 10 < 9 ? 0.5 : 0.05),
  runNoise: 0,
  judgeNoise: 0,
  ...options
})

const target = { name: "synthetic/agent" }

/** Counts of what an experiment spent, and how long each call pretends to take. */
export interface Meter {
  executions: number
  scores: number
  readonly executionMs: number
  readonly scoreMs: number
}

export const meter = (executionMs = 0, scoreMs = 0): Meter => ({ executions: 0, scores: 0, executionMs, scoreMs })

const pause = (millis: number) => millis === 0 ? Effect.void : Effect.sleep(millis)

/** The world as ordinary Smithers declarations: a suite judged by `Rubric.make`. */
export const suite = (world: World, seed: string, used: Meter, concurrency = 1) => {
  const random = new Random(`${seed}/judge`)
  const scorer = Rubric.make({
    id: "port-4391/synthetic-judge",
    version: "1",
    criteria: ["correct", "complete", "clear"].map((id) => ({ id, question: `Is it ${id}?`, low: "no", high: "yes" })),
    judge: (request) =>
      Effect.suspend(() => {
        used.scores++
        const answer = Number(/quality ([\d.e-]+)/u.exec(request.prompt.split("Output under judgment:")[1]!)![1])
        const given = judge(world, answer, random)
        const reply = given === undefined
          ? "I cannot grade this."
          : JSON.stringify({ scores: { correct: given[0], complete: given[1], clear: given[2] }, reason: "synthetic" })
        return Effect.as(pause(used.scoreMs), reply)
      })
  })
  return Suite.make({
    name: `port-4391/${world.name}`,
    cases: world.cases.map((_, index) => ({ name: `case-${index}`, input: `question ${index}` })),
    bindings: [Binding.make({ scorer, appliesTo: target })],
    concurrency
  })
}

export const executor = (world: World, side: Side, seed: string, used: Meter): CaseExecutor.Service => {
  const random = new Random(`${seed}/${side}`)
  return CaseExecutor.make((suiteCase) =>
    Effect.suspend(() => {
      used.executions++
      const index = Number(suiteCase.name.slice("case-".length))
      const answer = quality(world, side, index, random)
      // A right binary answer is always the same text; a wrong one or a graded one is not.
      const text = world.kind === "binary" && answer === 1 ? "" : ` (draft ${side} ${used.executions})`
      return Effect.as(pause(used.executionMs), {
        output: `Answer ${index}, quality ${answer}${text}`,
        stepKey: `${side}/${suiteCase.name}`,
        latencyMs: used.executionMs,
        target
      })
    })
  )
}
