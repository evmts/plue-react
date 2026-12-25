/**
 * One person edits one of eight packages. What reruns, and does the run say why?
 *
 *   node demo/demo.ts
 */

import * as Effect from "effect/Effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Workload from "../bench/Workload.ts"

const packages: ReadonlyArray<Workload.Package> = [
  "cli",
  "engine",
  "flow",
  "journal",
  "keys",
  "plan",
  "sandbox",
  "step-cache"
]
  .map((name, index) => ({ path: name, owner: `team-${index % 3}`, diff: `+ change ${index}` }))
const edited = packages.map((each) => each.path === "keys" ? { ...each, diff: "+ a second look" } : each)

const program = Effect.gen(function*() {
  for (const arm of ["today", "observed"] as const) {
    const directory = mkdtempSync(join(tmpdir(), `port-4408-${arm}-`))
    const { reviewPackages } = yield* Workload.open({ arm, directory })
    console.log(arm === "today" ? "\nTODAY: the key is the whole input" : "\nOBSERVED: the key is what the step read")
    for (const [name, input] of [["first run", packages], ["same input", packages], ["edit keys", edited]] as const) {
      const { output, ran, receipts } = yield* reviewPackages(input)
      const right = output === Workload.fresh.packages(input) ? "right answer" : "WRONG ANSWER"
      console.log(`  ${name.padEnd(11)} ran ${ran.length} of 9, ${right}`)
      for (const { changed, outcome, site } of receipts) {
        if (changed !== undefined && outcome === "ran") {
          console.log(`              ${site} ran because ${changed.join(", ")} changed`)
        }
      }
    }
  }
})

await Effect.runPromise(Effect.scoped(program) as Effect.Effect<void>)
