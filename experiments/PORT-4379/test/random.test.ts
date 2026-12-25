import assert from "node:assert/strict"
import { describe, it } from "node:test"
import * as Engine from "../src/engine.ts"
import * as Fuzz from "./fuzz.ts"
import { load, mutants } from "./mutants.ts"

const cases = Number(process.env.CASES ?? 1500)

const failure = async (engine: typeof Engine, seed: number): Promise<string | undefined> => {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve("never finished"), 5000)
  })
  try {
    return await Promise.race([Fuzz.run(engine, seed).then(Fuzz.wrong), late])
  } catch (error) {
    return `threw ${error}`
  } finally {
    clearTimeout(timer)
  }
}

describe("random scripts, failures, crashes and rewrites", () => {
  it(`end as a clean run would, in ${cases} programs`, async () => {
    for (let seed = 0; seed < cases; seed++) assert.equal(await failure(Engine, seed), undefined, `seed ${seed}`)
  })
  mutants.forEach(({ directed, removes }, index) => {
    if (directed !== undefined) return
    it(`catch an engine without ${removes}`, async () => {
      const engine = await load(index)
      for (let seed = 0; seed < 1500; seed++) if (await failure(engine, seed) !== undefined) return
      assert.fail("no program noticed")
    })
  })
})
