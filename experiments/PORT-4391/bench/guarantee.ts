/**
 * Checks the promised risks where they are hardest to keep, then breaks the
 * method on purpose to show that this check would notice.
 */

import { Random } from "../src/Random.ts"
import { type Draw, Evidence } from "../src/Evidence.ts"
import * as Methods from "./methods.ts"
import * as World from "./World.ts"

const { failRisk, margin, passRisk } = Methods.plan
const maxDraws = 3000

export const worlds = {
  graded: World.graded(120),
  binary: World.binary(120),
  noisy: World.graded(120, { name: "noisy", runNoise: 0.24, judgeNoise: 0.3 }),
  collapse: World.graded(120, {
    name: "collapse",
    weights: Array.from({ length: 120 }, (_, index) => index % 10 === 0 ? 10 : 0)
  }),
  flaky: World.graded(120, { name: "flaky", judgeFailure: 0.01 }),
  broken: World.graded(120, { name: "broken", unusableBelow: 0.4 })
}

/** The share of `repeats` seeded trials in which `decide` returns `wrong`. */
export const rate = (
  repeats: number,
  label: string,
  wrong: "pass" | "fail",
  decide: (random: Random) => string | undefined
): number => {
  let count = 0
  for (let repeat = 0; repeat < repeats; repeat++) {
    if (decide(new Random(`guarantee/${label}/${wrong}/${repeat}`)) === wrong) count++
  }
  return count / repeats
}

export const duel = (world: World.World) => (random: Random) => {
  const evidence = new Evidence(Methods.plan)
  while (evidence.draws.length < maxDraws && evidence.add(Methods.draw(world, random)) === undefined) { /* draw on */ }
  return evidence.decision
}

/** Mean draws until the duel decides. */
export const effort = (repeats: number, label: string, world: World.World): number => {
  let total = 0
  for (let repeat = 0; repeat < repeats; repeat++) {
    const evidence = new Evidence(Methods.plan)
    const random = new Random(`effort/${label}/${repeat}`)
    while (evidence.draws.length < maxDraws && evidence.decision === undefined) {
      evidence.add(Methods.draw(world, random))
    }
    total += evidence.draws.length
  }
  return total / repeats
}

/**
 * The draws a fixed-size test needs for the same two 5% risks when the noise
 * is known in advance, which it never is.
 */
export const ideal = (world: World.World): number => {
  const random = new Random("ideal")
  const size = 100_000
  let sum = 0
  let squares = 0
  for (let count = 0; count < size; count++) {
    const { lo } = Methods.draw(world, random)
    sum += lo
    squares += lo * lo
  }
  return (2 * 1.645 / margin) ** 2 * (squares / size - (sum / size) ** 2)
}

/** A fixed-size test looked at after every draw: the usual mistake. */
export const peeking = (world: World.World) => (random: Random) => {
  let sum = 0
  let squares = 0
  for (let count = 1; count <= maxDraws; count++) {
    const { hi, lo } = Methods.draw(world, random)
    const value = (lo + hi) / 2
    sum += value
    squares += value * value
    if (count < 20) continue
    const mean = sum / count
    const reach = 1.645 * Math.sqrt((squares / count - mean * mean) / (count - 1))
    if (mean + reach < 0) return "fail"
    if (mean - reach > -margin) return "pass"
  }
  return undefined
}

/** Leaves out draws with a missing score, as today's gate leaves out inconclusive observations. */
export const dropping = (world: World.World) => (random: Random) => {
  const evidence = new Evidence(Methods.plan)
  for (let count = 0; count < maxDraws && evidence.decision === undefined; count++) {
    const draw = Methods.draw(world, random)
    if (draw.lo === draw.hi) evidence.add(draw)
  }
  return evidence.decision
}

/**
 * Many draws at once, where a worse answer takes longer. Counts them in the
 * order they finish, or in the order they were drawn.
 */
