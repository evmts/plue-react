/**
 * One timed round: every arm once, on fresh SQLite files, in an order that
 * rotates with the round. Appends one JSON line per arm.
 *
 *   node bench/measure.ts <input> <round> <scratch directory> <output.jsonl> [arm ...]
 */
import { appendFileSync, mkdirSync, statSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { type Arm, arms, measure, memory, sqlite } from "./harness.ts"
import * as Inputs from "./inputs.ts"

const inputs: Readonly<Record<string, Inputs.Input>> = {
  agents: Inputs.agents("r95", 4),
  board: Inputs.agentBoard(4),
  targets: Inputs.targets(5, 20),
  equal: Inputs.equal(4),
  small: { ...Inputs.agents("r97", 4), name: "agents r97, first 4", cards: Inputs.agents("r97", 4).cards.slice(0, 4) },
  empty64: Inputs.empty(64, 4),
  empty256: Inputs.empty(256, 4)
}

const [name, round, scratch, output, ...chosen] = process.argv.slice(2) as [string, string, string, string, ...Array<Arm>]
const timed = chosen.length > 0 ? chosen : arms
const input = inputs[name]
if (input === undefined) throw new Error(`Unknown input "${name}". Known: ${Object.keys(inputs).join(", ")}`)

const directory = `${scratch}/${name}-${round}-${process.pid}`
mkdirSync(directory, { recursive: true })

// Load and compile every code path before the clock matters.
const warm: Inputs.Input = { name: "warm", columns: input.columns, cards: input.cards.slice(0, 6).map((card) => ({ ...card, ms: card.ms.map(() => 1) })), width: 2 }
for (const arm of timed) {
  await measure(arm, warm, memory)
  await measure(arm, warm, sqlite(`${directory}/warm-${arm}.db`))
}

const turn = Number(round) % timed.length
const order: ReadonlyArray<Arm> = [...timed.slice(turn), ...timed.slice(0, turn)]
let reference: unknown
for (const arm of order) {
  const { ended: _, value, ...seen } = await measure(arm, input, sqlite(`${directory}/${arm}.db`))
  reference ??= value
  if (!isDeepStrictEqual(value, reference)) throw new Error(`${arm} settled with a different record`)
  if (seen.peak > input.width) throw new Error(`${arm} ran ${seen.peak} calls at once, over ${input.width}`)
  const databaseBytes = statSync(`${directory}/${arm}.db`).size
  const row = { input: name, arm, round: Number(round), width: input.width, members: input.cards.length, ...seen, databaseBytes }
  appendFileSync(output, `${JSON.stringify(row)}\n`)
  console.log(JSON.stringify(row))
}
