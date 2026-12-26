/**
 * What a deploy costs the runs it lands on, and what being able to survive
 * one costs every run.
 *
 *   EXPERIMENT_TMP=<dir> node --no-warnings bench/bench.ts [fleet|overhead|plan]
 */

import { Action, Flow, HumanTask } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import * as Host from "../test/Host.ts"
import { file } from "../test/Trial.ts"

const load = () => readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ")
const cap = (key: unknown, body: (...args: Array<any>) => any) => Node.capture({ key: JSON.stringify(key) }, body)
const then = (first: any, ...rest: Array<any>): any => rest.reduce((all, next) => all.pipe(Node.andThen(next)), first)
const gate = (name: string) => HumanTask.action.call({ name, kind: "confirm", prompt: "Go on?" })
const step = (name: string, tier?: "irreversible"): any =>
  Action.make(name, { payload: { x: Schema.String }, success: Schema.String, ...(tier === undefined ? {} : { tier }) })
const flowOf = (tag: string, key: unknown, body: (payload: any) => any): Host.AnyFlow =>
  Flow.make(tag, { payload: { id: Schema.String }, success: Schema.Json, body: cap(key, body) as never }) as never
const serve = (actions: ReadonlyArray<any>, world: Array<string>): Host.Implementations =>
  Layer.mergeAll(
    Layer.empty as never,
    ...actions.map((action) =>
      action.toLayer(({ x }: { x: string }) =>
        Effect.sync(() => (world.push(`${action.name} ${x}`), `${action.name}:${x}`))
      )
    )
  ) as never

// ---------------------------------------------------------------- the fleet

const [lookup, score, charge, invoice, provision, mail, fraud] = [
  step("lookup"),
  step("score"),
  step("charge", "irreversible"),
  step("invoice", "irreversible"),
  step("provision", "irreversible"),
  step("mail", "irreversible"),
  step("fraud")
]
const all = [lookup, score, charge, invoice, provision, mail, fraud]
/** Where v2 adds its step. Which addresses move, and so what the unguarded path repeats, depends on it. */
const edits = ["first", "middle"] as const
const order = (version: "v1" | "v2", edit: typeof edits[number]) =>
  flowOf("shop/Order", [version, edit], ({ id }) =>
    then(
      ...(version === "v2" && edit === "first" ? [fraud.call({ x: id })] : []) as [any],
      lookup.call({ x: id }),
      score.call({ x: id }),
      charge.call({ x: id }),
      gate("contract"),
      ...(version === "v2" && edit === "middle" ? [fraud.call({ x: id })] : []),
      invoice.call({ x: id }),
      gate("payment"),
      provision.call({ x: id }),
      gate("handover"),
      mail.call({ x: `${id} ${version}` })
    ))
const gates = ["contract", "payment", "handover"] as const

const runs = Number(process.env["RUNS"] ?? 60)

/** Runs of v1, a third parked at each gate, then a deploy of v2 handled one way. */
const strategies = ["today", "today, then start over", "keep v1 beside v2", "today, another host", "upgrade"] as const
const fleet = async (strategy: typeof strategies[number], edit: typeof edits[number]) => {
  const world: Array<string> = []
  const database = file()
  let answers = 0
  const candidate = strategy === "upgrade"
  const build = (version: "v1" | "v2", release: number): Host.Build => ({
    flow: order(version, edit),
    implementations: serve(all, world),
    policy: candidate ? { release } : undefined
  })
  const ids = Array.from({ length: runs }, (_, index) => `o${index}`)
  const answered = new Map<string, number>()
  const answer = async (host: Host.Host, id: string, from: number, to: number) => {
    let settled: Host.Settled | undefined
    for (let at = from; at < to; at++) {
      settled = await host.approve(id, gates[at])
      answers++
      if (settled.status === "failed") break
    }
    return settled
  }
  const first = Host.open(database, build("v1", 1), "host-1")
  for (const [index, id] of ids.entries()) {
    await first.start(id, { id })
    await answer(first, id, 0, index % 3)
    answered.set(id, index % 3)
  }
  await first.close()
  const callsBefore = world.length

  const second = Host.open(
    database,
    build(strategy === "keep v1 beside v2" ? "v1" : "v2", 2),
    strategy === "today, another host" ? "host-2" : "host-1"
  )
  let [completed, changed] = [0, 0]
  for (const id of ids) {
    let settled = await answer(second, id, answered.get(id)!, 3)
    if (settled?.status === "failed" && strategy === "today, then start over") {
      await second.start(`${id}-again`, { id })
      settled = await answer(second, `${id}-again`, 0, 3)
    }
    if (settled?.status === "completed") completed++
    if (String(settled?.value).endsWith("v2")) changed++
  }
  await second.close()

  const counts = new Map<string, number>()
  for (const made of world) counts.set(made, (counts.get(made) ?? 0) + 1)
  const repeats = (match: RegExp) =>
    [...counts].reduce((sum, [made, count]) => match.test(made) ? sum + count - 1 : sum, 0)
  return {
    strategy,
    finished: `${completed}/${runs}`,
    "on the change": `${changed}/${runs}`,
    "effects repeated": repeats(/^(charge|invoice|provision|mail) /),
    "reads repeated": repeats(/^(lookup|score) /),
    "approvals asked again": Math.max(0, answers - runs * 3),
    "calls after deploy": world.length - callsBefore
  }
}

