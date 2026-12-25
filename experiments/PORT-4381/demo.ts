/** One short session against today's catalog and against the live one: node --import ./hooks.mjs demo.ts */
import * as path from "node:path"
import * as Live from "./arms/live.ts"
import * as Original from "./arms/original.ts"
import { call, list } from "./bench/client.ts"
import { flowSource, helperSource, replace, temporary, write } from "./bench/trees.ts"

const root = path.join(temporary(), "flows")
write(root, "review/helper.ts", helperSource("h1"))
write(root, "review/flow.ts", flowSource({ says: "v1", helper: "./helper.ts" }))
const arms = { today: await Original.open({ root }), live: await Live.open({ root }) }

const show = async (title: string, name: string, input: object) => {
  console.log(`\n${title}`)
  for (const [arm, served] of Object.entries(arms)) {
    const reply = await call(served, name, input)
    const text = reply.ok ? reply.text : `${reply.text}: ${reply.message.split("\n")[0]!.replaceAll(root, "flows")}`
    console.log(`  ${arm.padEnd(6)} ${text}`)
  }
}

await show("The agent calls review.", "review", { number: 1 })
replace(root, "review/flow.ts", flowSource({ says: "v2", helper: "./helper.ts", fields: "title: Schema.String" }))
await show("It adds a title field, and calls review with one.", "review", { number: 1, title: "t" })
await show("It calls review the old way.", "review", { number: 1 })
replace(root, "review/helper.ts", helperSource("h2"))
await show("It edits a helper review imports.", "review", { number: 1, title: "t" })
write(root, "review/helper.ts", "export const helper = \n")
await show("Its next save is cut short.", "review", { number: 1, title: "t" })
write(root, "review/helper.ts", helperSource("h3"))
write(root, "triage/flow.ts", flowSource({ says: "triage v1" }))
await show("It repairs the helper and writes a second flow.", "triage", { number: 1 })
console.log("\nWhat each lists now")
for (const [arm, served] of Object.entries(arms)) console.log(`  ${arm.padEnd(6)}`, Object.fromEntries(await list(served)))
await arms.today.close()
process.exit(0)
