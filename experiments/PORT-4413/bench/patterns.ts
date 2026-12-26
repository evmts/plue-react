/**
 * The same questions asked of flows this repository ships, in place of the
 * synthetic sweep: `node bench/patterns.ts <out.json>`.
 *
 * Each pattern is planned as its author would, planned again with nothing
 * changed, and planned after one change.
 */
import { Action, Flow, Graph } from "@smthrs/flow"
import * as Kanban from "@smthrs/patterns/Kanban"
import * as MapReduce from "@smthrs/patterns/MapReduce"
import * as ScanFixVerify from "@smthrs/patterns/ScanFixVerify"
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as Plan from "@smthrs/plan/Plan"
import * as PlanDiff from "@smthrs/plan/PlanDiff"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as SqlClient from "effect/sql/SqlClient"
import { strict as assert } from "node:assert"
import { writeFileSync } from "node:fs"
import * as PlanHistory from "../src/PlanHistory.ts"
import { asPlanDiff, layerAt } from "../test/Harness.ts"

/** A member is an action behind a flow, as a role is. `prompt` is what an author edits. */
const member = (name: string, prompt = "Do the work and report it.") => {
  const work = Action.make(`${name}/work`, {
    payload: { input: Schema.Unknown, prompt: Schema.String },
    success: Schema.Unknown
  })
  return Flow.make(name, {
    payload: { input: Schema.Unknown },
    success: Schema.Unknown,
    body: ({ input }) => work.call({ input, prompt })
  })
}

const items = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `card-${index}` }))
const repair = (maxRetries: number, prompt?: string) =>
  ScanFixVerify.make({
    scan: member("scan"),
    fix: member("fix"),
    verify: member("verify", prompt),
    maxRetries,
    maxIssues: 12,
    concurrency: 4
  })
const board = (cards: number, prompt?: string) =>
  Kanban.make({
    columns: [{ name: "build", flow: member("build") }, { name: "review", flow: member("review", prompt) }],
    items: items(cards),
    concurrency: 4
  })
const shards = (count: number, prompt?: string) => ({
  flow: MapReduce.make({ map: member("map"), reduce: member("reduce", prompt), concurrency: 8, onEmpty: "reduce" }),
  payload: { shards: items(count) }
})

const plain = (flow: unknown) => ({ flow, payload: { input: "main" } })
const edited = "Do the work, then list what you could not verify."
const cases: Record<string, Record<string, () => { readonly flow: unknown; readonly payload: unknown }>> = {
  "ScanFixVerify, 12 issues, 3 rounds": {
    "nothing changed": () => plain(repair(3)),
    "verifier prompt": () => plain(repair(3, edited)),
    "one more round": () => plain(repair(4))
  },
  "Kanban, 40 cards": {
    "nothing changed": () => plain(board(40)),
    "reviewer prompt": () => plain(board(40, edited)),
    "one more card": () => plain(board(41))
  },
  "MapReduce, 60 shards": {
    "nothing changed": () => shards(60),
    "reducer prompt": () => shards(60, edited),
    "one more shard": () => shards(61)
  }
}

const used = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const [size] = yield* sql<{ history: number; rows: number }>`
    SELECT (SELECT SUM(length(hash) + length(bytes)) FROM flows_plan_history_objects) AS history,
      (SELECT SUM(length(node_json)) FROM flows_plan_nodes) AS rows
  `
  return { history: Number(size!.history ?? 0), rows: Number(size!.rows ?? 0) }
})

const plan = (planId: string, build: () => { readonly flow: unknown; readonly payload: unknown }) =>
  Effect.suspend(() => {
    const { flow, payload } = build()
    return Plan.compile({ planId, flow: "patterns/case", nodes: Graph.drafts(Graph.build(flow as never, payload as never)) })
  })

const report = await Effect.runPromise(
  Effect.forEach(Object.entries(cases), ([name, revisions]) =>
    Effect.gen(function*() {
      const store = yield* PlanStore.PlanStore
      const history = yield* PlanHistory.PlanHistory
      const base = yield* plan("base", Object.values(revisions)[0]!)
      yield* store.record(base, 0)
      const from = yield* history.record(base, 0)
      const first = yield* used
      const rows = []
      for (const [change, build] of Object.entries(revisions)) {
        const next = yield* plan(change, build)
        const before = yield* used
        yield* store.record(next, 1)
        const to = yield* history.record(next, 1)
        const after = yield* used
        const compared = yield* history.compare(from.version.receipt, to.version.receipt, { explain: "all" })
        const shipped = PlanDiff.diff(base, next)
        assert.deepEqual(asPlanDiff(compared, next), shipped)
        rows.push({
          change,
          planDiff: { added: shipped.added.length, removed: shipped.removed.length, rekeyed: shipped.rekeyed.length },
          history: Object.fromEntries(
            (["edited", "reissued", "cascaded", "adjusted", "moved"] as const).map((kind) => [kind, compared[kind].length])
          ),
          bytes: { rows: after.rows - before.rows, history: after.history - before.history }
        })
      }
      return { name, nodes: base.nodes.length, first, rows }
    }).pipe(Effect.provide(layerAt(":memory:")), Effect.scoped))
)
writeFileSync(process.argv[2]!, JSON.stringify(report, null, 2) + "\n")
for (const { first, name, nodes, rows } of report) {
  console.log(`${name}: ${nodes} steps`, JSON.stringify(first))
  for (const row of rows) console.log(" ", JSON.stringify(row))
}
