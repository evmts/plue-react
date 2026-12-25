/**
 * One real process of a build, for the demo and the crash test.
 *
 *   node demo/process.ts <today|upgrade> <v1|v2|dearer> <release> <database> <log> <start|check|approve|resume> [die-at]
 *
 * `check` is the deploy check: it prints what the build would do to the run
 * and exits 1 if the run would be held. Every call that reaches the outside
 * world is appended to the log. `die-at` kills the process, with no cleanup,
 * when a call whose log line starts with it begins (`before:`) or has
 * happened (`after:`).
 */

import { appendFileSync } from "node:fs"
import * as Billing from "../test/Billing.ts"
import * as Host from "../test/Host.ts"

const [mode, version, release, database, log, command, dieAt] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string?
]
const [moment, call] = dieAt === undefined || dieAt === "" ? [] : dieAt.split(":")

const world = {
  push: (made: string) => {
    const mine = call !== undefined && made.startsWith(call)
    if (mine && moment === "before") process.kill(process.pid, "SIGKILL")
    appendFileSync(log, `${version} ${made}\n`)
    if (mine && moment === "after") process.kill(process.pid, "SIGKILL")
  }
} as unknown as Billing.World

const flow = { v1: Billing.v1, v2: Billing.v2, dearer: Billing.dearer }[version]!
const host = Host.open(database, {
  flow,
  implementations: Billing.implementations(world),
  policy: mode === "today" ? undefined : { release: Number(release) }
}, "host")

const id = "cust-1"
if (command === "check") {
  const preview = await host.preview(id)
  console.log(`release ${release} on ${id}: ${preview.verdict}`)
  for (const step of preview.steps) console.log(`  ${step.outcome.padEnd(8)}${step.action.padEnd(20)}${step.why}`)
  for (const hold of preview.holds) console.log(`  HOLD    ${hold.action.padEnd(20)}${hold.message}`)
  process.exitCode = preview.verdict === "held" || preview.verdict === "refused" ? 1 : 0
} else {
  const settled = command === "start"
    ? await host.start(id, { id })
    : command === "approve"
    ? await host.approve(id)
    : await host.resume(id)
  const waiting = await host.waiting(id)
  console.log(
    `${id}: ${settled.status}${settled.value === undefined ? "" : ` ${JSON.stringify(settled.value)}`}` +
      `${settled.code === undefined ? "" : ` ${settled.code}`}${
        waiting === undefined ? "" : `, waiting for ${waiting.reason}`
      }`
  )
}
await host.close()
