/**
 * The same board, on a real engine, drawn as it ran.
 *
 *   node demo.ts [cards] [width]
 *
 * Each card is one recorded benchmark instance; each letter is the column
 * working on it. One recorded agent second takes two milliseconds here. The
 * members sleep: no model is called.
 */
import * as Effect from "effect/Effect"
import * as Logger from "effect/Logger"
import { type Arm, declare, type Event, memory, observe, wire } from "./bench/harness.ts"
import { agentBoard } from "./bench/inputs.ts"

const [count, width] = [process.argv[2] ?? "12", process.argv[3] ?? "3"].map(Number) as [number, number]
const speed = 2
const whole = agentBoard(width)
const input = { ...whole, cards: whole.cards.slice(0, count).map((card) => ({ ...card, ms: card.ms.map((ms) => ms * speed) })) }

const run = async (arm: Arm) => {
  const flow = declare(arm, input)
  const events: Array<Event> = []
  const began = await Effect.runPromise(
    Effect.gen(function*() {
      const at = performance.now()
      yield* flow.execute({ input: null }, { executionId: arm })
      return at
    }).pipe(Effect.provide(wire(arm, flow, input.columns, memory, events)), Effect.scoped, Effect.provide(Logger.layer([]))) as Effect.Effect<number>
  )
  return events.map((event) => ({ ...event, at: (event.at - began) / speed }))
}

const minutes = (seconds: number) => `${Math.floor(seconds / 60)}m${String(Math.round(seconds % 60)).padStart(2, "0")}s`

const draw = (title: string, events: ReadonlyArray<Event>, span: number) => {
  const cells = 72
  const at = (time: number) => Math.min(cells - 1, Math.floor(time / span * cells))
  console.log(`\n${title}`)
  for (const card of input.cards) {
    const row = Array.from({ length: cells }, () => "·")
    for (const column of input.columns) {
      const mine = events.filter((event) => event.card === card.id && event.column === column)
      for (let cell = at(mine[0]!.at); cell <= at(mine[1]!.at); cell += 1) row[cell] = column[0]!
    }
    console.log(`${card.id.padStart(4)} ${row.join("")}`)
  }
  const { firstFinished, openPeak, peak } = observe(events, input.columns)
  console.log(`     first card done ${minutes(firstFinished!)}, board done ${minutes(events.at(-1)!.at)}, at most ${peak} calls at once, ${openPeak} cards open at once`)
}

await run("today") // Loads the engine, so neither drawing pays for it.
const today = await run("today")
const capacity = await run("capacity")
const span = Math.max(today.at(-1)!.at, capacity.at(-1)!.at)
console.log(`${input.cards.length} cards, ${input.columns.map((name) => `${name[0]} = ${name}`).join(", ")}, width ${width}`)
draw("Kanban.make today: a column starts when the last card has left the one before it", today, span)
draw("The same cards bounded by capacity: a card moves on as soon as it can", capacity, span)
