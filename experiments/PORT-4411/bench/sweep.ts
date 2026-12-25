/**
 * Everything that needs no clock: plays the real plans of all four arms over
 * recorded durations, shuffled orders and random boards.
 *
 *   node bench/sweep.ts <fixed|shuffled|ranked|hunt|forecasts> <output.json>
 */
import { Graph } from "@smthrs/flow"
import { writeFileSync } from "node:fs"
import { play } from "../src/forecast.ts"
import { seeded } from "../test/run.ts"
import { type Arm, arms, declare } from "./harness.ts"
import * as Inputs from "./inputs.ts"
import { durationOf, forecast } from "./play.ts"

const round = (value: number, digits = 3) => Number(value.toFixed(digits))
const quantile = (values: ReadonlyArray<number>, at: number) => {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(at * (sorted.length - 1))))]!
}
/** No schedule can finish before its longest card, or before the work divided by the width. */
const floor = (input: Inputs.Input) => {
  const cards = input.cards.map((card) => card.ms.reduce((sum, ms) => sum + ms, 0))
  return Math.max(...cards, cards.reduce((sum, ms) => sum + ms, 0) / input.width)
}

const runs = Object.keys(Inputs.recorded.agents.runs)

const fixed = () => [
  ...runs.flatMap((run) => [2, 4, 8].map((width) => Inputs.agents(run, width))),
  ...[2, 4, 8].map(Inputs.agentBoard),
  ...[4, 5, 8].map((width) => Inputs.targets(width, 1000)),
  ...[4, 8].map((width) => Inputs.tests(width, 1000)),
  ...[4, 8].flatMap((width) => [Inputs.equal(width), Inputs.longestLast(width), Inputs.periodic(width)])
].map((input) => ({
  input: input.name,
  width: input.width,
  members: input.cards.length,
  floor: round(floor(input), 1),
  ...Object.fromEntries(arms.map((arm) => {
    const { firstFinished, makespan, nodes } = forecast(arm, input)
    return [arm, { makespan: round(makespan, 1), firstFinished: round(firstFinished, 1), nodes }]
  }))
}))

/** Builds each plan once and replays it under many sets of durations. */
const replayer = (arm: Arm, input: Inputs.Input) => {
  const graph = Graph.build(declare(arm, input), { input: null })
  const index = new Map(input.cards.map((card, at) => [card.id, at]))
  return (rows: ReadonlyArray<ReadonlyArray<number>>) =>
    play(graph, { duration: durationOf(input, (card, column) => rows[index.get(card.id)!]![column]!) }).makespan
}

// The order members are declared in is luck, so draw it again many times.
const shuffles = 400
const shuffled = () => runs.flatMap((run) =>
  [2, 4, 8].map((width) => {
    const input = Inputs.agents(run, width)
    const replay = { today: replayer("today", input), lanes: replayer("lanes", input), capacity: replayer("capacity", input) }
    const next = seeded(4411)
    const today: Array<number> = [], lanes: Array<number> = []
    for (let draw = 0; draw < shuffles; draw += 1) {
      const rows = input.cards.map((card) => card.ms)
      for (let at = rows.length - 1; at > 0; at -= 1) {
        const other = next(at + 1)
        ;[rows[at], rows[other]] = [rows[other]!, rows[at]!]
      }
      const capacity = replay.capacity(rows)
      today.push(1 - capacity / replay.today(rows))
      lanes.push(1 - capacity / replay.lanes(rows))
    }
    return {
      run,
      width,
      shuffles,
      savedAgainstToday: { p5: round(quantile(today, 0.05)), median: round(quantile(today, 0.5)), p95: round(quantile(today, 0.95)) },
      savedAgainstLanes: { p5: round(quantile(lanes, 0.05)), median: round(quantile(lanes, 0.5)), p95: round(quantile(lanes, 0.95)) },
      slowerThanToday: today.filter((saved) => saved < -1e-9).length,
      slowerThanLanes: lanes.filter((saved) => saved < -1e-9).length
    }
  })
)

