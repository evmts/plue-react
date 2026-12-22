/**
 * Critical-path duration scheduling and priority ordering contracts.
 *
 * Every scheduler case drives concurrency deterministically without timers so
 * dispatch order, parallelism, exclusive barriers, blocked dependencies, and
 * fail-fast interruption are observed at exact boundaries.
 */
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { scheduleEffect } from "../src/Executor.ts"
import { remainingChainDurations, selectOrdinaryIndex } from "../src/internal/ScheduleOrder.ts"
import type * as Planner from "../src/Planner.ts"

const makeTarget = (
  label: string,
  dependencies: ReadonlyArray<string> = [],
  attrs: Record<string, unknown> = {}
): Planner.PlannedTarget => ({
  label,
  target: "ScheduleOrderTest",
  kinds: ["test"],
  attrs,
  dependencies,
  declaredInputs: [],
  declaredOutputs: undefined,
  cacheable: false,
  cacheLookup: "not-wired",
  wouldRun: true,
  keyMaterial: { body: label, inputs: null, layers: [], capabilities: [] },
  keyPreview: label
})

const target = (label: string, ...dependencies: ReadonlyArray<string>): Planner.PlannedTarget =>
  makeTarget(label, dependencies)

const exclusive = (label: string, ...dependencies: ReadonlyArray<string>): Planner.PlannedTarget =>
  makeTarget(label, dependencies, { exclusive: true })

interface ControlledWorkers {
  readonly started: Array<string>
  readonly finished: Array<string>
  readonly interrupted: Array<string>
  readonly running: () => ReadonlyArray<string>
  readonly runOne: (label: string) => Effect.Effect<void>
  readonly settle: (label: string) => void
  readonly waitForStart: (label: string) => Promise<void>
}

const controlledWorkers = (): ControlledWorkers => {
  const started: Array<string> = []
  const finished: Array<string> = []
  const interrupted: Array<string> = []
  const starts = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const inFlight = new Set<string>()
  const startOf = (label: string) => {
    let resolver = starts.get(label)
    if (resolver === undefined) {
      resolver = Promise.withResolvers<void>()
      starts.set(label, resolver)
    }
    return resolver
  }
  const gateOf = (label: string) => {
    let resolver = gates.get(label)
    if (resolver === undefined) {
      resolver = Promise.withResolvers<void>()
      gates.set(label, resolver)
    }
    return resolver
  }
  return {
    started,
    finished,
    interrupted,
    running: () => [...inFlight],
    waitForStart: (label) => startOf(label).promise,
    runOne: (label) =>
      Effect.sync(() => {
        started.push(label)
        inFlight.add(label)
        startOf(label).resolve()
      }).pipe(
        Effect.andThen(Effect.promise(() => gateOf(label).promise)),
        Effect.tap(() =>
          Effect.sync(() => {
            inFlight.delete(label)
            finished.push(label)
          })
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            inFlight.delete(label)
            interrupted.push(label)
          })
        )
      ),
    settle: (label) => {
      if (!inFlight.has(label)) throw new Error(`${label} is not running`)
      gateOf(label).resolve()
    }
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const runSerialOrder = async (
  targets: ReadonlyArray<Planner.PlannedTarget>,
  options?: Parameters<typeof scheduleEffect>[4]
): Promise<ReadonlyArray<string>> => {
  const started: Array<string> = []
  await Effect.runPromise(scheduleEffect(
    targets,
    1,
    (label) =>
      Effect.sync(() => {
        started.push(label)
      }),
    undefined,
    options
  ))
  return started
}

