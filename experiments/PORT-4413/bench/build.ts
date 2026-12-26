/**
 * Builds the benchmark databases once: `node bench/build.ts <dir> <issues> [versions]`.
 *
 * - `pairs.db`: one base plan and one revision of each kind.
 * - `versions.db`: a flow whose every version edits one more issue.
 *
 * Every plan goes to both stores in the same database, so all approaches read
 * the same plans from the same file. Each store also gets a database of its
 * own, to weigh what one more plan costs on disk. The shipped `PlanStore.get`
 * verifies every plan it reads in `measure.ts`, so nothing here is taken on
 * trust.
 */
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import type * as Plan from "@smthrs/plan/Plan"
import * as Effect from "effect/Effect"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as SqlClient from "effect/sql/SqlClient"
import { mkdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as PlanHistory from "../src/PlanHistory.ts"
import { layerAt } from "../test/Harness.ts"
import * as Fixtures from "./Fixtures.ts"

const [directory, issuesText, versionsText = "0"] = process.argv.slice(2) as [string, string, string?]
const issues = Number(issuesText)
const versions = Number(versionsText)
mkdirSync(directory, { recursive: true })

const recordShipped = (plan: Plan.Plan, at: number) =>
  Effect.flatMap(PlanStore.PlanStore, (store) => store.record(plan, at))
const recordHistory = (plan: Plan.Plan, at: number) =>
  Effect.flatMap(PlanHistory.PlanHistory, (history) => history.record(plan, at))

const open = (name: string) => {
  const filename = join(directory, name)
  const runtime = ManagedRuntime.make(layerAt(filename))
  return {
    run: runtime.runPromise,
    /** The file's size once everything is out of the write-ahead log. */
    bytes: async () => {
      await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA wal_checkpoint(TRUNCATE)`))
      return statSync(filename).size
    },
    close: () => runtime.dispose()
  }
}

/** Records a series into a shared file and into one file a store, noting each file's growth. */
const series = async (name: string, plans: AsyncIterable<readonly [string, Plan.Plan]>) => {
  const [both, shipped, history] = [open(`${name}.db`), open(`${name}-shipped.db`), open(`${name}-history.db`)]
  const empty = { shipped: await shipped.bytes(), history: await history.bytes() }
  let last = empty
  const growth: Array<{ plan: string; nodes: number; shipped: number; history: number; objects: number }> = []
  let at = 0
  for await (const [label, plan] of plans) {
    await both.run(Effect.andThen(recordShipped(plan, at), recordHistory(plan, at)))
    await shipped.run(recordShipped(plan, at))
    const { objects } = await history.run(recordHistory(plan, at))
    const now = { shipped: await shipped.bytes(), history: await history.bytes() }
    growth.push({
      plan: label,
      nodes: plan.nodes.length,
      shipped: now.shipped - last.shipped,
      history: now.history - last.history,
      objects
    })
    last = now
    at++
    console.log(name, JSON.stringify(growth.at(-1)))
  }
  await Promise.all([both.close(), shipped.close(), history.close()])
  return { empty, growth, total: { shipped: last.shipped - empty.shipped, history: last.history - empty.history } }
}

const crypto = ManagedRuntime.make(layerAt(":memory:"))

async function* revisions() {
  const drafts = Fixtures.drafts({ issues })
  yield ["base", await crypto.runPromise(Fixtures.compileDrafts("base", drafts))] as const
  for (const [name, options] of Object.entries(Fixtures.revisions(issues))) {
    // `again` plans the same graph under a new id. The others build theirs anew.
    const plan = name === "again" ? Fixtures.compileDrafts(name, drafts) : Fixtures.compile(name, options)
    yield [name, await crypto.runPromise(plan)] as const
  }
  if (issues <= 200) {
    for (const name of ["uncaptured-base", "uncaptured-again"]) {
      yield [name, await crypto.runPromise(Fixtures.compile(name, { issues, uncaptured: true }))] as const
    }
  }
}

async function* history() {
  const editFix = new Map<number, string>()
  for (let version = 0; version < versions; version++) {
    if (version > 0) editFix.set((version * 37) % issues, ` Revision ${version}.`)
    yield [`v${version}`, await crypto.runPromise(Fixtures.compile(`v${version}`, { issues, editFix }))] as const
  }
}

const report = {
  issues,
  pairs: await series("pairs", revisions()),
  ...(versions > 0 ? { versions: await series("versions", history()) } : {})
}
await crypto.dispose()
writeFileSync(join(directory, "storage.json"), JSON.stringify(report, null, 2) + "\n")
