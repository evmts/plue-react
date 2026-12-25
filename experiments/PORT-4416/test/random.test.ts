/**
 * Generated trees, the same ones on every host, against the oracle. Set
 * `PORT_4416_SEEDS` for more than the default eight.
 */
import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import { type Cluster, type Host, start, within } from "../harness/cluster.ts"
import { judge } from "../harness/oracle.ts"
import { generate } from "../harness/shapes.ts"
import { expected } from "../src/flows.ts"

const databaseUrl = process.env.PORT_4416_PG_URL
const seeds = Array.from({ length: Number(process.env.PORT_4416_SEEDS ?? 8) }, (_, n) => n + 1)

let cluster: Cluster
before(async () => {
  cluster = await start({ databaseUrl: databaseUrl ?? "", schema: `port4416_random_${Date.now()}` })
})
after(() => cluster.stop())

for (const host of ["shared", "tree", "federated"] satisfies ReadonlyArray<Host>) {
  describe(host, { skip: host === "shared" && databaseUrl === undefined ? "no PORT_4416_PG_URL" : false }, () => {
    for (const seed of seeds) {
      const shape = generate(seed)
      it(`settles ${JSON.stringify(shape)}`, async () => {
        const id = `s${seed}-${host}`
        await cluster.begin(host, id, "tree/Shaped", { id, shape: JSON.stringify(shape) })
        assert.notEqual(await within(cluster.finished(host, id), 60_000), undefined)
        const result = await cluster.result(host, id)
        const expectation = expected.shape(id, shape)
        if (expectation === undefined) {
          assert.deepEqual([result?.status, result?.failure], ["failed", "tree/Boom"])
          return
        }
        const { steps } = await cluster.ledger()
        const mine = steps.filter((step) => step.id === id || step.id.startsWith(`${id}.`))
        assert.deepEqual(judge(expectation, { value: result?.value, status: result?.status, steps: mine }).problems, [])
      })
    }
  })
}
