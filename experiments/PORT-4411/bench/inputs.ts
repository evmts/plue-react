/** Inputs shared by every benchmark: recorded durations, and shapes built to hurt. */
import { readFileSync } from "node:fs"

interface Recorded {
  readonly agents: { readonly names: ReadonlyArray<string>; readonly runs: Readonly<Record<string, ReadonlyArray<number>>> }
  readonly targets: {
    readonly steps: ReadonlyArray<string>
    readonly packages: ReadonlyArray<string>
    readonly durations: ReadonlyArray<ReadonlyArray<number>>
    readonly tests: ReadonlyArray<number>
  }
}

export const recorded = JSON.parse(readFileSync(new URL("./recorded.json", import.meta.url), "utf8")) as Recorded

/** One card. `ms[i]` is how long column `i` works on it; `reject` names a column that turns it away. */
export interface Card {
  readonly id: string
  readonly ms: ReadonlyArray<number>
  readonly reject?: string
}

export interface Input {
  readonly name: string
  readonly columns: ReadonlyArray<string>
  readonly cards: ReadonlyArray<Card>
  readonly width: number
}

const run = (name: string) => recorded.agents.runs[name]!
const cards = (rows: ReadonlyArray<ReadonlyArray<number>>): ReadonlyArray<Card> =>
  rows.map((ms, index) => ({ id: `c${index}`, ms }))

/** 45 recorded agent runs, one call each. Milliseconds stand for recorded seconds. */
export const agents = (name: string, width: number): Input => ({
  name: `agents ${name}`,
  columns: ["work"],
  cards: cards(run(name).map((seconds) => [seconds])),
  width
})

/**
 * 45 cards through three columns. Every duration is a recorded agent run on
 * that card's benchmark instance. Reading the three runs as three columns of
 * one board is this experiment's choice.
 */
export const agentBoard = (width: number): Input => ({
  name: "agent board",
  columns: ["build", "review", "verify"],
  cards: cards(run("r95").map((seconds, index) => [seconds, run("r90n")[index]!, run("r97")[index]!])),
  width
})

/** Every recorded target of 62 packages, in package order: five steps, over and over. */
export const targets = (width: number, scale: number): Input => ({
  name: "ci targets",
  columns: ["run"],
  cards: cards(recorded.targets.durations.flat().map((ms) => [ms / scale])),
  width
})

/** The recorded `test` target of 64 packages. */
export const tests = (width: number, scale: number): Input => ({
  name: "ci tests",
  columns: ["run"],
  cards: cards(recorded.targets.tests.map((ms) => [ms / scale])),
  width
})

const fill = (count: number, ms: (index: number) => ReadonlyArray<number>) =>
  cards(Array.from({ length: count }, (_, index) => ms(index)))

/** Every call the same length: batches leave nothing on the table here. */
export const equal = (width: number): Input => ({ name: "equal calls", columns: ["work"], cards: fill(32, () => [100]), width })

/** Calls that do nothing: all that is left is what each approach costs. */
export const empty = (count: number, width: number): Input => ({
  name: "empty calls",
  columns: ["work"],
  cards: fill(count, () => [0]),
  width
})

/** The longest call is declared last, the worst order for starting work as declared. */
export const longestLast = (width: number): Input => ({
  name: "longest last",
  columns: ["work"],
  cards: fill(width * (width - 1) + 1, (index) => [index === width * (width - 1) ? width * 100 : 100]),
  width
})

/** Every `width`th call is slow, so dealing members out in turn stacks the slow ones in one lane. */
export const periodic = (width: number): Input => ({
  name: "periodic",
  columns: ["work"],
  cards: fill(width * 8, (index) => [index % width === width - 1 ? 400 : 40]),
  width
})
