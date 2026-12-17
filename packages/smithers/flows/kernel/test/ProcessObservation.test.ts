/** The CPU time of a process tree, added up from readings of the machine's processes. */
import { describe, expect, it } from "vitest"
import {
  cpuMsOf,
  fromPs,
  fromStat,
  meterOf,
  observe,
  type ProcessEntry,
  stallSample,
  treeOf,
  workOver
} from "../src/ProcessObservation.ts"

/** A process as Linux gives it: its own time, the time of the children it waited for, and when it started. */
const process = (pid: number, parent: number, ownMs: number, waitedMs = 0, started = pid): ProcessEntry => ({
  pid,
  parent,
  cpuMs: ownMs + waitedMs,
  ownMs,
  waitedMs,
  started
})

describe("the CPU time of a step", () => {
  it("is nothing before anything was read, and when the step was never seen", () => {
    const meter = meterOf(10)
    expect(cpuMsOf(meter)).toBe(0)
    observe(meter, [process(1, 0, 500), process(2, 1, 300)])
    expect(cpuMsOf(meter)).toBe(0)
  })

  it("adds each process of the tree for itself, and leaves the rest of the machine out", () => {
    const meter = meterOf(10)
    observe(meter, [process(1, 0, 9000), process(10, 1, 100), process(11, 10, 200), process(12, 11, 400)])
    expect(cpuMsOf(meter)).toBe(700)
  })

  it("keeps what a process had used when it is gone, though nothing handed that time up", () => {
    const meter = meterOf(10)
    observe(meter, [process(10, 1, 100), process(11, 10, 2000)])
    // The child ended, and the process that started it never waited for it, as a jail's does not.
    observe(meter, [process(10, 1, 150)])
    expect(cpuMsOf(meter)).toBe(2150)
    // Nor does the time vanish when the whole tree is gone.
    observe(meter, [])
    expect(cpuMsOf(meter)).toBe(2150)
  })

  it("counts a child once when its parent waited for it", () => {
    const meter = meterOf(10)
    observe(meter, [process(10, 1, 100), process(11, 10, 2000)])
    // The child used 500 ms more after it was read, and all 2500 ms were handed to its parent.
    observe(meter, [process(10, 1, 100, 2500)])
    expect(cpuMsOf(meter)).toBe(2600)
  })

  it("counts a grandchild once when its time came up through a parent that ended between two readings", () => {
    const meter = meterOf(10)
    // The grandchild had used 8 s when it was read; its parent had waited for nothing yet.
    observe(meter, [process(10, 1, 100), process(11, 10, 1000), process(12, 11, 8000)])
    // Then the grandchild ended, its parent waited for it and ended, and all 9 s came up to the process on top.
    observe(meter, [process(10, 1, 100, 9000)])
    expect(cpuMsOf(meter)).toBe(9100)
    // The same over three generations, with half a second more used at each after it was last read.
    const deep = meterOf(20)
    observe(deep, [process(20, 1, 100), process(21, 20, 1000), process(22, 21, 2000), process(23, 22, 4000)])
    observe(deep, [process(20, 1, 100, 8500)])
    expect(cpuMsOf(deep)).toBe(8600)
  })

  it("counts a deep process tree after its descendants exit", () => {
    const meter = meterOf(1)
    observe(meter, Array.from({ length: 12_000 }, (_, index) => process(index + 1, index, 1)))
    observe(meter, [])
    expect(cpuMsOf(meter)).toBe(12_000)
  })

  it("counts the children that came and went between two readings", () => {
    const meter = meterOf(10)
    observe(meter, [process(10, 1, 100)])
    observe(meter, [process(10, 1, 100, 3000)])
    expect(cpuMsOf(meter)).toBe(3100)
  })

  it("counts what a process had waited for before it was first read", () => {
    const meter = meterOf(10)
    observe(meter, [process(10, 1, 100, 700), process(11, 10, 50, 40)])
    expect(cpuMsOf(meter)).toBe(890)
    // What it waits for later is counted once more, and only the part no process seen explains.
    observe(meter, [process(10, 1, 100, 800)])
    expect(cpuMsOf(meter)).toBe(900)
  })

  it("never counts less than it has seen when a child's time went elsewhere", () => {
    const meter = meterOf(10)
    observe(meter, [process(10, 1, 100), process(11, 10, 2000), process(12, 10, 300)])
    // 11 ended and was taken over by another process; 12 ended and was waited for.
    observe(meter, [process(10, 1, 100, 300)])
    expect(cpuMsOf(meter)).toBe(2400)
  })

  it("tells a process from a later one with the same id", () => {
    const meter = meterOf(10)
    observe(meter, [process(10, 1, 100), process(11, 10, 400, 0, 1000)])
    observe(meter, [process(10, 1, 100), process(11, 10, 50, 0, 2000)])
    expect(cpuMsOf(meter)).toBe(550)
  })

  it("reads a table that gives one number for a process, as ps does", () => {
    const meter = meterOf(10)
    observe(meter, [{ pid: 10, parent: 1, cpuMs: 100 }, { pid: 11, parent: 10, cpuMs: 200 }])
    observe(meter, [{ pid: 10, parent: 1, cpuMs: 250 }])
    expect(cpuMsOf(meter)).toBe(450)
  })

  it("survives a table where a process is its own parent", () => {
    const meter = meterOf(10)
    observe(meter, [process(10, 10, 100)])
    expect(cpuMsOf(meter)).toBe(100)
  })
})

