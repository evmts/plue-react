import { availableParallelism } from "node:os"
import { expect, it } from "vitest"
import config, { casesPerWorker } from "../../vitest.part-cli.config.ts"

it("shares the CLI runner across workers without multiplying builds on small machines", () => {
  expect([1, 2, 4, 7, 8, 16, 20, 48].map(casesPerWorker)).toEqual([1, 1, 1, 1, 2, 4, 5, 5])
  expect(config.test.maxConcurrency).toBe(casesPerWorker(availableParallelism()))
})