describe("ScheduleOrder.remainingChainDurations", () => {
  it("returns undefined when no target in the work list has finite positive timing data", () => {
    const order = ["//:a", "//:b"]
    const dependents = new Map<string, ReadonlyArray<string>>([["//:a", ["//:b"]]])
    expect(remainingChainDurations(order, dependents, undefined)).toBeUndefined()
    expect(remainingChainDurations(order, dependents, new Map())).toBeUndefined()
    expect(remainingChainDurations([], new Map(), new Map([["//:a", 100]]))).toBeUndefined()
    expect(remainingChainDurations(
      order,
      dependents,
      new Map([
        ["//:other", 500],
        ["//:a", 0],
        ["//:b", -25]
      ])
    )).toBeUndefined()
    expect(remainingChainDurations(
      order,
      dependents,
      new Map([
        ["//:a", Number.NaN],
        ["//:b", Number.POSITIVE_INFINITY]
      ])
    )).toBeUndefined()
  })

  it("computes longest remaining chain over diamonds without double-counting shared descendants", () => {
    // a (10) -> c (400), b (100) -> d (unmeasured) -> e (300); u1 (NaN) -> u2 (-5)
    const order = ["//:a", "//:b", "//:c", "//:d", "//:e", "//:u1", "//:u2"]
    const dependents = new Map<string, ReadonlyArray<string>>([
      ["//:a", ["//:c", "//:b"]],
      ["//:b", ["//:d"]],
      ["//:c", ["//:d"]],
      ["//:d", ["//:e"]],
      ["//:u1", ["//:u2"]]
    ])
    const durations = new Map<string, number>([
      ["//:a", 10],
      ["//:b", 100],
      ["//:c", 400],
      ["//:e", 300],
      ["//:u1", Number.NaN],
      ["//:u2", -5]
    ])
    const chains = remainingChainDurations(order, dependents, durations)
    expect(chains).toEqual(
      new Map([
        ["//:e", 300],
        ["//:d", 300],
        ["//:c", 700],
        ["//:b", 400],
        ["//:a", 710],
        ["//:u2", 0],
        ["//:u1", 0]
      ])
    )
  })

  it("saturates overflow at Number.MAX_VALUE and handles deep chains iteratively", () => {
    const overflow = remainingChainDurations(
      ["//:first", "//:second"],
      new Map([["//:first", ["//:second"]]]),
      new Map([
        ["//:first", Number.MAX_VALUE],
        ["//:second", Number.MAX_VALUE]
      ])
    )
    expect(overflow?.get("//:first")).toBe(Number.MAX_VALUE)
    expect(overflow?.get("//:second")).toBe(Number.MAX_VALUE)

    const depth = 5_000
    const order = Array.from({ length: depth }, (_, index) => `//:t${index}`)
    const dependents = new Map<string, ReadonlyArray<string>>()
    const durations = new Map<string, number>()
    for (let index = 0; index < depth; index += 1) {
      durations.set(order[index]!, 2)
      if (index + 1 < depth) dependents.set(order[index]!, [order[index + 1]!])
    }
    const deep = remainingChainDurations(order, dependents, durations)
    expect(deep?.get("//:t0")).toBe(depth * 2)
    expect(deep?.get(`//:t${depth - 1}`)).toBe(2)
  })
})

describe("ScheduleOrder.selectOrdinaryIndex", () => {
  it("returns -1 when no ordinary target is ready and preserves ready order when unordered", () => {
    const exclusiveLabels = new Set(["//:e1", "//:e2"])
    expect(selectOrdinaryIndex([], exclusiveLabels, undefined, undefined)).toBe(-1)
    expect(selectOrdinaryIndex(["//:e1", "//:e2"], exclusiveLabels, undefined, undefined)).toBe(-1)
    expect(selectOrdinaryIndex(["//:e1", "//:a", "//:b"], exclusiveLabels, undefined, undefined)).toBe(1)
    expect(selectOrdinaryIndex(["//:a", "//:b"], exclusiveLabels, new Map(), undefined)).toBe(0)
  })

  it("applies priority first, then remaining chain, then stable ready order while skipping exclusive entries", () => {
    const exclusiveLabels = new Set(["//:e1", "//:e2"])
    const ready = ["//:e1", "//:a", "//:e2", "//:b", "//:c", "//:d", "//:missing"]
    // Priority only (no durations): skips exclusive entries and ignores non-finite priority scores.
    const priorityOnly = selectOrdinaryIndex(
      ready,
      exclusiveLabels,
      new Map([
        ["//:e2", 100],
        ["//:a", Number.NaN],
        ["//:b", 2],
        ["//:c", 1],
        ["//:d", 2]
      ]),
      undefined
    )
    expect(priorityOnly).toBe(3)

    // Both priority and remaining chain: equal priority breaks ties by longest chain, ignoring missing/invalid chains.
    const priorityThenChain = selectOrdinaryIndex(
      ready,
      exclusiveLabels,
      new Map([
        ["//:e2", 100],
        ["//:a", 1],
        ["//:b", 2],
        ["//:c", 2],
        ["//:d", 2],
        ["//:missing", 2]
      ]),
      new Map([
        ["//:a", 9_999],
        ["//:b", 50],
        ["//:c", 500],
        ["//:d", Number.POSITIVE_INFINITY]
      ])
    )
    expect(priorityThenChain).toBe(4)

    // Negative explicit priority falls behind unprioritized targets (default 0).
    const demoted = selectOrdinaryIndex(
      ["//:demoted", "//:normal"],
      new Set(),
      new Map([["//:demoted", -1]]),
      new Map([["//:demoted", 10_000], ["//:normal", 10]])
    )
    expect(demoted).toBe(1)
  })
})

