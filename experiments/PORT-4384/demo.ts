/** The same meeting follow-up, with the same lost answer, run live and then as a change set. Loopback fakes only. */
import { Effect } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { accounts, inspect, program, trial, waits } from "./bench/Trial.ts"
import { type Fault, World } from "./fakes/World.ts"
import { rehearse, settling } from "./src/Change.ts"
import { describe, digest } from "./src/ChangeSet.ts"
import { Reports } from "./src/Reports.ts"

const faults: ReadonlyArray<Fault> = [{ service: "jira-software", at: 3, kind: "lost-reply" }]
const title = (text: string) => console.log(`\n--- ${text} ${"-".repeat(Math.max(0, 74 - text.length))}\n`)

title("Today: the original connector package, live")
const live = await trial("original", { faults })
console.log(`The person was asked ${live.asked} times. ${live.outBeforeShown} changes were already out before the last question.`)
console.log(`The answer to the third ticket was lost, so the job stopped: ${live.end}.`)
for (const entry of live.world.ledger) console.log(`  out there: ${entry.service} ${JSON.stringify(entry.content)}`)
console.log(`The person must now find out by hand whether ticket 3 exists, then finish or clean up the rest.`)

title("Change set: the same program, rehearsed")
const world = await new World({ faults }).start()
const reports = await new Reports().start()
world.door = { url: reports.url, secret: reports.secret }
const host = { place: { origin: world.origin, reports: reports.url }, connections: accounts, waits }
const set = await Effect.runPromise(rehearse(host, "demo", program))
console.log(describe(set))
console.log(`\n(changes made so far: ${world.ledger.length})`)

title("After one yes, with the same lost answer")
const running = settling(host, set, mkdtempSync(join(tmpdir(), "port-4384-")), new Set([digest(set)]))
const report = await running.run()
console.log(`Verdict: ${report.verdict}. The services hold: ${inspect(world, undefined).end}, ${inspect(world, undefined).repeated} repeated.`)
for (const entry of world.ledger) console.log(`  ${entry.service} ${JSON.stringify(entry.content)}`)

title("The person changes their mind")
const undone = await running.undo(report)
console.log(`Verdict: ${undone.verdict}. ${undone.note}`)
for (const effect of set.effects) console.log(`  ${effect.index + 1}. ${effect.service}: ${undone.outcomes[effect.index]!.status}`)

await running.stop()
await world.stop()
await reports.stop()
