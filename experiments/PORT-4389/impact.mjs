/**
 * Before merging a dependency update: which approvals would it end, and why?
 *
 *   node impact.mjs <project directory> <the update's lockfile>
 */
import { readFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { describe, open } from "./src/approvals.ts"
import { Effect, platform } from "./src/base.ts"

const [root, lockfile] = process.argv.slice(2).map((path) => resolve(path))
const name = basename(lockfile).endsWith(".json") ? "package-lock.json" : "pnpm-lock.yaml"
for (const [label, host] of [
  ["the host CLI included", undefined],
  ["the host CLI counted separately", []]
]) {
  const listed = await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* open({ root, policy: "flow", host })
      return yield* project.impact(name, readFileSync(lockfile))
    }).pipe(Effect.provide(platform))
  )
  const affected = listed.filter((flow) => flow.affected)
  console.log(`\nWith ${label}, ${listed.length - affected.length} of ${listed.length} approvals stay valid.`)
  const reasons = Map.groupBy(
    affected.filter(({ whole }) => whole !== undefined),
    ({ whole }) => whole
  )
  for (const [reason, { length }] of reasons) console.log(`  ${length} end at any lockfile change: ${reason}`)
  const explained = affected.filter(({ changes }) => changes.length > 0)
  for (const { changes, name } of explained.slice(0, 8)) {
    const more = changes.length > 2 ? `; and ${changes.length - 2} more` : ""
    console.log(`  ${name}: ${changes.slice(0, 2).map(describe).join("; ")}${more}`)
  }
  if (explained.length > 8) console.log(`  and ${explained.length - 8} more`)
}
