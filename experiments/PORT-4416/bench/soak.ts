/**
 * Generated trees on the federated host while calls between objects are lost,
 * repeated and unacknowledged, and one object of each tree is reset inside a
 * step. Prints and appends one JSON line for the whole range of seeds.
 *
 *   node bench/soak.ts --from 1 --to 25 [--out soak.jsonl]
 */
import { appendFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { start, within } from "../harness/cluster.ts"
import { judge } from "../harness/oracle.ts"
import { generate } from "../harness/shapes.ts"
import { expected } from "../src/flows.ts"

const { values } = parseArgs({
  options: { from: { type: "string", default: "1" }, to: { type: "string", default: "25" }, out: { type: "string" } }
})
const from = Number(values.from)
const to = Number(values.to)
const faults = { loseCall: 0.15, loseAck: 0.15, repeat: 0.3 }
const totals = { trees: 0, executions: 0, hung: 0, wrong: 0, failedAsExpected: 0, resets: 0, repeatedSteps: 0 }
const calls: Record<string, number> = {}
const problems: Array<string> = []

const cluster = await start()
try {
  for (let seed = from; seed <= to; seed++) {
    const shape = generate(seed)
    const id = `soak${seed}`
    const expectation = expected.shape(id, shape)
    const abortStep = expectation === undefined ? null : expectation.steps[seed % expectation.steps.length]!
    await cluster.ledger(true)
    await cluster.faults({ ...faults, seed, abortStep })
    await cluster.begin("federated", id, "tree/Shaped", { id, shape: JSON.stringify(shape) })
    const settled = await within(cluster.finished("federated", id), 90_000)
    const ledger = await cluster.ledger()
    const result = await cluster.result("federated", id)
    totals.trees++
    for (const [name, times] of Object.entries(ledger.calls)) calls[name] = (calls[name] ?? 0) + times
    if (settled === undefined) {
      totals.hung++
      problems.push(`${id} hung: ${JSON.stringify(shape)}`)
      continue
    }
    if (expectation === undefined) {
      if (result?.status === "failed" && result.failure === "tree/Boom") totals.failedAsExpected++
      else {
        totals.wrong++
        problems.push(`${id} is ${result?.status}, not failed`)
      }
      continue
    }
    totals.executions += expectation.steps.length
    const steps = ledger.steps.filter((step) => step.id === id || step.id.startsWith(`${id}.`))
    const verdict = judge(expectation, { value: result?.value, status: result?.status, steps }, 1)
    totals.resets += (await cluster.faults({})).abortStep === undefined ? 1 : 0
    totals.repeatedSteps += verdict.repeated
    if (!verdict.ok) {
      totals.wrong++
      problems.push(`${id}: ${verdict.problems.join("; ")}`)
    }
  }
} finally {
  await cluster.stop()
}
const line = { from, to, faults, ...totals, calls, problems }
if (values.out !== undefined) appendFileSync(values.out, `${JSON.stringify(line)}\n`)
console.log(JSON.stringify(line))
if (problems.length > 0) process.exitCode = 1