export const concurrent = (world: World.World, order: "finished" | "drawn", slots = 64) => (random: Random) => {
  const evidence = new Evidence(Methods.plan)
  const running: Array<{ readonly draw: Draw; readonly index: number; readonly end: number }> = []
  const waiting = new Map<number, Draw>()
  let started = 0
  let next = 0
  const start = (now: number): void => {
    const draw = Methods.draw(world, random)
    running.push({ draw, index: started++, end: now + 1 + 9 * (1 - draw.qualities[1]) })
  }
  while (running.length < slots) start(0)
  while (evidence.draws.length < maxDraws && evidence.decision === undefined) {
    const at = running.reduce((best, item, index) => item.end < running[best]!.end ? index : best, 0)
    const [done] = running.splice(at, 1)
    start(done!.end)
    if (order === "finished") evidence.add(done!.draw)
    else {
      waiting.set(done!.index, done!.draw)
      while (waiting.has(next) && evidence.decision === undefined) evidence.add(waiting.get(next++)!)
    }
  }
  return evidence.decision
}

/** Runs the gate again on every red or undecided answer, up to three times. */
export const rerun = {
  "today, tuned mean": (world: World.World) => (random: Random) => {
    // The committed baseline stays; each rerun is a new run of the candidate.
    const baseline = Methods.batch(world, "baseline", random)
    return [1, 2, 3].some(() => Methods.today(baseline, Methods.batch(world, "candidate", random), "tuned") === 0)
      ? "pass"
      : "fail"
  },
  "duel that forgets": (world: World.World) => (random: Random) =>
    [1, 2, 3].some(() => Methods.duel(360)(world, random).exitCode === 0) ? "pass" : "fail",
  // `Duel.run` finds its own draws in the store, so a rerun only adds to them.
  "duel": (world: World.World) => (random: Random) =>
    Methods.duel(3 * 360)(world, random).exitCode === 0 ? "pass" : "fail"
}

if (import.meta.main) {
  const repeats = Number(process.argv[2] ?? 2000)
  const print = (label: string, value: number): void => console.log(`${label.padEnd(58)}${(100 * value).toFixed(1)}%`)
  console.log(`${repeats} repeats. Promised: at most ${100 * passRisk}% wrong passes, ${100 * failRisk}% wrong fails\n`)
  for (const [name, world] of Object.entries(worlds)) {
    const worse = World.withDrop(world, -margin)
    print(`duel, ${name}: passes a drop of ${margin}`, rate(repeats, name, "pass", duel(worse)))
    print(`duel, ${name}: fails an equal agent`, rate(repeats, name, "fail", duel(world)))
  }
  console.log("\nMean draws, against a fixed-size test sized with the noise known in advance")
  for (const name of ["graded", "noisy", "binary"] as const) {
    for (const target of [0, -margin]) {
      const world = World.withDrop(worlds[name], target)
      const [mean, fixed] = [effort(Math.ceil(repeats / 4), `${name}/${target}`, world), ideal(world)]
      const size = `${Math.round(mean)} of ${Math.round(fixed)}`
      const label = `${name}, true difference ${target}`
      console.log(`${label.padEnd(40)}${size.padEnd(18)}${Math.round(100 * mean / fixed)}%`)
    }
  }
  const dropped = World.withDrop(worlds.graded, -margin)
  const unusable = World.withDrop(worlds.broken, -margin)
  console.log("\nBroken on purpose: passes a drop of the margin")
  print("peeks at a fixed-size test", rate(repeats, "peek", "pass", peeking(dropped)))
  print("leaves out missing scores", rate(repeats, "missing", "pass", dropping(unusable)))
  print("counts 64 draws at once as they finish", rate(repeats, "order", "pass", concurrent(dropped, "finished")))
  print("  the same, counted in draw order", rate(repeats, "order", "pass", concurrent(dropped, "drawn")))
  console.log("\nRerun until green, up to 3 times: passes a drop of the margin")
  for (const [name, decide] of Object.entries(rerun)) {
    print(name, rate(Math.ceil(repeats / 4), name, "pass", decide(dropped)))
    print(`${name}, binary`, rate(Math.ceil(repeats / 4), name, "pass", decide(World.withDrop(worlds.binary, -margin))))
  }
}
