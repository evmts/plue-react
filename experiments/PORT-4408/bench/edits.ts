/**
 * Which bodies run after one edit, and is the answer right? Three arms over
 * identical inputs on the real engine. Counts do not depend on machine load;
 * the wall times at the end do.
 *
 *   node bench/edits.ts            8 and 32 packages
 *   SIZES=0 node bench/edits.ts    only the checks and the wall times
 *   DELAY=2000 REPEATS=5           a body as slow as a short model call
 *   SIZES=128 node bench/edits.ts  several minutes, nearly all of it the engine
 */

import * as Effect from "effect/Effect"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Workload from "./Workload.ts"

const arms: ReadonlyArray<Workload.Arm> = ["today", "projected", "observed"]
const root = mkdtempSync(join(tmpdir(), "port-4408-edits-"))
const run = <A, E>(program: Effect.Effect<A, E, unknown>) =>
  Effect.runPromise(Effect.scoped(program) as Effect.Effect<A, E>)

const packages = (count: number): ReadonlyArray<Workload.Package> =>
  Array.from({ length: count }, (_, index) => ({
    path: `packages/p${String(index).padStart(3, "0")}`,
    owner: `team-${index % 5}`,
    diff: `+ line ${index} `.repeat(40)
  }))

const at = (
  all: ReadonlyArray<Workload.Package>,
  index: number,
  edit: Partial<Workload.Package> & { readonly note?: string }
) => all.map((each, position) => position === index ? { ...each, ...edit } : each)

const packageEdits: ReadonlyArray<
  readonly [string, (all: ReadonlyArray<Workload.Package>) => ReadonlyArray<Workload.Package>]
> = [
  ["nothing", (all) => all],
  ["one diff", (all) => at(all, 3, { diff: "+ edited" })],
  ["one owner", (all) => at(all, 4, { owner: "team-9" })],
  ["a member nobody reads", (all) => at(all, 5, { note: "seen" })],
  ["add a package", (all) => [...all, { path: "packages/new", owner: "team-1", diff: "+ new" }]],
  ["reorder", (all) => [...all.slice(1), all[0]!]],
  ["every diff", (all) => all.map((each) => ({ ...each, diff: `${each.diff}!` }))]
]

const change: Workload.Change = {
  title: "Retry",
  description: "Retries a lost lease",
  diff: "+ retry() ".repeat(40),
  license: "MIT",
  settings: { strict: true, locale: "en" }
}
const changeEdits: ReadonlyArray<readonly [string, Workload.Change]> = [
  ["title", { ...change, title: "Retries" }],
  ["description", { ...change, description: "Retries twice" }],
  ["settings.locale (nobody reads)", { ...change, settings: { strict: true, locale: "fr" } }],
  ["settings.strict", { ...change, settings: { strict: false, locale: "en" } }],
  ["diff", { ...change, diff: "+ other" }]
]

const row = (label: string, cells: ReadonlyArray<string>) =>
  console.log(label.padEnd(44), ...cells.map((cell) => cell.padStart(12)))
const verdict = (ran: Workload.Ran, right: boolean) => `${ran.ran.length}${right ? "" : " STALE"}`

for (const count of (process.env.SIZES ?? "8,32").split(",").map(Number).filter((size) => size > 0)) {
  row(`\n${count} packages, ${count + 1} steps`, arms)
  // Every edit is applied to the first input, so each starts from the same state.
  const table: Array<ReadonlyArray<string>> = []
  for (const arm of arms) {
    table.push(
      await run(Effect.gen(function*() {
        const { reviewPackages } = yield* Workload.open({ arm, directory: join(root, `${arm}-${count}`) })
        const all = packages(count)
        yield* reviewPackages(all)
        return yield* Effect.forEach(
          packageEdits,
          ([, edit]) =>
            Effect.map(
              reviewPackages(edit(all)),
              (ran) => verdict(ran, ran.output === Workload.fresh.packages(edit(all)))
            )
        )
      }))
    )
  }
  for (const [index, [name]] of packageEdits.entries()) row(name, table.map((column) => column[index]!))
}

const errorsOf = (ran: Workload.Ran) => JSON.stringify((ran.output as { readonly errors: unknown }).errors)

for (
  const [heading, check, edits] of [
    ["5 checks over one change", undefined, changeEdits],
    [
      "the same, title check also reads license",
      {
        version: "v2",
        body: (id: string, input: Workload.Change) =>
          id === "title" ? `title ${input.title} under ${input.license}` : Workload.bodies.check(id, input)
      },
      [["license", { ...change, license: "Apache-2.0" }]]
    ]
  ] as const
) {
  row(`\n${heading}`, arms)
  const columns: Array<ReadonlyArray<string>> = []
  for (const arm of arms) {
    columns.push(
      await run(Effect.gen(function*() {
        const { reviewChange } = yield* Workload.open({
          arm,
          directory: join(root, `${arm}-${check === undefined ? "checks" : "moved"}`),
          ...(check === undefined ? {} : { check })
        })
        yield* reviewChange(change)
        return yield* Effect.forEach(
          edits,
          ([, input]) =>
            Effect.map(
              reviewChange(input),
              (ran) => verdict(ran, errorsOf(ran) === JSON.stringify(Workload.fresh.change(input, check?.body)))
            )
        )
      }))
    )
  }
  for (const [index, [name]] of edits.entries()) row(name, columns.map((column) => column[index]!))
}

const repeats = Number(process.env.REPEATS ?? 7)
const delayMs = Number(process.env.DELAY ?? 250)
const times: Record<Workload.Arm, Array<number>> = { today: [], projected: [], observed: [] }
await run(Effect.gen(function*() {
  const all = packages(16)
  const flows = yield* Effect.forEach(
    arms,
    (arm) =>
      Effect.map(Workload.open({ arm, delayMs, directory: join(root, `${arm}-timed`) }), (open) => [arm, open] as const)
  )
  for (const [, { reviewPackages }] of flows) yield* reviewPackages(all)
  for (let repeat = 0; repeat <= repeats; repeat++) {
    // Rotate the order, and leave the first round out as warm-up.
    for (const [arm, { reviewPackages }] of [...flows.slice(repeat % 3), ...flows.slice(0, repeat % 3)]) {
      const started = performance.now()
      yield* reviewPackages(at(all, repeat, { diff: `+ edit ${repeat}` }))
      if (repeat > 0) times[arm].push(performance.now() - started)
    }
  }
}))
console.log(`\n16 packages, one diff edited, ${delayMs} ms per body, 4 at a time, ${repeats} repeats, interleaved`)
console.log("loadavg", readFileSync("/proc/loadavg", "utf8").trim())
for (const arm of arms) {
  const sorted = times[arm].sort((a, b) => a - b).map(Math.round)
  console.log(arm.padEnd(10), "median", `${sorted[repeats >> 1]} ms`, "range", `${sorted[0]} to ${sorted.at(-1)} ms`)
}
