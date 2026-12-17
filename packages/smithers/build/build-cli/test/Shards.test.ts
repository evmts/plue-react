/**
 * The rule behind `--shard`: parsing, the label hash both `smthrs` and
 * `smithers-ci` use, timing-balanced shard selection, and the measured-duration
 * split shared with `ci --remote`.
 */
import * as Scheduler from "@smthrs/targets/Scheduler"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type * as Executor from "../src/Executor.ts"
import * as Shards from "../src/internal/Shards.ts"
import type * as Planner from "../src/Planner.ts"

const target = (label: string, dependencies: ReadonlyArray<string> = []): Planner.PlannedTarget => ({
  label,
  target: "ShardTest",
  kinds: ["test"],
  attrs: {},
  dependencies,
  declaredInputs: [],
  declaredOutputs: undefined,
  cacheable: false,
  cacheLookup: "not-wired",
  wouldRun: true,
  keyMaterial: { body: label, inputs: null, layers: [], capabilities: [] },
  keyPreview: label
})

const results = (rows: ReadonlyArray<Readonly<Record<string, unknown>>>): string =>
  JSON.stringify({ ok: true, results: rows, version: 1 })

/**
 * The label and shard pairs `smithers-ci` tests its `Shard` contract with.
 * Both packages read this one file, so the two rules cannot disagree.
 */
const pairs = (JSON.parse(
  readFileSync(new URL("../../../../ci/test/fixtures/shard-labels.json", import.meta.url), "utf8")
) as {
  readonly cases: ReadonlyArray<{ readonly label: string; readonly count: number; readonly shard: number }>
}).cases

describe("Shards.parse", () => {
  it.each([["0/1", 0, 1], ["2/6", 2, 6], ["1023/1024", 1023, 1024]])("reads %s", (text, index, count) => {
    expect(Shards.parse(text)).toEqual({ index, count })
  })

  it.each(["", "2", "2/2", "3/2", "0/0", "1/0", "0/1025", "01/2", "0/02", "1/2/3", "a/b", "-1/2", "1.5/2", " 0/2"])(
    "refuses %j",
    (text) => {
      expect(() => Shards.parse(text)).toThrow(
        `--shard expects <index>/<count> with 0 <= index < count <= 1024, received ${JSON.stringify(text)}`
      )
    }
  )
})

describe("Shards.shardOf", () => {
  it("covers labels of several counts, including ones outside ASCII", () => {
    expect(new Set(pairs.map((pair) => pair.count)).size).toBeGreaterThanOrEqual(5)
    expect(pairs.some((pair) => pair.label.includes("🚀"))).toBe(true)
  })

  it.each(pairs)("puts $label in shard $shard of $count", ({ count, label, shard }) => {
    expect(Shards.shardOf(label, count)).toBe(shard)
  })
})