describe("scheduleEffect duration ordering", () => {
  it("preserves stable deterministic ready order when timing data is absent or unusable", async () => {
    const graph = [
      target("//:first"),
      target("//:second"),
      target("//:third"),
      target("//:child", "//:third"),
      target("//:grandchild", "//:child")
    ]
    const expected = ["//:first", "//:second", "//:third", "//:child", "//:grandchild"]
    expect(await runSerialOrder(graph)).toEqual(expected)
    expect(await runSerialOrder(graph, { durations: new Map() })).toEqual(expected)
    expect(
      await runSerialOrder(graph, {
        durations: new Map([
          ["//:unrelated", 50_000],
          ["//:third", 0],
          ["//:child", -100],
          ["//:grandchild", Number.NaN]
        ])
      })
    ).toEqual(expected)
  })

  it("orders runnable ordinary targets by longest remaining-duration dependency chain", async () => {
    const graph = [
      target("//:short"),
      target("//:standalone"),
      target("//:lib"),
      target("//:mid", "//:lib"),
      target("//:slow", "//:mid")
    ]
    const durations = new Map([
      ["//:short", 50],
      ["//:standalone", 1_500],
      ["//:lib", 10],
      ["//:mid", 500],
      ["//:slow", 2_000]
    ])
    // Chains: lib=2510, mid=2500, slow=2000, standalone=1500, short=50.
    // Even after lib completes and pushes mid to the back of ready, mid (2500) and slow (2000) preempt standalone.
    expect(await runSerialOrder(graph, { durations })).toEqual([
      "//:lib",
      "//:mid",
      "//:slow",
      "//:standalone",
      "//:short"
    ])
  })

  it("propagates durations through unmeasured prerequisites and keeps unmeasured order stable", async () => {
    const graph = [
      target("//:unmeasured-first"),
      target("//:fast"),
      target("//:unmeasured-second"),
      target("//:unmeasured-prep"),
      target("//:slow-leaf", "//:unmeasured-prep")
    ]
    const durations = new Map([
      ["//:fast", 200],
      ["//:slow-leaf", 5_000]
    ])
    expect(await runSerialOrder(graph, { durations })).toEqual([
      "//:unmeasured-prep",
      "//:slow-leaf",
      "//:fast",
      "//:unmeasured-first",
      "//:unmeasured-second"
    ])
  })

  it("honors explicit predictive priority before remaining chains and breaks ties deterministically", async () => {
    const graph = [
      target("//:unpri-huge"),
      target("//:pri-low-long"),
      target("//:pri-high-short"),
      target("//:pri-tie-short"),
      target("//:pri-tie-chain"),
      target("//:chain-leaf", "//:pri-tie-chain"),
      target("//:tie-first"),
      target("//:tie-second")
    ]
    const priority = new Map([
      ["//:pri-low-long", 1],
      ["//:pri-high-short", 2],
      ["//:pri-tie-short", 2],
      ["//:pri-tie-chain", 2]
    ])
    const durations = new Map([
      ["//:unpri-huge", 10_000],
      ["//:pri-low-long", 5_000],
      ["//:pri-high-short", 10],
      ["//:pri-tie-short", 5],
      ["//:pri-tie-chain", 10],
      ["//:chain-leaf", 1_000],
      ["//:tie-first", 500],
      ["//:tie-second", 500]
    ])
    expect(await runSerialOrder(graph, { priority, durations })).toEqual([
      "//:pri-tie-chain",
      "//:pri-high-short",
      "//:pri-tie-short",
      "//:pri-low-long",
      "//:unpri-huge",
      "//:chain-leaf",
      "//:tie-first",
      "//:tie-second"
    ])
  })

  it("keeps parallelism saturated and dispatches the longest remaining chains first under bounded jobs", async () => {
    const work = controlledWorkers()
    const graph = [
      target("//:pkg-c:lint"),
      target("//:pkg-b:lint"),
      target("//:pkg-a:lib"),
      target("//:pkg-a:test", "//:pkg-a:lib")
    ]
    const durations = new Map([
      ["//:pkg-c:lint", 200],
      ["//:pkg-b:lint", 300],
      ["//:pkg-a:lib", 50],
      ["//:pkg-a:test", 1_200]
    ])
    const done = Effect.runPromise(scheduleEffect(graph, 2, work.runOne, undefined, { durations }))
    await tick()
    // Starts the critical chain root (1250ms) alongside the heaviest independent check (300ms).
    expect(work.running()).toEqual(["//:pkg-a:lib", "//:pkg-b:lint"])

    work.settle("//:pkg-a:lib")
    await work.waitForStart("//:pkg-a:test")
    // Newly unblocked test (1200ms) immediately takes the freed slot ahead of pkg-c:lint (200ms).
    expect(work.running()).toEqual(["//:pkg-b:lint", "//:pkg-a:test"])

    work.settle("//:pkg-b:lint")
    await work.waitForStart("//:pkg-c:lint")
    expect(work.running()).toEqual(["//:pkg-a:test", "//:pkg-c:lint"])

    work.settle("//:pkg-c:lint")
    work.settle("//:pkg-a:test")
    await done
    expect(work.started).toEqual(["//:pkg-a:lib", "//:pkg-b:lint", "//:pkg-a:test", "//:pkg-c:lint"])
  })

  it("adds host barriers to declared barriers without selecting new work or bypassing dependencies", async () => {
    const work = controlledWorkers()
    const barriers = new Set(["//:snapshot", "//:absent"])
    const graph = [exclusive("//:own"), target("//:snapshot"), target("//:after", "//:snapshot"), target("//:read")]
    const done = Effect.runPromise(scheduleEffect(graph, 2, work.runOne, undefined, {
      exclusiveLabels: barriers,
      priority: new Map([["//:snapshot", 100]])
    }))
    await tick()
    expect(work.running()).toEqual(["//:read"])
    barriers.clear()
    work.settle("//:read")
    await work.waitForStart("//:own")
    expect(work.running()).toEqual(["//:own"])
    work.settle("//:own")
    await work.waitForStart("//:snapshot")
    expect(work.running()).toEqual(["//:snapshot"])
    work.settle("//:snapshot")
    await work.waitForStart("//:after")
    work.settle("//:after")
    await done
    expect(work.started).toEqual(["//:read", "//:own", "//:snapshot", "//:after"])
  })

  it("preserves exclusive barriers and exclusive queue order regardless of durations or priority", async () => {
    const work = controlledWorkers()
    const graph = [
      exclusive("//:exc-first"),
      exclusive("//:exc-second"),
      target("//:ordinary-short"),
      target("//:ordinary-long"),
      target("//:prep"),
      exclusive("//:exc-after-prep", "//:prep"),
      target("//:post", "//:exc-after-prep")
    ]
    const durations = new Map([
      ["//:exc-first", 10],
      ["//:exc-second", 500_000],
      ["//:ordinary-short", 20],
      ["//:ordinary-long", 400],
      ["//:prep", 10],
      ["//:exc-after-prep", 5_000],
      ["//:post", 100]
    ])
    const priority = new Map([
      ["//:exc-first", 100],
      ["//:exc-second", 200]
    ])
    const done = Effect.runPromise(scheduleEffect(graph, 2, work.runOne, undefined, { priority, durations }))
    await tick()
    // Ready ordinary targets drain first in chain order: prep (5110) and ordinary-long (400).
    expect(work.running()).toEqual(["//:prep", "//:ordinary-long"])

    work.settle("//:prep")
    await work.waitForStart("//:ordinary-short")
    // Even though exc-after-prep is now ready with 5100ms, ordinary-short must still drain first.
    expect(work.running()).toEqual(["//:ordinary-long", "//:ordinary-short"])

    work.settle("//:ordinary-long")
    await tick()
    // A free slot never admits an exclusive target while ordinary-short is still running.
    expect(work.running()).toEqual(["//:ordinary-short"])

    work.settle("//:ordinary-short")
    await work.waitForStart("//:exc-first")
    // Exclusive targets run alone in their ready order without duration or priority reordering.
    expect(work.running()).toEqual(["//:exc-first"])

    work.settle("//:exc-first")
    await work.waitForStart("//:exc-second")
    expect(work.running()).toEqual(["//:exc-second"])

    work.settle("//:exc-second")
    await work.waitForStart("//:exc-after-prep")
    expect(work.running()).toEqual(["//:exc-after-prep"])

    work.settle("//:exc-after-prep")
    await work.waitForStart("//:post")
    expect(work.running()).toEqual(["//:post"])

    work.settle("//:post")
    await done
    expect(work.started).toEqual([
      "//:prep",
      "//:ordinary-long",
      "//:ordinary-short",
      "//:exc-first",
      "//:exc-second",
      "//:exc-after-prep",
      "//:post"
    ])
  })

  it("never dispatches a blocked target before all of its dependencies settle", async () => {
    const work = controlledWorkers()
    const graph = [
      target("//:dep-fast"),
      target("//:dep-slow"),
      target("//:blocked", "//:dep-fast", "//:dep-slow"),
      target("//:independent")
    ]
    const durations = new Map([
      ["//:dep-fast", 10],
      ["//:dep-slow", 200],
      ["//:blocked", 50_000],
      ["//:independent", 500]
    ])
    const priority = new Map([["//:blocked", 999]])
    const done = Effect.runPromise(scheduleEffect(graph, 2, work.runOne, undefined, { priority, durations }))
    await tick()
    // dep-slow (50200) and dep-fast (50010) start before independent (500); blocked waits on both.
    expect(work.running()).toEqual(["//:dep-slow", "//:dep-fast"])

    work.settle("//:dep-fast")
    await work.waitForStart("//:independent")
    expect(work.running()).toEqual(["//:dep-slow", "//:independent"])
    expect(work.started).not.toContain("//:blocked")

    work.settle("//:dep-slow")
    await work.waitForStart("//:blocked")
    expect(work.running()).toEqual(["//:independent", "//:blocked"])

    work.settle("//:independent")
    work.settle("//:blocked")
    await done
  })

  it("preserves fail-fast stop semantics and interrupts in-flight targets under duration ordering", async () => {
    const work = controlledWorkers()
    let stopped = false
    const graph = [
      target("//:short"),
      target("//:long"),
      target("//:mid"),
      target("//:after-long", "//:long")
    ]
    const durations = new Map([
      ["//:short", 10],
      ["//:mid", 50],
      ["//:long", 1_000],
      ["//:after-long", 500]
    ])
    const done = Effect.runPromise(scheduleEffect(
      graph,
      2,
      work.runOne,
      undefined,
      { durations, stop: () => stopped }
    ))
    await tick()
    expect(work.running()).toEqual(["//:long", "//:mid"])
    stopped = true
    work.settle("//:mid")
    await done
    expect(work.finished).toEqual(["//:mid"])
    expect(work.interrupted).toEqual(["//:long"])
    expect(work.started).toEqual(["//:long", "//:mid"])
  })

  it("snapshots timing data up front so mutating the input map mid-run has no effect", async () => {
    const work = controlledWorkers()
    const graph = [
      target("//:a"),
      target("//:b"),
      target("//:c")
    ]
    const durations = new Map([
      ["//:a", 10],
      ["//:b", 500],
      ["//:c", 200]
    ])
    const done = Effect.runPromise(scheduleEffect(graph, 1, work.runOne, undefined, { durations }))
    await work.waitForStart("//:b")
    durations.set("//:a", 999_999)
    durations.clear()
    work.settle("//:b")
    await work.waitForStart("//:c")
    work.settle("//:c")
    await work.waitForStart("//:a")
    work.settle("//:a")
    await done
    expect(work.started).toEqual(["//:b", "//:c", "//:a"])
  })
})