// Batches at their best: `Bounded.all` ranks members by priority, so a caller
// who knows the lengths can put like beside like. `history` ranks by the other
// four runs of the same instances, `perfect` by the lengths themselves.
const ranked = () => runs.flatMap((run) =>
  [4, 8].flatMap((width) => {
    const input = Inputs.agents(run, width)
    const others = runs.filter((other) => other !== run).map((other) => Inputs.recorded.agents.runs[other]!)
    const rank: Readonly<Record<string, (index: number) => number>> = {
      declared: (index) => -index,
      history: (index) => others.reduce((sum, seconds) => sum + seconds[index]!, 0),
      perfect: (index) => input.cards[index]!.ms[0]!
    }
    return Object.entries(rank).map(([order, of]) => {
      const cards = input.cards.map((card, index) => ({ card, rank: of(index) })).sort((left, right) => right.rank - left.rank).map(({ card }) => card)
      const [today, lanes, capacity] = (["today", "lanes", "capacity"] as const).map((arm) => forecast(arm, { ...input, cards }).makespan) as [number, number, number]
      return { run, width, order, today, lanes, capacity, savedAgainstToday: round(1 - capacity / today) }
    })
  })
)

// Boards made to look for a case where flowing is worse than waiting.
const boards = 3000
const hunt = () => {
  const next = seeded(77)
  const saved: Array<number> = []
  let worst = { saved: Infinity, width: 0, rows: [] as ReadonlyArray<ReadonlyArray<number>> }
  for (let draw = 0; draw < boards; draw += 1) {
    const width = 2 + next(4)
    const columns = ["a", "b", "c", "d"].slice(0, 2 + next(3))
    const rows = Array.from({ length: 2 + next(9) }, () => columns.map(() => next(4) === 0 ? 40 + next(160) : 1 + next(20)))
    const input: Inputs.Input = { name: "hunt", columns, width, cards: rows.map((ms, index) => ({ id: `c${index}`, ms })) }
    const one = 1 - forecast("capacity", input).makespan / forecast("today", input).makespan
    saved.push(one)
    if (one < worst.saved) worst = { saved: one, width, rows }
  }
  return { boards, slowerThanToday: saved.filter((one) => one < -1e-9).length, median: round(quantile(saved, 0.5)), worst: { ...worst, saved: round(worst.saved) } }
}

// Forecasts of one recorded run from the other four, card by card: how long it
// takes under capacity, and how much of today's time capacity saves.
const draws = 500
const forecasts = () => runs.flatMap((target) =>
  [4, 8].map((width) => {
    const input = Inputs.agents(target, width)
    const capacity = replayer("capacity", input), today = replayer("today", input)
    const others = runs.filter((run) => run !== target).map((run) => Inputs.recorded.agents.runs[run]!)
    const next = seeded(9)
    const played = Array.from({ length: draws }, () => {
      const rows = input.cards.map((_, index) => [others[next(others.length)]![index]!])
      const makespan = capacity(rows)
      return { makespan, saved: 1 - makespan / today(rows) }
    })
    const rows = input.cards.map((card) => card.ms)
    const actual = { makespan: capacity(rows), saved: 1 - capacity(rows) / today(rows) }
    const band = (pick: "makespan" | "saved") => {
      const [p10, p50, p90] = [0.1, 0.5, 0.9].map((at) => round(quantile(played.map((one) => one[pick]), at))) as [number, number, number]
      return { p10, p50, p90, actual: round(actual[pick]), inside: actual[pick] >= p10 && actual[pick] <= p90 }
    }
    return { target, width, makespan: band("makespan"), saved: band("saved") }
  })
)

const parts: Readonly<Record<string, () => unknown>> = { fixed, shuffled, ranked, hunt, forecasts }
const [part, output] = process.argv.slice(2) as [string, string]
if (parts[part] === undefined) throw new Error(`Unknown part "${part}". Known: ${Object.keys(parts).join(", ")}`)
const result = parts[part]()
writeFileSync(output, `${JSON.stringify(result)}\n`)
for (const row of Array.isArray(result) ? result : [result]) console.log(JSON.stringify(row))