describe("Shards.measure", () => {
  it("keeps the durations of targets that ran, and lets a later document win", () => {
    const measured = new Map<string, number>()
    Shards.measure(
      "first.json",
      results([
        { label: "//:ran", status: "ran", durationMs: 40 },
        { label: "//:failed", status: "failed", durationMs: 30 },
        { label: "//:hit", status: "hit", durationMs: 1 },
        { label: "//:skipped", status: "skipped", durationMs: 0 },
        { label: "//:cancelled", status: "cancelled" }
      ]),
      measured
    )
    Shards.measure("second.json", results([{ label: "//:ran", status: "ran", durationMs: 90 }]), measured)
    expect([...measured]).toEqual([["//:ran", 90], ["//:failed", 30]])
  })

  it("reads committed durationMs maps, mixes with results files, and lets later documents win", () => {
    const measured = new Map<string, number>()
    Shards.measure(
      "timings.json",
      JSON.stringify({
        sources: ["ci"],
        method: "median",
        durationMs: { "//:a": 120, "//:b": 45, "//:zero": 0 },
        unmeasuredTargets: ["//:manual"]
      }),
      measured
    )
    Shards.measure("override.json", results([{ label: "//:b", status: "ran", durationMs: 80 }]), measured)
    Shards.measure("latest.json", JSON.stringify({ durationMs: { "//:a": 200 } }), measured)
    Shards.measure("empty.json", JSON.stringify({ durationMs: {} }), measured)
    expect([...measured]).toEqual([["//:a", 200], ["//:b", 80], ["//:zero", 0]])
  })

  it.each([
    ["{", /^t\.json: timings are not JSON \(/],
    ["[]", /^t\.json: timings need a results array, as --results-file writes$/],
    ["null", /^t\.json: timings need a results array, as --results-file writes$/],
    ["{}", /^t\.json: timings need a results array, as --results-file writes$/],
    [JSON.stringify({ results: {} }), /^t\.json: timings need a results array, as --results-file writes$/],
    [JSON.stringify({ durationMs: [] }), /^t\.json: durationMs must be an object mapping labels to milliseconds$/],
    [JSON.stringify({ durationMs: null }), /^t\.json: durationMs must be an object mapping labels to milliseconds$/],
    [
      JSON.stringify({ durationMs: { "//:a": "10" } }),
      /^t\.json: durationMs\["\/\/:a"\] needs a duration in milliseconds$/
    ],
    [
      JSON.stringify({ durationMs: { "//:a": -1 } }),
      /^t\.json: durationMs\["\/\/:a"\] needs a duration in milliseconds$/
    ],
    [
      `{"durationMs":{"//:a":1e999}}`,
      /^t\.json: durationMs\["\/\/:a"\] needs a duration in milliseconds$/
    ],
    [results([1 as never]), /^t\.json: results\[0\] is not an object$/],
    [results([{ label: 1, status: "ran" }]), /^t\.json: results\[0\] needs a label and a status$/],
    [results([{ label: "//:a", status: 1 }]), /^t\.json: results\[0\] needs a label and a status$/],
    [
      results([{ label: "//:ok", status: "ran", durationMs: 1 }, { label: "//:a", status: "ran" }]),
      /^t\.json: results\[1\] \(\/\/:a\) needs a duration in milliseconds$/
    ],
    [
      results([{ label: "//:a", status: "failed", durationMs: -1 }]),
      /^t\.json: results\[0\] \(\/\/:a\) needs a duration in milliseconds$/
    ],
    [
      `{"results":[{"label":"//:a","status":"ran","durationMs":1e999}]}`,
      /^t\.json: results\[0\] \(\/\/:a\) needs a duration in milliseconds$/
    ]
  ])("refuses %j", (content, message) => {
    expect(() => Shards.measure("t.json", content, new Map())).toThrow(message)
  })
})

describe("Shards.split", () => {
  it("places the longest roots first, each on the lightest part, and keeps plan order within a part", () => {
    const measured = new Map([["//:a", 10], ["//:b", 70], ["//:c", 30], ["//:d", 40], ["//:e", 20]])
    // 70 alone, then 40 and 30 together; 20 meets a 70-70 tie, which the first part wins; 10 goes to the second.
    expect(Shards.split(["//:a", "//:b", "//:c", "//:d", "//:e"], measured, 2)).toEqual([
      ["//:b", "//:e"],
      ["//:a", "//:c", "//:d"]
    ])
  })

  it("weighs an unmeasured root as the measured roots' median", () => {
    const measured = new Map([["//:long", 100], ["//:mid", 50], ["//:short", 10], ["//:elsewhere", 100_000]])
    // //:new weighs 50, the median of this plan's three measured roots; a label outside the plan moves nothing.
    expect(Shards.split(["//:new", "//:short", "//:mid", "//:long"], measured, 2)).toEqual([
      ["//:short", "//:long"],
      ["//:new", "//:mid"]
    ])
  })

  it("splits unmeasured roots evenly by label, and gives a zero duration a weight", () => {
    expect(Shards.split(["//:d", "//:c", "//:b", "//:a"], new Map(), 2)).toEqual([["//:c", "//:a"], ["//:d", "//:b"]])
    const zeros = new Map([["//:a", 0], ["//:b", 0], ["//:c", 0], ["//:d", 0]])
    expect(Shards.split(["//:a", "//:b", "//:c", "//:d"], zeros, 2)).toEqual([["//:a", "//:c"], ["//:b", "//:d"]])
  })

  it("leaves parts empty when there are fewer roots than parts", () => {
    expect(Shards.split(["//:a"], new Map(), 3)).toEqual([["//:a"], [], []])
    expect(Shards.split([], new Map(), 2)).toEqual([[], []])
  })

  it("covers every root exactly once", () => {
    const roots = Array.from({ length: 37 }, (_, index) => `//pkg:t${index}`)
    const measured = new Map(roots.map((root, index) => [root, (index * 7919) % 101]))
    const parts = Shards.split(roots, measured, 5)
    expect(parts.flat().sort()).toEqual([...roots].sort())
    const totals = parts.map((part) => part.reduce((sum, root) => sum + Math.max(1, measured.get(root)!), 0))
    // Longest-first placement never leaves two parts further apart than the longest root.
    expect(Math.max(...totals) - Math.min(...totals)).toBeLessThanOrEqual(100)
  })
})

describe("Shards.orderLongestFirst", () => {
  it("orders measured roots longest first with median fallback and deterministic tie-breakers", () => {
    const measured = new Map([["//:short", 10], ["//:mid", 50], ["//:long", 200], ["//:outside", 99_999]])
    expect(
      Shards.orderLongestFirst(["//:short", "//:unmeasured", "//:mid", "//:long", "//:short"], measured)
    ).toEqual(["//:long", "//:mid", "//:unmeasured", "//:short"])
  })

  it("uses fallback structural estimates when unmeasured and as a tie-breaker", () => {
    const fallback = new Map([["//:a", 2], ["//:b", 6], ["//:c", 6], ["//:d", 1]])
    expect(Shards.orderLongestFirst(["//:d", "//:a", "//:c", "//:b"], new Map(), fallback)).toEqual([
      "//:b",
      "//:c",
      "//:a",
      "//:d"
    ])
    const measured = new Map([["//:a", 50], ["//:d", 50]])
    expect(Shards.orderLongestFirst(["//:d", "//:a", "//:c", "//:b"], measured, fallback)).toEqual([
      "//:b",
      "//:c",
      "//:a",
      "//:d"
    ])
  })

  it("returns an empty array for empty roots", () => {
    expect(Shards.orderLongestFirst([], new Map())).toEqual([])
  })
})

describe("Shards.select", () => {
  // Among two shards, shard 0 owns //:shared, //:lib, //:a and //:c; shard 1 owns //:b and //:only-c.
  const plan: Executor.MergedPlan = {
    roots: ["//:a", "//:b", "//:c"],
    targets: [
      target("//:shared"),
      target("//:lib", ["//:shared"]),
      target("//:a", ["//:lib"]),
      target("//:b", ["//:shared"]),
      target("//:only-c"),
      target("//:c", ["//:only-c"])
    ],
    edges: [
      { from: "//:shared", to: "//:lib" },
      { from: "//:lib", to: "//:a" },
      { from: "//:shared", to: "//:b" },
      { from: "//:only-c", to: "//:c" }
    ],
    warnings: ["kept"]
  }
  const labels = plan.targets.map((entry) => entry.label)

  it("keeps the targets a shard owns and exactly their dependency closure, in plan order", () => {
    expect(labels.map((label) => Shards.shardOf(label, 2))).toEqual([0, 0, 0, 1, 1, 0])
    // Shard 0 also builds //:only-c for //:c: shard 1 owns it, and only the cache can spare the work.
    const first = Shards.select(plan, { index: 0, count: 2 })
    expect(first.roots).toEqual(["//:shared", "//:lib", "//:a", "//:c"])
    expect(first.targets.map((entry) => entry.label)).toEqual(["//:shared", "//:lib", "//:a", "//:only-c", "//:c"])
    expect(first.edges).toEqual([
      { from: "//:shared", to: "//:lib" },
      { from: "//:lib", to: "//:a" },
      { from: "//:only-c", to: "//:c" }
    ])
    expect(first.warnings).toEqual(["kept"])

    const second = Shards.select(plan, { index: 1, count: 2 })
    expect(second.roots).toEqual(["//:b", "//:only-c"])
    expect(second.targets.map((entry) => entry.label)).toEqual(["//:shared", "//:b", "//:only-c"])
    expect(second.edges).toEqual([{ from: "//:shared", to: "//:b" }])
  })

  it.each([1, 2, 3, 5, 8, 64])("gives every planned label exactly one of %i shards", (count) => {
    const owned = Array.from({ length: count }, (_, index) => Shards.select(plan, { index, count }).roots).flat()
    expect(owned.sort()).toEqual([...labels].sort())
  })

  it("is the whole plan as one shard of one, and nothing as a shard that owns no label", () => {
    expect(Shards.select(plan, { index: 0, count: 1 })).toEqual({ ...plan, roots: labels })
    const empty = Array.from({ length: 64 }, (_, index) => index).find((index) =>
      labels.every((label) => Shards.shardOf(label, 64) !== index)
    )!
    expect(Shards.select(plan, { index: empty, count: 64 })).toEqual({
      roots: [],
      targets: [],
      edges: [],
      warnings: ["kept"]
    })
  })

  it("balances shards by measured durations with median fallback, stable tie-breaks, and full closure", () => {
    // Under the default hash, shard 0 owns both //:a and //:c. With timings,
    // Shard 0 owns the shared prerequisite and lib. Shard 1 needs the
    // shared prerequisite too, but has no reason to build lib.
    const measured = new Map([["//:a", 100], ["//:c", 90], ["//:b", 20], ["//:lib", 10], ["//:shared", 5]])
    const first = Shards.select(plan, { index: 0, count: 2 }, measured)
    expect(first.roots).toEqual(["//:shared", "//:lib", "//:a"])
    expect(first.targets.map((entry) => entry.label)).toEqual(["//:shared", "//:lib", "//:a"])
    expect(first.edges).toEqual([
      { from: "//:shared", to: "//:lib" },
      { from: "//:lib", to: "//:a" }
    ])
    expect(first.warnings).toEqual(["kept"])

    const second = Shards.select(plan, { index: 1, count: 2 }, measured)
    expect(second.roots).toEqual(["//:b", "//:only-c", "//:c"])
    expect(second.targets.map((entry) => entry.label)).toEqual(["//:shared", "//:b", "//:only-c", "//:c"])
    expect(second.edges).toEqual([
      { from: "//:shared", to: "//:b" },
      { from: "//:only-c", to: "//:c" }
    ])

    // Reversing measured map insertion order yields identical shard assignments.
    const reversed = new Map([...measured].reverse())
    expect(Shards.select(plan, { index: 0, count: 2 }, reversed)).toEqual(first)
    expect(Shards.select(plan, { index: 1, count: 2 }, reversed)).toEqual(second)

    // selectPackage applies the exact same timing-balanced closure rule.
    const packagePlan = {
      roots: plan.roots,
      workList: plan.targets as never,
      nodes: new Map(),
      closures: new Map(),
      installedTrees: new Map()
    }
    expect(Shards.selectPackage(packagePlan, { index: 0, count: 2 }, measured).roots).toEqual(first.roots)
    expect(Shards.selectPackage(packagePlan, { index: 1, count: 2 }, measured).workList.map((node) => node.label))
      .toEqual(second.targets.map((entry) => entry.label))
  })

  it("falls back deterministically when no planned label appears in measured timings", () => {
    const unrelated = new Map([["//:elsewhere", 99_999]])
    expect(Shards.select(plan, { index: 0, count: 2 }, unrelated).roots).toEqual(["//:a", "//:only-c", "//:c"])
    expect(Shards.select(plan, { index: 1, count: 2 }, unrelated).roots).toEqual(["//:shared", "//:lib", "//:b"])
  })

  it.each([1, 2, 3, 5, 9, 64])("covers every planned label exactly once across %i timing-balanced shards", (count) => {
    const measured = new Map([["//:a", 100], ["//:c", 90], ["//:b", 20], ["//:lib", 10]])
    const owned = Array.from({ length: count }, (_, index) => Shards.select(plan, { index, count }, measured).roots)
      .flat()
    expect(owned.sort()).toEqual([...labels].sort())
  })

  it("falls back to split for dependency-free, cyclic, and over-budget graphs, breaking closure ties by label", () => {
    const independent: Executor.MergedPlan = {
      roots: ["//:a", "//:b", "//:c"],
      targets: [target("//:a"), target("//:b"), target("//:c")],
      edges: [],
      warnings: []
    }
    const measured = new Map([["//:a", 100], ["//:b", 80], ["//:c", 20]])
    expect(Shards.select(independent, { index: 0, count: 2 }, measured).roots).toEqual(["//:a"])
    expect(Shards.select(independent, { index: 1, count: 2 }, measured).roots).toEqual(["//:b", "//:c"])

    // Equal closure costs break deterministically by code-unit label order.
    const tied: Executor.MergedPlan = {
      roots: ["//:z", "//:a"],
      targets: [target("//:base"), target("//:z", ["//:base"]), target("//:a", ["//:base"])],
      edges: [
        { from: "//:base", to: "//:z" },
        { from: "//:base", to: "//:a" }
      ],
      warnings: []
    }
    const tiedMeasured = new Map([["//:base", 10], ["//:z", 50], ["//:a", 50]])
    expect(Shards.select(tied, { index: 0, count: 2 }, tiedMeasured).roots).toEqual(["//:base", "//:a"])
    expect(Shards.select(tied, { index: 1, count: 2 }, tiedMeasured).roots).toEqual(["//:z"])

    // A cycle leaves no unrequired root, falling back cleanly to split.
    const cyclic: Executor.MergedPlan = {
      roots: ["//:x", "//:y"],
      targets: [target("//:x", ["//:y"]), target("//:y", ["//:x"])],
      edges: [
        { from: "//:y", to: "//:x" },
        { from: "//:x", to: "//:y" }
      ],
      warnings: []
    }
    const cyclicMeasured = new Map([["//:x", 40], ["//:y", 30]])
    expect(Shards.select(cyclic, { index: 0, count: 2 }, cyclicMeasured).roots).toEqual(["//:x"])
    expect(Shards.select(cyclic, { index: 1, count: 2 }, cyclicMeasured).roots).toEqual(["//:y"])

    // A dense DAG exceeding the traversal budget falls back deterministically to split.
    const denseLibs = Array.from(
      { length: 100 },
      (_, index) => target(`//dense:lib-${index}`, Array.from({ length: index }, (_, dep) => `//dense:lib-${dep}`))
    )
    const denseTops = Array.from({ length: 210 }, (_, index) => target(`//dense:top-${index}`, ["//dense:lib-99"]))
    const denseTargets = [...denseLibs, ...denseTops]
    const densePlan: Executor.MergedPlan = {
      roots: denseTops.map((entry) => entry.label),
      targets: denseTargets,
      edges: [],
      warnings: []
    }
    const denseMeasured = new Map([["//dense:top-0", 500], ["//dense:lib-0", 10]])
    const expectedParts = Shards.split(denseTargets.map((entry) => entry.label), denseMeasured, 2)
    expect(Shards.select(densePlan, { index: 0, count: 2 }, denseMeasured).roots).toEqual(expectedParts[0])
    expect(Shards.select(densePlan, { index: 1, count: 2 }, denseMeasured).roots).toEqual(expectedParts[1])
  })

  it("spreads heavy targets across nine shards and keeps every dependency closure intact", () => {
    const base = target("//pkg:base")
    const heavy = Array.from({ length: 9 }, (_, index) => target(`//pkg:heavy-${index}`, ["//pkg:base"]))
    const rest = Array.from({ length: 80 }, (_, index) => target(`//pkg:unit-${index}`, ["//pkg:base"]))
    const allTargets = [base, ...heavy, ...rest]
    const ninePlan: Executor.MergedPlan = {
      roots: [...heavy, ...rest].map((entry) => entry.label),
      targets: allTargets,
      edges: [...heavy, ...rest].map((entry) => ({ from: "//pkg:base", to: entry.label })),
      warnings: []
    }
    const measured = new Map<string, number>([
      ["//pkg:base", 500],
      ...heavy.map((entry, index) => [entry.label, 500_000 + index * 50_000] as const),
      // Leave the last five units unmeasured so median fallback is exercised alongside measured work.
      ...rest.slice(0, 75).map((entry, index) => [entry.label, 1_000 + ((index * 7919) % 40_000)] as const)
    ])
    const selected = Array.from({ length: 9 }, (_, index) => Shards.select(ninePlan, { index, count: 9 }, measured))
    expect(selected.flatMap((part) => part.roots).sort()).toEqual(allTargets.map((entry) => entry.label).sort())
    // Each of the nine heavy targets lands on its own shard, and every shard includes //pkg:base in its closure.
    for (const part of selected) {
      expect(part.roots.filter((label) => label.startsWith("//pkg:heavy-"))).toHaveLength(1)
      expect(part.targets.map((entry) => entry.label)).toContain("//pkg:base")
    }
  })
})

describe("shared scheduler", () => {
  it("projects the same owned labels and closure through the CLI with and without timings", () => {
    const targets = [target("base"), target("a", ["base"]), target("b", ["base"])]
    const plan = { targets, roots: ["a", "b"], edges: [], warnings: [] }
    for (
      const timings of [undefined, new Map([["a", 4]]), new Map([["base", Number.MAX_VALUE], ["b", Number.MAX_VALUE]])]
    ) {
      const partition = Scheduler.partition(targets, 2, timings)
      for (const index of [0, 1]) {
        const selected = Shards.select(plan, { index, count: 2 }, timings)
        const { owned, closure } = partition.select(index)
        expect(selected.roots).toEqual(owned)
        expect(selected.targets).toEqual(targets.filter((node) => closure.has(node.label)))
      }
    }
  })
})
