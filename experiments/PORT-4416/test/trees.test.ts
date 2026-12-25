/**
 * The same trees on every host, in real workerd. `shared` is today's documented
 * host and needs a Postgres at `PORT_4416_PG_URL`; without one its cases are
 * skipped and say so.
 */
import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import { type Cluster, type Host, start, within } from "../harness/cluster.ts"
import { judge } from "../harness/oracle.ts"
import { expected } from "../src/flows.ts"

const databaseUrl = process.env.PORT_4416_PG_URL
const hosts: ReadonlyArray<Host> = ["shared", "tree", "federated"]
const calm = { abortStep: null, hopMs: 0, loseCall: 0, loseAck: 0, repeat: 0, ignoreAnswers: false } as const
let cluster: Cluster

before(async () => {
  cluster = await start({ databaseUrl: databaseUrl ?? "", schema: `port4416_test_${Date.now()}` })
})
after(() => cluster.stop())

let made = 0
/** Begins a flow, waits for it to settle and reads what it did. */
const play = async (host: Host, flow: string, payload: (id: string) => object, limitMs = 25_000) => {
  const id = `t${++made}-${host}`
  await cluster.ledger(true)
  await cluster.begin(host, id, flow, payload(id))
  const settled = await within(cluster.finished(host, id), limitMs)
  const { calls, steps } = await cluster.ledger(true)
  const result = await cluster.result(host, id)
  return { id, settled: settled !== undefined, status: result?.status, value: result?.value, failure: result?.failure, calls, steps: steps.filter((step) => step.id.startsWith(id)) }
}

for (const host of hosts) {
  describe(host, { skip: host === "shared" && databaseUrl === undefined ? "no PORT_4416_PG_URL" : false }, () => {
    it("fans out, joins and runs every step once", async () => {
      const run = await play(host, "tree/Fanout", (id) => ({ id, width: 5, ms: 5, steps: 2 }))
      assert.deepEqual(judge(expected.fanout(run.id, 5, 2), run).problems, [])
    })

    it("runs a three-level tree", async () => {
      const run = await play(host, "tree/Forest", (id) => ({ id, width: 3, ms: 0 }))
      assert.deepEqual(judge(expected.forest(run.id, 3), run).problems, [])
    })

    it("gives the parent a child's typed failure", async () => {
      const run = await play(host, "tree/Guardian", (id) => ({ id }))
      assert.deepEqual([run.status, run.failure], ["failed", "tree/Boom"])
    })

    it("answers with the last round of a child that hands off", async () => {
      const run = await play(host, "tree/Relay", (id) => ({ id, value: 1, rounds: 4 }))
      assert.deepEqual(judge(expected.count(run.id, 1, 4), run).problems, [])
    })

    it("keeps a child inside the authority its parent was given", async () => {
      const alone = await play(host, "tree/Probe", (id) => ({ id }))
      const fenced = await play(host, "tree/Fenced", (id) => ({ id }))
      assert.deepEqual([alone.value, fenced.value], [["fs:read", "fs:write"], ["fs:read"]])
    })

    it("cancels the child that lost a race, and settles on the winner", async () => {
      const run = await play(host, "tree/Race", (id) => ({ id, value: 3 }))
      assert.deepEqual([run.status, run.value], ["completed", expected.leaf(3)])
      assert.deepEqual(run.steps.map((step) => step.id), [`${run.id}/quick/0`])
    })

    it("cancels a parked child with its parent", async () => {
      const id = `t${++made}-${host}`
      await cluster.begin(host, id, "tree/Keeper", { id })
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      assert.equal((await cluster.result(host, id))?.status, "suspended")
      await cluster.cancel(host, id)
      assert.notEqual(await within(cluster.finished(host, id), 10_000), undefined)
      assert.equal((await cluster.result(host, id))?.status, "cancelled")
      if (host !== "federated") return
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      const tree = await cluster.walk(id)
      assert.deepEqual(tree.children.map((child) => [child.flow, child.status]), [["tree/Hold", "cancelled"]])
    })

    it("survives the reset of the object that runs a child's step", async () => {
      await cluster.faults({ ...calm, abortStep: `t${made + 1}-${host}/leaf2/0` })
      const run = await play(host, "tree/Fanout", (id) => ({ id, width: 5, ms: 100, steps: 1 }), 40_000)
      await cluster.faults(calm)
      // Only steps that were running in the object that was reset may run again.
      const verdict = judge(expected.fanout(run.id, 5, 1), run, host === "tree" ? 5 : 1)
      assert.deepEqual(verdict.problems, [])
      assert.ok(verdict.repeated >= 1, "the reset step did not run again")
    })

    it("survives the reset of the object that runs the root, after its children answered", async () => {
      await cluster.faults({ ...calm, abortStep: `t${made + 1}-${host}/sum` })
      const run = await play(host, "tree/Fanout", (id) => ({ id, width: 5, ms: 0, steps: 1 }), 40_000)
      await cluster.faults(calm)
      const verdict = judge(expected.fanout(run.id, 5, 1), run, 1)
      assert.deepEqual([verdict.problems, verdict.repeated], [[], 1])
    })
  })
}