describe("the formats", () => {
  it("reads a line of /proc, with a name that holds spaces and parentheses", () => {
    const fields = "S 7 1 1 0 -1 0 0 0 0 0 3 2 4 1 20 0 1 0 5 6 7"
    // The process itself used 3 + 2 ticks, the children it waited for 4 + 1, and it started at tick 5.
    expect(fromStat(`42 (a (b) c) ${fields}`)).toEqual({
      pid: 42,
      parent: 7,
      cpuMs: 100,
      ownMs: 50,
      waitedMs: 50,
      started: 5
    })
  })

  it("refuses what is not such a line", () => {
    expect(fromStat("")).toBeUndefined()
    expect(fromStat("42 (short) S 7")).toBeUndefined()
    expect(fromStat("x (name) S y 1 1 0 -1 0 0 0 0 0 3 2 4 1")).toBeUndefined()
  })

  it("reads each form of the time ps prints, and skips other lines", () => {
    expect(
      fromPs(
        ["  1 0 00:05", "2  1  01:02.50", "3 1 1:00:00", "4 1 2-00:00:01", "5 1 not-a-time", "garbage", ""].join("\n")
      )
    )
      .toEqual([
        { pid: 1, parent: 0, cpuMs: 5000 },
        { pid: 2, parent: 1, cpuMs: 62_500 },
        { pid: 3, parent: 1, cpuMs: 3_600_000 },
        { pid: 4, parent: 1, cpuMs: 172_801_000 }
      ])
  })

  it("adds up a tree and finds what it waits in", () => {
    const entries = [
      { pid: 1, parent: 0, cpuMs: 1 },
      { pid: 2, parent: 1, cpuMs: 2 },
      { pid: 3, parent: 2, cpuMs: 4 },
      { pid: 4, parent: 1, cpuMs: 8 },
      { pid: 9, parent: 0, cpuMs: 100 }
    ]
    const tree = treeOf(entries, 1)
    expect(tree.cpuMs).toBe(15)
    expect([...tree.pids].sort()).toEqual([1, 2, 3, 4])
    expect([...tree.leaves].sort()).toEqual([3, 4])
    expect(treeOf(entries, 77)).toEqual({ cpuMs: 0, pids: [], leaves: [] })
  })

  it("survives a table where a process is its own parent", () => {
    expect(treeOf([{ pid: 1, parent: 1, cpuMs: 3 }], 1)).toEqual({ cpuMs: 3, pids: [1], leaves: [1] })
  })

  it("asks for one hundredth of a core, and at least one tick", () => {
    expect(workOver(100)).toBe(10)
    expect(workOver(60_000)).toBe(600)
  })
})

it("resets on output or CPU progress and waits for measured inactivity", () => {
  const prior = { since: 0, spent: 500 }
  expect(stallSample(prior, 1000, 1000, 0, 500)).toBeUndefined()
  expect(stallSample(prior, 1000, 1000, 0, 510)).toEqual({ since: 1000, spent: 510 })
  expect(stallSample(prior, 1000, 1000, 900, 500)).toEqual({ since: 1000, spent: 500 })
  expect(stallSample(prior, 1000, 1000, 0, undefined)).toEqual({ since: 1000, spent: undefined })
  expect(stallSample(prior, 1000, 900, 0, 350)).toEqual({ since: 0, spent: 350 })
  expect(stallSample({ since: 0, spent: undefined }, 1000, 100, 0, 5)).toEqual({ since: 0, spent: 5 })
})
