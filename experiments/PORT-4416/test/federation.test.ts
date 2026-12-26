/** What candidate C must hold on its own: lossy calls, a killed process, and controls that must fail. */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { start, storageDirectory, within } from "../harness/cluster.ts"
import { judge } from "../harness/oracle.ts"
import { expected } from "../src/flows.ts"

const settle = async (cluster: Awaited<ReturnType<typeof start>>, id: string, width: number, limitMs: number) => {
  const settled = await within(cluster.finished("federated", id), limitMs)
  const { calls, steps } = await cluster.ledger(true)
  const result = await cluster.result("federated", id)
  return { settled: settled !== undefined, calls, verdict: judge(expected.fanout(id, width, 1), { value: result?.value, status: result?.status, steps }) }
}

describe("federated objects", () => {
  it("run every step once over calls that are lost, repeated and unacknowledged", async () => {
    const cluster = await start()
    try {
      const seen: Record<string, number> = {}
      for (const seed of [1, 2, 3]) {
        await cluster.faults({ loseCall: 0.2, loseAck: 0.2, repeat: 0.3, seed })
        const id = `lossy-${seed}`
        await cluster.begin("federated", id, "tree/Fanout", { id, width: 6, ms: 0, steps: 1 })
        const { calls, verdict } = await settle(cluster, id, 6, 40_000)
        assert.deepEqual(verdict.problems, [])
        for (const [name, times] of Object.entries(calls)) seen[name] = (seen[name] ?? 0) + times
      }
      for (const fault of ["lost", "unacknowledged", "repeated"]) assert.ok((seen[fault] ?? 0) > 0, `no call was ${fault}`)
    } finally {
      await cluster.stop()
    }
  })

  it("go on after the whole process is stopped mid-tree", async () => {
    const persist = storageDirectory()
    const first = await start({ persist })
    const id = "restarted"
    try {
      await first.begin("federated", id, "tree/Fanout", { id, width: 4, ms: 3_000, steps: 1 })
      while ((await first.ledger()).steps.length === 0) await new Promise((resolve) => setTimeout(resolve, 20))
      assert.notEqual((await first.result("federated", id))?.status, "completed")
    } finally {
      await first.stop()
    }
    const second = await start({ persist })
    try {
      assert.notEqual(await within(second.finished("federated", id), 40_000), undefined)
      const result = await second.result("federated", id)
      const { steps } = await second.ledger(true)
      const verdict = judge(expected.fanout(id, 4, 1), { value: result?.value, status: result?.status, steps }, 4)
      assert.deepEqual(verdict.problems, [])
    } finally {
      await second.stop()
    }
  })

  it("join a fan-out wider than the 100 parameters one statement may bind", async () => {
    const cluster = await start()
    try {
      const id = "wide"
      // Every child answers while the parent is still busy, so more than 100 answers wait in one inbox.
      await cluster.begin("federated", id, "tree/Fanout", { id, width: 120, ms: 0, steps: 1 })
      const { verdict } = await settle(cluster, id, 120, 120_000)
      assert.deepEqual(verdict.problems, [])
    } finally {
      await cluster.stop()
    }
  })

  it("let a reader walk the tree from its root", async () => {
    const cluster = await start()
    try {
      const id = "walked"
      await cluster.begin("federated", id, "tree/Forest", { id, width: 3, ms: 0 })
      assert.notEqual(await within(cluster.finished("federated", id), 40_000), undefined)
      const tree = await cluster.walk(id)
      assert.equal(tree.status, "completed")
      assert.deepEqual(tree.children.map((fan) => [fan.flow, fan.status, fan.children.length]), Array(3).fill(["tree/Fanout", "completed", 3]))
      const leaves = tree.children.flatMap((fan) => fan.children)
      assert.deepEqual(new Set(leaves.map((leaf) => `${leaf.flow} ${leaf.status}`)), new Set(["tree/Leaf completed"]))
      assert.equal(new Set(leaves.map((leaf) => leaf.id)).size, 9)
    } finally {
      await cluster.stop()
    }
  })
})

describe("negative controls", () => {
  it("today's per-object store without messages never joins a tree", async () => {
    const cluster = await start()
    try {
      const id = "isolated"
      await cluster.begin("isolated", id, "tree/Fanout", { id, width: 2, ms: 0, steps: 1 })
      assert.equal(await within(cluster.finished("isolated", id), 8_000), undefined)
      const { steps } = await cluster.ledger()
      // The children did their work; only their parent never heard.
      assert.deepEqual(steps.map((step) => step.id).sort(), [`${id}/leaf0/0`, `${id}/leaf1/0`])
      assert.equal((await cluster.result("isolated", id))?.status, "suspended")
    } finally {
      await cluster.stop()
    }
  })

  it("a federated parent that ignores its answers never settles, and does once it stops ignoring them", async () => {
    const cluster = await start()
    try {
      const id = "ignoring"
      await cluster.faults({ ignoreAnswers: true })
      await cluster.begin("federated", id, "tree/Fanout", { id, width: 2, ms: 0, steps: 1 })
      assert.equal(await within(cluster.finished("federated", id), 8_000), undefined)
      await cluster.faults({ ignoreAnswers: false })
      await cluster.call(`wake/federated/${id}`, { method: "POST" })
      const { verdict } = await settle(cluster, id, 2, 20_000)
      assert.deepEqual(verdict.problems, [])
    } finally {
      await cluster.stop()
    }
  })

  it("the oracle rejects a wrong answer, a missing step, a foreign step and a repeated step", () => {
    const right = expected.fanout("x", 2, 1)
    const steps = right.steps.map((id) => ({ id, object: "o", at: 0 }))
    const good = { value: right.value, status: "completed", steps }
    assert.equal(judge(right, good).ok, true)
    assert.equal(judge(right, { ...good, value: Number(right.value) + 1 }).ok, false)
    assert.equal(judge(right, { ...good, status: "failed" }).ok, false)
    assert.equal(judge(right, { ...good, steps: steps.slice(1) }).ok, false)
    assert.equal(judge(right, { ...good, steps: [...steps, { id: "y", object: "o", at: 0 }] }).ok, false)
    assert.equal(judge(right, { ...good, steps: [...steps, steps[0]!] }).ok, false)
    assert.equal(judge(right, { ...good, steps: [...steps, steps[0]!] }, 1).ok, true)
  })
})
