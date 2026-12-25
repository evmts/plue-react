/**
 * The contract `CellCallFanout.bench.ts` times, checked on every test run.
 *
 * `Sandbox.test.ts` proves the driver settles three queued calls in order over
 * a bare handler. These cases hold a whole agent run to it: at every width up
 * to the default call cap, `Promise.all` keeps issue order, runs each call
 * once, never opens two calls at once, and costs the same four engine
 * dispatches a call as awaiting them one by one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Host, Observed } from "./CellCallFanout.ts"
import { callDispatches, dispatchesPerCall, expectContract, makeHost } from "./CellCallFanout.ts"

const defaultCallCap = 64

const total = (counts: Record<string, number>) => Object.values(counts).reduce((sum, count) => sum + count, 0)

describe("cell call fan-out on the memory engine", () => {
  let host: Host
  let idle: Observed

  beforeAll(async () => {
    host = await makeHost("memory")
    idle = await host.run("concurrent", 0)
  })
  afterAll(() => host.dispose())

  it.each([1, 8, defaultCallCap])("settles %i calls once each, in issue order, one at a time", async (width) => {
    for (const shape of ["sequential", "concurrent"] as const) {
      expectContract(await host.run(shape, width), idle, shape, width)
    }
  })

  it("overlaps the work one call fans out on the host", async () => {
    expectContract(await host.run("batched", 8), idle, "batched", 8)
  })

  it("runs only the default cap of a wider Promise.all", async () => {
    const run = await host.run("concurrent", defaultCallCap + 1)
    expect(run.executed).toEqual(Array.from({ length: defaultCallCap }, (_, index) => index))
    expect(run.peak).toBe(1)
    expect(run.answers).toEqual([])
  })

  it("runs attached child agents one at a time, each at the same cost", async () => {
    const one = await host.run("children", 1)
    const four = await host.run("children", 4)
    expectContract(one, idle, "children", 1)
    expectContract(four, idle, "children", 4)
    expect(total(callDispatches(four, idle))).toBe(4 * total(callDispatches(one, idle)))
  })
})

describe("cell call fan-out on the durable engine", () => {
  it("records every dispatch of every call once", async () => {
    const host = await makeHost("sqlite")
    const idle = await host.run("concurrent", 0)
    const idleRows = await host.attemptRows(idle.executionId)
    for (const shape of ["sequential", "concurrent"] as const) {
      const run = await host.run(shape, 8)
      expectContract(run, idle, shape, 8)
      const rows = await host.attemptRows(run.executionId)
      // The same states as a run that made no call, so none is left open.
      expect(Object.keys(rows!)).toEqual(Object.keys(idleRows!))
      expect(total(rows!) - total(idleRows!)).toBe(8 * dispatchesPerCall)
    }
    await host.dispose()
  })
})
