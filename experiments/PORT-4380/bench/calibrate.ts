/**
 * node bench/calibrate.ts [seeds]: how often a verdict is wrong when the truth sits exactly on the line it must not cross.
 *
 * Budgets are far above the default, so a guarantee that only held because the run stopped early would show. The last
 * block breaks the method on purpose: if its first two rates were not far above 5%, this check could not see a fault.
 */
import { headToHead } from "../src/evidence.ts"
import { type State, verdict } from "../src/session.ts"
import { draw } from "../demo/fake.ts"
import { fisher } from "./improved.ts"
import { sequential } from "./sequential.ts"
import { profile, type World } from "./worlds.ts"

const seeds = Number(process.argv[2] ?? 20000)
const budget = 2000
const world = (old: ReadonlyArray<number>, next: ReadonlyArray<number>, errors = 0): World => ({
  name: "", truth: "same", recorded: old, old, next, errors, recordings: 1, blip: false
})
const flat = (rate: number, cases = 20) => Array<number>(cases).fill(rate)
let failed = false
const row = (name: string, count: number, tries = seeds, limit = 0.05): void => {
  const rate = count / tries
  const noise = 1.96 * Math.sqrt(rate * (1 - rate) / tries)
  const bad = rate - noise > limit
  failed ||= bad
  console.log(`  ${name.padEnd(62)} ${(100 * rate).toFixed(2).padStart(6)}% (+-${(100 * noise).toFixed(2)})${bad ? "  OVER" : ""}`)
}
const count = (truth: World, wrong: (state: State) => boolean, options = {}): number => {
  let total = 0
  for (let seed = 0; seed < seeds; seed++) if (wrong(sequential(truth, seed, { budget, ...options }))) total++
  return total
}
const blocked = (state: State) => verdict(state).verdict === "BLOCK"
const shipped = (state: State) => verdict(state).verdict === "SHIP"

console.log(`${seeds} seeds, up to ${budget} agent runs each. The limit is 5%.\n\nBLOCK when nothing changed`)
for (const rate of [0.995, 0.9, 0.7, 0.5, 0.2]) row(`20 cases that pass ${100 * rate}%`, count(world(flat(rate), flat(rate)), blocked))
row("the 40-case profile", count(world(profile, profile), blocked))
row("the 40-case profile, 20% provider errors", count(world(profile, profile, 0.2), blocked))
const poisoned = Object.fromEntries(flat(0, 20).map((_, index) => [`case-${String(index).padStart(2, "0")}`, { passes: 1000, runs: 1000 }]))
row("20 cases that pass 50%, history claiming 1000 of 1000", count(world(flat(0.5), flat(0.5)), blocked, { history: poisoned }))

console.log("\nNaming an unchanged case when three others collapsed")
row("20 cases that pass 80%, three now at 0", count(world(flat(0.8), flat(0.8).map((old, index) => index < 3 ? 0 : old)), (state) => {
  const result = verdict(state)
  return result.verdict === "BLOCK" && result.worse.some((name) => Number(name.slice(5)) >= 3)
}))

console.log("\nSHIP when one case lost exactly two thirds")
for (const [from, to] of [[1, 1 / 3], [0.9, 0.9 - 2 / 3], [2 / 3, 0]] as const) {
  row(`${(100 * from).toFixed(0)}% to ${(100 * to).toFixed(0)}%, others steady`, count(world([from, ...flat(1, 19)], [to, ...flat(1, 19)]), shipped))
}
console.log("\nSHIP when the suite lost exactly 10% on average")
for (const [from, to] of [[1, 0.9], [0.9, 0.8], [0.5, 0.4]] as const) row(`every case ${100 * from}% to ${100 * to}%`, count(world(flat(from), flat(to)), shipped))
row("4 of 20 cases 100% to 50%", count(world(flat(1), flat(1).map((old, index) => index < 4 ? 0.5 : old)), shipped))

console.log("\nBroken on purpose: 20 unchanged cases that pass 50%, 100 pairs each")
const wrong = { alone: 0, peeked: 0, tip: 0 }
for (let seed = 0; seed < seeds; seed++) {
  const seen = { alone: false, peeked: false, tip: false }
  for (let index = 0; index < 20; index++) {
    let stake: number | undefined
    let [old, next] = [0, 0]
    for (let nth = 0; nth < 100; nth++) {
      const one = draw(seed, "old", index, nth) < 0.5 ? 1 : 0
      const two = draw(seed, "next", index, nth) < 0.5 ? 1 : 0
      const payoff = headToHead({ from: 0.98, to: 0.02 }, one, two)
      old += one
      next += two
      if (stake !== undefined) stake *= payoff
      else if (one > two) stake = 1
      seen.alone ||= (stake ?? 0) >= 20
      // The first case only: what counting the failure that raised the suspicion adds by itself.
      seen.tip ||= index === 0 && (stake ?? 0) * headToHead({ from: 0.98, to: 0.02 }, 1, 0) >= 20
      seen.peeked ||= index === 0 && nth >= 4 && fisher(old, nth + 1, next, nth + 1) <= 0.05
    }
  }
  for (const key of ["alone", "peeked", "tip"] as const) if (seen[key]) wrong[key]++
}
row("every suspect judged alone at 5% instead of sharing it", wrong.alone, seeds, Infinity)
row("one case, Fisher's test at 5% read after every pair", wrong.peeked, seeds, Infinity)
row("one case, the tip-off counted as proof", wrong.tip, seeds, Infinity)
if (Math.min(wrong.alone, wrong.peeked) / seeds < 0.1) {
  console.log("The first two should be far over 5%. They are not, so this check proves nothing.")
  failed = true
}
process.exitCode = failed ? 1 : 0
