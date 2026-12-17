import { expect, it } from "vitest"
import { baselineActivity } from "../../src/replay/Activity.ts"
import fixture from "../fixtures/lifecycle.ts"

type Event =
  | readonly ["at", number, "setup" | "cleanup" | number, number]
  | readonly ["settle", number]
  | readonly ["end"]
  | readonly ["begin", number]

// Decode one Activity.view. Only the Lean side calculates which job wins,
// how long it has run, or which counter to increment on settlement.
const line = (offset: number) => {
  const [total, finished, blocked, active, job, step, seconds] = fixture.activity.slice(offset, offset + 7)
  if (total === 0) return ""
  const waiting = blocked === 0 ? "" : ` · ${blocked} blocked`
  const counts = `${finished}/${total} jobs finished${waiting} · ${active} active`
  if (job === 0) return counts
  const action = step === 0 ? "setup" : step === 1 ? "cleanup" : `step ${step! - 2}`
  return `${counts} · job ${job! - 1} ${action} for ${seconds}s`
}

it("matches Lean on parallel steps, settlement, reset and end of the baseline pass", () => {
  let offset = 0
  const check = (events: ReadonlyArray<Event>, now: number) => {
    const activity = baselineActivity()
    activity.begin(4)
    for (const event of events) {
      switch (event[0]) {
        case "at":
          activity.at(event[1], event[2], event[3])
          break
        case "settle":
          activity.settle(event[1])
          break
        case "begin":
          activity.begin(event[1])
          break
        case "end":
          activity.end()
          break
      }
    }
    expect(activity.line(now), JSON.stringify({ events, now })).toBe(line(offset))
    offset += 7
  }

  // All triples include an in-place step change that ties a peer, repeated
  // settlements, and re-entry after a job has left the active set.
  const events: ReadonlyArray<Event> = [
    ["at", 2, "setup", 1000],
    ["at", 1, "cleanup", 2000],
    ["at", 2, 7, 2000],
    ["settle", 1],
    ["settle", 2]
  ]
  for (const a of events) for (const b of events) for (const c of events) check([a, b, c], 2999)

  const dirty: ReadonlyArray<Event> = [
    ["at", 2, "setup", 1000],
    ["settle", 2],
    ["settle", 3],
    ["at", 1, "cleanup", 2000]
  ]
  const tails: ReadonlyArray<ReadonlyArray<Event>> = [
    [],
    [["end"]],
    [["begin", 2]],
    [["begin", 0]],
    [["end"], ["begin", 1], ["at", 1, 1, 3000]]
  ]
  for (const tail of tails) for (const now of [0, 3000, 15999]) check([...dirty, ...tail], now)
  expect(offset).toBe(fixture.activity.length)
})
