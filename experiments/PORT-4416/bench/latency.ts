/**
 * One interleaved round of the latency comparison: every host runs the same
 * fan-out once, in an order that rotates with the round. Appends one JSON line
 * per run.
 *
 *   node bench/latency.ts --width 1,8 --round 0 --out latency.jsonl [--steps 1] [--ms 100]
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { parseArgs } from "node:util"
import { type Host, start, within } from "../harness/cluster.ts"
import { judge } from "../harness/oracle.ts"
import { slowPostgres } from "../harness/slow-postgres.ts"
import { expected } from "../src/flows.ts"

const { values } = parseArgs({
  options: {
    width: { type: "string", default: "8" },
    round: { type: "string", default: "0" },
    steps: { type: "string", default: "1" },
    ms: { type: "string", default: "100" },
    out: { type: "string" },
    only: { type: "string" },
    limit: { type: "string", default: "240000" }
  }
})
const widths = values.width.split(",").map(Number)
const steps = Number(values.steps)
const ms = Number(values.ms)
const round = Number(values.round)
/** A tree still running at this limit would run on into the next arm and slow it, so the round stops there. */
const limitMs = Number(values.limit)
const databaseUrl = process.env.PORT_4416_PG_URL

interface Arm {
  readonly name: string
  readonly host: Host
  /** Round trip to Postgres. */
  readonly roundTripMs: number
  /** One way between objects. */
  readonly hopMs: number
}

const every: ReadonlyArray<Arm> = [
  { name: "today, 0 ms round trip", host: "shared", roundTripMs: 0, hopMs: 0 },
  { name: "today, 5 ms round trip", host: "shared", roundTripMs: 5, hopMs: 0 },
  { name: "today, 25 ms round trip", host: "shared", roundTripMs: 25, hopMs: 0 },
  { name: "tree object", host: "tree", roundTripMs: 0, hopMs: 0 },
  { name: "federated, 0 ms hop", host: "federated", roundTripMs: 0, hopMs: 0 },
  { name: "federated, 25 ms hop", host: "federated", roundTripMs: 0, hopMs: 12.5 }
]
const arms = every.filter((arm) =>
  (databaseUrl !== undefined || arm.host !== "shared") && (values.only === undefined || arm.name.includes(values.only))
)

const postgres = databaseUrl === undefined ? undefined : await slowPostgres(databaseUrl)
const cluster = await start({ databaseUrl: postgres?.url ?? "", schema: `port4416_bench_${process.pid}` })
try {
  // Migrations, code compilation and Postgres connections happen before anything is timed.
  for (const host of ["shared", "tree", "federated"] as const) {
    if (host === "shared" && postgres === undefined) continue
    await cluster.begin(host, `warm-${host}`, "tree/Fanout", { id: `warm-${host}`, width: 2, ms: 0, steps: 1 })
    if (await within(cluster.finished(host, `warm-${host}`), 30_000) === undefined) throw new Error(`${host} did not warm`)
  }
  for (const width of widths) for (let turn = 0; turn < arms.length; turn++) {
    const arm = arms[(turn + round) % arms.length]!
    postgres?.setRoundTripMs(arm.roundTripMs)
    await cluster.faults({ hopMs: arm.hopMs })
    await cluster.ledger(true)
    postgres?.takeRoundTrips()
    const id = `r${round}-w${width}-${turn}`
    const beganAt = Date.now()
    const began = performance.now()
    await cluster.begin(arm.host, id, "tree/Fanout", { id, width, ms, steps })
    const settled = await within(cluster.finished(arm.host, id), limitMs)
    const totalMs = performance.now() - began
    const { calls, steps: ran } = await cluster.ledger(true)
    const mine = ran.filter((step) => step.id.startsWith(`${id}/`))
    const result = await cluster.result(arm.host, id)
    const verdict = judge(expected.fanout(id, width, steps), { value: result?.value, status: result?.status, steps: mine })
    const starts = mine.filter((step) => step.id.includes("/leaf") && step.id.endsWith("/0")).map((step) => step.at - beganAt)
    const line = {
      arm: arm.name,
      host: arm.host,
      width,
      steps,
      ms,
      round,
      turn,
      totalMs: Math.round(totalMs),
      firstChildMs: Math.min(...starts),
      lastChildMs: Math.max(...starts),
      roundTrips: postgres?.takeRoundTrips() ?? 0,
      calls: (calls.start ?? 0) + (calls.wake ?? 0) + (calls.ask ?? 0) + (calls.answer ?? 0),
      settled: settled !== undefined,
      limitMs,
      correct: verdict.ok,
      problems: verdict.problems,
      load: Number(loadavg()[0]!.toFixed(1))
    }
    if (values.out !== undefined) appendFileSync(values.out, `${JSON.stringify(line)}\n`)
    console.log(JSON.stringify(line))
    if (settled === undefined) throw new Error(`${arm.name} at width ${width} was still running after ${limitMs} ms`)
  }
} finally {
  await cluster.stop()
  await postgres?.close()
}
