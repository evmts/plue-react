/**
 * Known truths. Each world fixes how often the old version passed when the baseline was recorded, how often it passes
 * now, and how often the new version passes now. Every contender sees the same draws: the new version's third run of a
 * case gives the same answer whoever asked for it.
 */
import { type Answer, draw } from "../demo/fake.ts"

export type Arm = "recorded" | "old" | "next"
export interface World {
  readonly name: string
  /** What an all-knowing judge would say: `worse` should be red, `same` and `better` should not. */
  readonly truth: "same" | "worse" | "better"
  readonly recorded: ReadonlyArray<number>
  readonly old: ReadonlyArray<number>
  readonly next: ReadonlyArray<number>
  /** The chance a run of either version ends in a provider error. */
  readonly errors: number
  /** The baseline kept is the best of this many recordings: people commit the green one. */
  readonly recordings: number
  /** Every other case errors on the new version's first run, and the outage is over before anything else runs. */
  readonly blip: boolean
}

/** 40 cases, most of them steady. An unchanged agent is expected to fail two of them in a sweep. */
export const profile: ReadonlyArray<number> = [...Array(30).fill(0.995), ...Array(5).fill(0.95), ...Array(3).fill(0.8), ...Array(2).fill(0.5)]
export const names: ReadonlyArray<string> = profile.map((_, index) => `case-${String(index).padStart(2, "0")}`)

const world = (name: string, truth: World["truth"], change: Partial<World> = {}): World => ({
  name, truth, recorded: profile, old: profile, next: profile, errors: 0, recordings: 1, blip: false, ...change
})
const only = (rate: number) => profile.map((old, index) => index === 0 ? rate : old)
const drifted = profile.map((old) => old * 0.9)

export const worlds: ReadonlyArray<World> = [
  world("nothing changed", "same"),
  world("nothing changed, best of 5 baselines kept", "same", { recordings: 5 }),
  world("nothing changed, provider drifted 10% down", "same", { old: drifted, next: drifted }),
  world("nothing changed, 5% provider errors", "same", { errors: 0.05 }),
  world("nothing changed, outage in the first sweep", "same", { blip: true }),
  world("one case collapses to 0", "worse", { next: only(0) }),
  world("one case drops to 1 in 2", "worse", { next: only(0.5) }),
  world("one case drops to 4 in 5", "worse", { next: only(0.8) }),
  world("every case drops 10%", "worse", { next: drifted }),
  world("every case drops 25%", "worse", { next: profile.map((old) => old * 0.75) }),
  world("one collapses, ten shaky ones are fixed", "worse", { next: profile.map((old, index) => index === 0 ? 0 : index >= 30 ? 0.995 : old) }),
  world("shaky cases are fixed", "better", { next: profile.map((old) => Math.max(old, 0.995)) })
]

/** One raw run. `nth` ending in .5 is the single retry both versions get after a provider error. */
export const answer = (world: World, seed: number, arm: Arm, index: number, nth: number): Answer => {
  if (world.blip && arm === "next" && nth === 0 && index % 2 === 0) return "error"
  if (world.errors > 0 && draw(seed, arm, index, nth, "error") < world.errors) return "error"
  return draw(seed, arm, index, nth) < world[arm][index]! ? "right" : "wrong"
}

/** A run with that retry: what my contenders use. The original keeps an error as an error, as `Runner` does. */
export const settled = (world: World, seed: number, arm: Arm, index: number, nth: number): { readonly answer: Answer; readonly runs: number } => {
  const first = answer(world, seed, arm, index, nth)
  return first === "error" ? { answer: answer(world, seed, arm, index, nth + 0.5), runs: 2 } : { answer: first, runs: 1 }
}
