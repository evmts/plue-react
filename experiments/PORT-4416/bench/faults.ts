/**
 * What a fault costs each host. Every case runs the same fan-out; each prints
 * one JSON line and appends it to `--out`.
 *
 *   node bench/faults.ts --case reset --host federated --round 0
 *
 * - `reset`: the object running one child's step is reset while every child is
 *   mid-step. How many steps run again?
 * - `outage`: Postgres refuses connections for `--cut` ms while every child is
 *   mid-step. Does the tree still settle correctly? Hosts without a database
 *   have nothing to cut; they run the same case as the control.
 */
import { appendFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { type Host, start, within } from "../harness/cluster.ts"
import { judge } from "../harness/oracle.ts"
import { slowPostgres } from "../harness/slow-postgres.ts"
import { expected } from "../src/flows.ts"

const { values } = parseArgs({
  options: {
    case: { type: "string", default: "reset" },
    host: { type: "string", default: "federated" },
    width: { type: "string", default: "12" },
    ms: { type: "string", default: "4000" },
    cut: { type: "string", default: "6000" },
    round: { type: "string", default: "0" },
    out: { type: "string" }
  }
})
const host = values.host as Host
const width = Number(values.width)
const ms = Number(values.ms)
const databaseUrl = process.env.PORT_4416_PG_URL
if (host === "shared" && databaseUrl === undefined) throw new Error("today's host needs PORT_4416_PG_URL")

const postgres = databaseUrl === undefined ? undefined : await slowPostgres(databaseUrl)
const cluster = await start({ databaseUrl: postgres?.url ?? "", schema: `port4416_faults_${process.pid}` })
try {
  await cluster.begin(host, "warm", "tree/Fanout", { id: "warm", width: 2, ms: 0, steps: 1 })
  if (await within(cluster.finished(host, "warm"), 30_000) === undefined) throw new Error(`${host} did not warm`)
  await cluster.ledger(true)

  const id = `${values.case}-${values.round}`
  // The last leaf to start is reset, so its siblings are running when it is.
  if (values.case === "reset") await cluster.faults({ abortStep: `${id}/leaf${width - 1}/0` })
  const began = performance.now()
  await cluster.begin(host, id, "tree/Fanout", { id, width, ms, steps: 1 })
  if (values.case === "outage") {
    while ((await cluster.ledger()).steps.length < width) await new Promise((resolve) => setTimeout(resolve, 20))
    postgres?.cut(Number(values.cut))
  }
  const settled = await within(cluster.finished(host, id), 90_000)
  const totalMs = performance.now() - began
  const { steps } = await cluster.ledger(true)
  const result = await cluster.result(host, id)
  // `correct` is about the answer and which steps ran; how many ran again is reported beside it.
  const verdict = judge(expected.fanout(id, width, 1), { value: result?.value, status: result?.status, steps }, width)
  const line = {
    case: values.case,
    host,
    width,
    ms,
    ...(values.case === "outage" ? { cutMs: Number(values.cut) } : {}),
    round: Number(values.round),
    settled: settled !== undefined,
    status: result?.status ?? null,
    correct: verdict.ok,
    repeatedSteps: verdict.repeated,
    repeatedWorkMs: verdict.repeated * ms,
    totalMs: Math.round(totalMs),
    problems: verdict.problems
  }
  if (values.out !== undefined) appendFileSync(values.out, `${JSON.stringify(line)}\n`)
  console.log(JSON.stringify(line))
} finally {
  await cluster.stop()
  await postgres?.close()
}
