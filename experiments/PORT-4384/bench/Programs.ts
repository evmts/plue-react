/** Runs each program live with the original package and as a change set, and compares what the services end up holding. */
import { programs } from "../cells/programs.js"
import type { World } from "../fakes/World.ts"
import { CannotRehearse } from "../src/Rehearsal.ts"
import { trial } from "./Trial.ts"

/** Everything the services hold, with each ticket's own number replaced by its title, so two runs can be compared. */
export const held = (world: World): string => {
  const names = new Map<string, string>()
  for (const { id, key, fields } of world.issues.values()) {
    names.set(id, `<id of ${fields.summary}>`)
    names.set(key, `<${fields.summary}>`)
    names.set(key.toLowerCase(), `<${fields.summary}>`)
    names.set(`#${key.split("-")[1]}`, `#<${fields.summary}>`)
  }
  for (const [id, { identifier, input }] of world.linear) {
    names.set(id, `<id of ${input.title}>`)
    names.set(identifier, `<${input.title}>`)
  }
  for (const entry of world.ledger) {
    if (entry.service === "telegram") names.set(`message ${entry.id}`, `message "${(entry.content as { text: string }).text}"`.replaceAll('"', "'"))
  }
  let text = JSON.stringify({
    issues: [...world.issues.values()].map(({ fields: { labels: _, ...fields }, key }) => ({ key, fields })).sort((a, b) => String(a.fields.summary) < String(b.fields.summary) ? -1 : 1),
    linear: [...world.linear.values()].map(({ identifier, input: { id: _, ...input } }) => ({ identifier, input })),
    row: world.rows.get("app1/tblMeetings/rec1")!.fields,
    card: world.cards.get("card-relaunch")!.idList,
    sent: world.ledger.filter((entry) => entry.kind === "send").map(({ content, service }) => ({ service, content })).sort((a, b) => a.service < b.service ? -1 : a.service > b.service ? 1 : 0)
  }).replaceAll(world.origin, "")
  for (const name of [...names.keys()].sort((a, b) => b.length - a.length)) text = text.replaceAll(name, names.get(name)!)
  return text
}

export interface Row {
  readonly name: string
  readonly expected: boolean
  readonly one: boolean
  readonly why: string
  readonly writes: number
  readonly askedLive: number
  /** Whether the change set left the services holding the same things as the live run. */
  readonly same: boolean | undefined
}

export const runPrograms = async (): Promise<ReadonlyArray<Row>> => {
  const rows: Array<Row> = []
  for (const { name, one, program } of programs) {
    const live = await trial("original", {}, { program })
    let why = ""
    let same: boolean | undefined
    let fits = true
    try {
      const settled = await trial("change set", {}, { program })
      same = held(settled.world) === held(live.world)
      if (!same) why = `${held(live.world)}\n${held(settled.world)}`
    } catch (error) {
      if (!(error instanceof CannotRehearse)) throw error
      fits = false
      why = error.message
    }
    rows.push({ name, expected: one, one: fits, why, writes: live.world.ledger.length, askedLive: live.asked, same })
  }
  return rows
}

