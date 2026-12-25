/**
 * A flow tree on Durable Objects with no database server, killed in the middle.
 *
 *   node demo/demo.ts
 *
 * Starts one root with three child flows of three children each, prints the
 * tree as it is read from the objects themselves, stops the whole process while
 * leaves are running, starts a new one over the same object storage, and lets
 * the tree finish.
 */
import { type Branch, start, storageDirectory, within } from "../harness/cluster.ts"
import { judge } from "../harness/oracle.ts"
import { expected } from "../src/flows.ts"

const marks: Record<string, string> = { completed: "done", suspended: "waiting", running: "running", pending: "queued" }

const draw = (branch: Branch, indent = ""): string =>
  [
    `${indent}${branch.flow || "(starting)"}  ${marks[branch.status] ?? branch.status}  ${branch.id.slice(0, 12)}`,
    ...branch.children.map((child) => draw(child, `${indent}  `))
  ].join("\n")

const id = "demo"
const answer = expected.forest(id, 3)
console.log("No Postgres, no Hyperdrive, no connection string: only Durable Objects.\n")

const persist = storageDirectory()
const first = await start({ persist })
await first.begin("federated", id, "tree/Forest", { id, width: 3, ms: 1_500 })
while ((await first.ledger()).steps.length < 2) await new Promise((resolve) => setTimeout(resolve, 25))
console.log("While leaves are running, read from the objects:\n")
console.log(draw(await first.walk(id)))
// Read last: a step that starts after this cannot finish before the stop, so it runs again and is counted below.
const before = (await first.ledger()).steps
await first.stop()
console.log(`\nStopped the whole process after ${before.length} steps had started. Starting another over the same storage.\n`)

const second = await start({ persist })
try {
  if (await within(second.finished("federated", id), 60_000) === undefined) throw new Error("the tree did not settle")
  console.log(draw(await second.walk(id)))
  const result = await second.result("federated", id)
  const { steps } = await second.ledger()
  // The two processes keep separate ledgers: a step that started in both ran twice.
  const verdict = judge(answer, { value: result?.value, status: result?.status, steps: [...before, ...steps] }, 9)
  console.log(`\nAnswer ${String(result?.value)}, expected ${answer.value}. Steps run again after the stop: ${verdict.repeated}.`)
  if (!verdict.ok) throw new Error(verdict.problems.join("; "))
} finally {
  await second.stop()
}
