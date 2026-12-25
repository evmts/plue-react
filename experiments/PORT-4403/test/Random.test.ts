import { expect, it } from "vitest"
import * as Trial from "./Trial.ts"

/** SEEDS=400 is the run the README reports. */
const seeds = Array.from({ length: Number(process.env["SEEDS"] ?? 30) }, (_, index) => index + 1)

const all = async (mode: Trial.Mode, some = seeds) => {
  const trials: Array<Trial.Trial> = []
  for (const seed of some) trials.push(await Trial.run(seed, mode))
  const count = (match: (trial: Trial.Trial) => boolean) => trials.filter(match).length
  console.info(
    `${mode}: ${trials.length} deploys, ${count(({ status }) => status === "completed")} completed, ` +
      `${count(({ status }) => status === "suspended")} held (${count(Trial.needless)} needlessly), ` +
      `${count(({ status }) => status === "failed")} died, ${
        count(({ repeated }) => repeated.length > 0)
      } repeated a write, ` +
      `${count((trial) => Trial.faults(trial).length > 0)} wrong`
  )
  return trials
}

it("does what a fresh run of the edited program would, minus what is already done", async () => {
  const trials = await all("upgrade")
  const faults = trials.flatMap((trial) => Trial.faults(trial).map((fault) => `seed ${trial.seed}: ${fault}`))
  expect(faults).toEqual([])
  expect(trials.some((trial) => trial.status === "completed")).toBe(true)
  // Holding is the safe answer, so an unneeded one is a cost and not a fault. It has to stay rare.
  expect(trials.filter(Trial.needless).length).toBeLessThanOrEqual(Math.ceil(seeds.length * 0.05))
}, 1_800_000)

it("control: the same oracle fails steps that replay by address once the plan check is out of the way", async () => {
  const trials = await all("unguarded", seeds.slice(0, 20))
  expect(trials.some((trial) => trial.repeated.length > 0)).toBe(true)
  expect(trials.some((trial) => Trial.faults(trial).some((fault) => fault.startsWith("stale value")))).toBe(true)
}, 600_000)

it("control: the published package ends a run whose plan changed", async () => {
  const trials = await all("published", seeds.slice(0, 10))
  const ended = trials.filter((trial) => trial.status === "failed")
  expect(ended.length).toBeGreaterThan(0)
  expect(new Set(ended.map((trial) => trial.code))).toEqual(new Set(["plan_changed"]))
}, 600_000)
