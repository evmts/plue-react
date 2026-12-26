/**
 * An approval that went stale, and what the reviewer is told.
 *
 * `node demo/review.ts [database file]` plans one agent flow four times, the
 * way `smthrs flow plan` does, and records each plan through the drop-in
 * `PlanStore`. It then asks the questions a reviewer has.
 */
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as PlanDiff from "@smthrs/plan/PlanDiff"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Fixtures from "../bench/Fixtures.ts"
import * as PlanHistory from "../src/PlanHistory.ts"
import { layerAt } from "../test/Harness.ts"

const filename = process.argv[2] ?? ":memory:"
const flow = "coding/Sweep"
const issues = 40

const short = (id: string) => id.replace("root.flow.", "").replace(/(andThen\.)+then\.all\./, "")
const first = (items: ReadonlyArray<string>, separator: string) =>
  items.slice(0, 3).join(separator) + (items.length > 3 ? `${separator}and ${items.length - 3} more` : "")
const some = (label: string, ids: ReadonlyArray<string>) =>
  ids.length === 0 ? [] : [`  ${label.padEnd(10)}${String(ids.length).padStart(4)}  ${first(ids, ", ")}`]

const describe = (comparison: PlanHistory.Comparison) => [
  ...some("added", comparison.added.map(short)),
  ...some("removed", comparison.removed.map(short)),
  ...some("edited", comparison.edited.map((step) => `${short(step.id)} (${first(step.changed!, " ")})`)),
  ...some("adjusted", comparison.adjusted.map((step) => `${short(step.id)} (${step.changed.join(" ")})`)),
  ...some("moved", comparison.moved.map((step) => `${step.from.replace("root.flow.", "")} -> ${step.id.replace("root.flow.", "")}`)),
  ...some("reissued", comparison.reissued.map((step) => short(step.id))),
  ...some("cascaded", comparison.cascaded.map((step) => short(step.id))),
  `  ${"unchanged".padEnd(10)}${String(comparison.unchanged).padStart(4)}`,
  `  checked ${comparison.read.objects} objects, ${(comparison.read.bytes / 1024).toFixed(0)} KB`
].join("\n")

const program = Effect.gen(function*() {
  const store = yield* PlanStore.PlanStore
  const history = yield* PlanHistory.PlanHistory
  const editFix = new Map([[7, " Keep the public API as it is."]])
  const plans = yield* Effect.all([
    Fixtures.compile("monday", { issues }),
    Fixtures.compile("tuesday", { issues, editFix }),
    Fixtures.compile("wednesday", { issues, editFix, announce: true }),
    Fixtures.compile("thursday", { issues, editFix, announce: true, priority: 9 })
  ])
  for (const [day, plan] of plans.entries()) yield* store.record(plan, Date.UTC(2026, 0, 5 + day))

  console.log(`$ plan log ${flow}`)
  const versions = yield* history.versions(flow)
  for (const version of versions) {
    console.log(`  #${version.seq} ${version.planId.padEnd(10)} ${version.nodes} steps  ${version.digest.slice(0, 13)}  ${version.receipt.slice(0, 17)}`)
  }

  const [thursday, wednesday, tuesday, monday] = versions
  for (const [from, to] of [[monday, tuesday], [tuesday, wednesday], [wednesday, thursday]]) {
    console.log(`\n$ plan diff ${from!.planId} ${to!.planId}`)
    console.log(describe(yield* history.compare(from!.receipt, to!.receipt)))
    const before = plans.find((plan) => plan.planId === from!.planId)!
    const shipped = PlanDiff.diff(before, plans.find((plan) => plan.planId === to!.planId)!)
    console.log(`  (PlanDiff: ${shipped.added.length} added, ${shipped.removed.length} removed, ${shipped.rekeyed.length} rekeyed)`)
  }

  const step = "root.flow.andThen.andThen.then.all.ISSUE-00007.andThen.then"
  console.log(`\n$ plan blame ${short(step)}`)
  for (const change of (yield* history.trace(flow, step)).changes) {
    console.log(`  #${change.version.seq} ${change.version.planId.padEnd(10)} ${change.kind.padEnd(10)} ${change.changed.join(" ")}`)
  }
})

await Effect.runPromise(
  program.pipe(
    Effect.provide(PlanHistory.layerRecording.pipe(Layer.provideMerge(layerAt(filename)))),
    Effect.scoped
  )
)
