/** Prints what each design answers for every scenario, on identical input. */
import { describe, open } from "../src/approvals.ts"
import { Effect, platform, registryModules } from "../src/base.ts"
import { project, write } from "../test/project.ts"
import { scenarios } from "../test/scenarios.ts"

const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(platform)))
const flows = ["nightly", "report"]
const totals = {}
const rows = []
for (const { after, before, changed, kind, name, nested } of scenarios) {
  const row = {
    name: `${kind === "adverse" ? "* " : ""}${name}`,
    should: flows.map((flow) => (changed.includes(flow) ? "refuse" : "stand")).join(", ")
  }
  for (const policy of ["today", "project", "flow"]) {
    const { root, top } = await project(registryModules, before, nested)
    const opened = await run(open({ root, policy }))
    const approved = []
    for (const flow of flows) approved.push(await run(opened.approve(flow)))
    // A person also edits the live helper. The approved source must still run.
    await write(root, { ".smithers/flows/nightly/helper.ts": "export const priority: number = 9\n" })
    await write(top, after)
    const total = (totals[policy] ??= { right: 0, falseRefusals: 0, missedChanges: 0, wrongSource: 0 })
    const answers = []
    for (const digest of approved) {
      const answer = await run(opened.resume(digest))
      const stands = answer._tag === "Resumed"
      const should = !changed.includes(answer.flow)
      if (stands && answer.priority !== 7) total.wrongSource++
      if (stands === should) total.right++
      else if (stands) total.missedChanges++
      else total.falseRefusals++
      answers.push(`${stands ? "stand" : "refuse"}${stands === should ? "" : stands ? " MISSED" : " FALSE"}`)
      if (policy === "flow" && !stands) row.reason = answer.changes.map(describe).join("; ") || answer.message
    }
    row[policy] = answers.join(", ")
  }
  rows.push(row)
}
for (const { flow, name, project: scoped, reason, should, today } of rows) {
  console.log(
    `${name}\n    truth ${should}\n    today ${today}\n    project ${scoped}\n    flow ${flow}${reason === undefined ? "" : `\n    says: ${reason}`}`
  )
}
console.table(totals)