// ------------------------------------------------------------- the overhead

const chain = (length: number, prefix: ReadonlyArray<string> = []) => {
  const actions = [step("work/even"), step("work/odd", "irreversible")]
  const flow = flowOf("bench/Chain", [length, prefix], () =>
    then(
      ...prefix.map((x) => actions[0].call({ x })) as [any],
      ...Array.from({ length }, (_, index) => actions[index % 2].call({ x: String(index) })),
      gate("approve")
    ))
  return { flow, actions }
}

const journal = (database: string) => {
  const sqlite = new DatabaseSync(database, { readOnly: true })
  const row = sqlite.prepare(
    "select count(*) events, sum(length(payload_json)) bytes from flows_journal_events where run_id like '%r%'"
  ).get() as { events: number; bytes: number }
  sqlite.close()
  return { events: Number(row.events), bytes: Number(row.bytes) }
}

const median = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
const spread = (values: ReadonlyArray<number>) => `${Math.min(...values).toFixed(0)}-${Math.max(...values).toFixed(0)}`

const overhead = async (length: number, repeats: number) => {
  const times = { today: [] as Array<number>, upgrade: [] as Array<number> }
  const size: Record<string, { events: number; bytes: number }> = {}
  for (let repeat = -1; repeat < repeats; repeat++) {
    const modes = repeat % 2 === 0 ? ["today", "upgrade"] as const : ["upgrade", "today"] as const
    for (const mode of modes) {
      const { actions, flow } = chain(length)
      const database = file()
      const host = Host.open(database, {
        flow,
        implementations: serve(actions, []),
        policy: mode === "upgrade" ? { release: 1 } : undefined
      })
      // The first run of a host pays for loading; the second is the one timed.
      await host.start("w", { id: "w" })
      const began = process.cpuUsage()
      const parked = await host.start("r", { id: "r" })
      const used = process.cpuUsage(began)
      await host.close()
      if (parked.status !== "suspended") throw new Error(`${mode}, ${length} steps: ${parked.status} ${parked.message}`)
      if (repeat >= 0) times[mode].push((used.user + used.system) / 1000)
      size[mode] = journal(database)
    }
  }
  const [today, upgrade] = [size["today"]!, size["upgrade"]!]
  return {
    steps: length,
    "events per step": `${(today.events / length).toFixed(1)} -> ${(upgrade.events / length).toFixed(1)}`,
    "journal bytes per step": `${(today.bytes / length).toFixed(0)} -> ${(upgrade.bytes / length).toFixed(0)}`,
    "CPU ms, median": `${median(times.today).toFixed(0)} -> ${median(times.upgrade).toFixed(0)}`,
    "CPU ms, range": `${spread(times.today)} -> ${spread(times.upgrade)}`,
    repeats
  }
}

// ------------------------------------------------------------- the planning

const planning = async (length: number, repeats: number) => {
  const [before, after] = [chain(length), chain(length, ["new"])]
  const world: Array<string> = []
  const database = file()
  const first = Host.open(database, {
    flow: before.flow,
    implementations: serve(before.actions, world),
    policy: { release: 1 }
  })
  const parked = await first.start("r", { id: "r" })
  await first.close()
  if (parked.status !== "suspended") throw new Error(`${length} steps: ${parked.status} ${parked.message}`)
  const second = Host.open(database, {
    flow: after.flow,
    implementations: serve(after.actions, world),
    policy: { release: 2 }
  })
  const times: Array<number> = []
  await second.preview("r")
  let preview = await second.preview("r")
  for (let repeat = 0; repeat < repeats; repeat++) {
    const began = process.cpuUsage()
    preview = await second.preview("r")
    const used = process.cpuUsage(began)
    times.push((used.user + used.system) / 1000)
  }
  const made = world.length
  const settled = await second.approve("r")
  await second.close()
  return {
    steps: length,
    verdict: preview.verdict,
    kept: preview.steps.filter((planned) => planned.outcome === "kept").length,
    "preview CPU ms, median": median(times).toFixed(0),
    range: spread(times),
    "calls after deploy": world.length - made,
    finished: settled.status
  }
}

const only = process.argv[2]
if (only === undefined || only === "fleet") {
  for (const edit of edits) {
    const rows = []
    for (const strategy of strategies) rows.push(await fleet(strategy, edit))
    console.log(
      `\n${runs} runs of v1, a third parked at each of three approvals; v2 changes the last step and adds one ${
        edit === "first" ? "in front" : "in the middle"
      }`
    )
    console.table(rows)
  }
}
if (only === undefined || only === "overhead") {
  const rows = []
  for (const length of [10, 40, 120]) rows.push(await overhead(length, 7))
  console.log(`\nA run no deploy touches, published interpreter -> Upgrade (interleaved, load ${load()})`)
  console.table(rows)
}
if (only === undefined || only === "plan") {
  const rows = []
  for (const length of [10, 40, 120]) rows.push(await planning(length, 7))
  console.log(`\nPlanning an upgrade of a run with every step done and one added in front (load ${load()})`)
  console.table(rows)
}
