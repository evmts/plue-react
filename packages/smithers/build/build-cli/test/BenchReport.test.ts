import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { describe, expect, it } from "vitest"
import * as Affected from "../src/Affected.ts"
import * as Ansi from "../src/Ansi.ts"
import * as BenchReport from "../src/BenchReport.ts"

describe("BenchReport", () => {
  it("parses Vitest 5 verbose benchmark tables and strips ANSI sequences", () => {
    const sample = [
      "\u001b[32m ✓ \u001b[39m|bench| test/BranchProjection.bench.ts > BranchProjection > rebuild 10,000 ordered chat commands 5462ms",
      "   name          hz      min     max     mean      p75     p99    p995    p999      rme  samples",
      "   project  19.2962  16.1848  201.76  72.0312  91.2551  186.17  193.96  200.20  ±14.11%       64",
      " · fast     1,234.5   0.7100  1.4000   0.8100   0.8500  1.1200  1.2000  1.3500   ±1.20%      500  fastest"
    ].join("\n")

    const rows = BenchReport.parse(sample)
    expect(rows).toEqual([
      {
        suite: "BranchProjection > rebuild 10,000 ordered chat commands",
        name: "project",
        hz: 19.2962,
        minMs: 16.1848,
        maxMs: 201.76,
        meanMs: 72.0312,
        p75Ms: 91.2551,
        p99Ms: 186.17,
        rme: "±14.11%",
        samples: 64
      },
      {
        suite: "BranchProjection > rebuild 10,000 ordered chat commands",
        name: "fast",
        hz: 1234.5,
        minMs: 0.71,
        maxMs: 1.4,
        meanMs: 0.81,
        p75Ms: 0.85,
        p99Ms: 1.12,
        rme: "±1.20%",
        samples: 500,
        note: "fastest"
      }
    ])
  })

  it("omits malformed and overflowing measurements without dropping other values in the row", () => {
    const rows = BenchReport.parse([
      "name  hz min max mean p75 p99 rme samples",
      "partial  1,23.4 0.2 1.1 0.5 0.7 1.0 ±1% ,",
      `broken  . .. , 1..2 ,2 3,4 ±3% ${"9".repeat(310)}`,
      "zero  0 0 0 0 0 0 ±0% 1,000"
    ].join("\n"))
    expect(rows).toEqual([
      { name: "partial", minMs: 0.2, maxMs: 1.1, meanMs: 0.5, p75Ms: 0.7, p99Ms: 1, rme: "±1%" },
      { name: "broken", rme: "±3%" },
      { name: "zero", hz: 0, minMs: 0, maxMs: 0, meanMs: 0, p75Ms: 0, p99Ms: 0, rme: "±0%", samples: 1000 }
    ])
  })

  it("ends a table at a blank line and preserves nanosecond timings", () => {
    const benchmarks = BenchReport.parse([
      "name  hz min max mean p75 p99 rme samples",
      "lookup  4000000 0.0001 0.0005 0.00025 0.0003 0.0004 ±1% 120",
      "",
      "unrelated  1 1 1 1 1 1 ±1% 1"
    ].join("\n"))
    expect(benchmarks.map((row) => row.name)).toEqual(["lookup"])
    const table = BenchReport.format([{ label: "//pkg:bench", status: "ran", benchmarks }], Ansi.none)
    expect(table).toContain("250ns")
    expect(table).toContain("400ns")
  })

  it("parses BENCH_METRIC JSON lines and ignores malformed entries", () => {
    const sample = [
      "BENCH_METRIC not-json",
      "BENCH_METRIC {\"suite\":\"startup\",\"name\":\"boot\",\"hz\":42.5,\"meanMs\":23.5,\"p99Ms\":31.2,\"samples\":20}",
      "BENCH_METRIC {\"name\":\"\"}"
    ].join("\n")

    expect(BenchReport.parse(sample)).toEqual([
      {
        suite: "startup",
        name: "boot",
        hz: 42.5,
        meanMs: 23.5,
        p99Ms: 31.2,
        samples: 20
      }
    ])
  })

  it("extracts stdout and formats a unified table for live and cached results", () => {
    expect(BenchReport.stdoutOf({ exitCode: 0, stdout: "hello", stderr: "" })).toBe("hello")
    expect(BenchReport.stdoutOf({ _tag: "CacheValue", value: { exitCode: 0, stdout: "cached-out", stderr: "" } }))
      .toBe("cached-out")
    expect(BenchReport.stdoutOf({ kind: "evidence", reads: [], result: { value: { stdout: "evidenced-out" } } }))
      .toBe("evidenced-out")
    expect(BenchReport.stdoutOf(null)).toBeUndefined()
    expect(BenchReport.format([{ label: "//pkg:bench", status: "ran" }])).toBeUndefined()

    const table = BenchReport.format([
      {
        label: "//packages/a:bench",
        status: "ran",
        benchmarks: [{
          suite: "core",
          name: "encode",
          hz: 125_000,
          meanMs: 0.008,
          p99Ms: 0.012,
          rme: "±0.50%",
          samples: 1000
        }]
      },
      {
        label: "//packages/b:bench",
        status: "hit",
        benchmarks: [{ name: "boot", hz: 5.5, meanMs: 180, p99Ms: 240, samples: 10 }]
      }
    ], Ansi.none)

    expect(table).toBeDefined()
    expect(table).toContain("TARGET")
    expect(table).toContain("//packages/a:bench")
    expect(table).toContain("core :: encode")
    expect(table).toContain("8.0µs")
    expect(table).toContain("live")
    expect(table).toContain("//packages/b:bench")
    expect(table).toContain("cached")
  })

  it("loads baselines, computes deltas, flags regressions, and renders the DELTA column", () => {
    const baseline = BenchReport.loadBaseline({
      version: 1,
      results: [
        {
          label: "//packages/a:bench",
          status: "ran",
          benchmarks: [
            { suite: "core", name: "big-win", hz: 100, meanMs: 10 },
            { suite: "core", name: "medium-win", hz: 200, meanMs: 5 },
            { suite: "core", name: "small-win", hz: 100, meanMs: 10 },
            { suite: "core", name: "steady", hz: 100, meanMs: 10 },
            { suite: "core", name: "regressed", hz: 100, meanMs: 10 },
            { name: "latency-only", meanMs: 20 }
          ]
        }
      ]
    })
    expect(baseline).toHaveLength(1)
    expect(BenchReport.loadBaseline(baseline)).toEqual(baseline)
    expect(() => BenchReport.loadBaseline({ invalid: true })).toThrow(/baseline/i)

    const current: ReadonlyArray<BenchReport.TargetBenchmarks> = [
      {
        label: "//packages/a:bench",
        status: "ran",
        benchmarks: [
          { suite: "core", name: "big-win", hz: 1200, meanMs: 0.83 },
          { suite: "core", name: "medium-win", hz: 400, meanMs: 2.5 },
          { suite: "core", name: "small-win", hz: 120, meanMs: 8.3 },
          { suite: "core", name: "steady", hz: 101, meanMs: 9.9 },
          { suite: "core", name: "regressed", hz: 75, meanMs: 13.3 },
          { name: "latency-only", meanMs: 10 },
          { suite: "core", name: "brand-new", hz: 500, meanMs: 2 }
        ]
      }
    ]

    const deltas = BenchReport.compare(current, baseline)
    expect(deltas.map((delta) => [delta.benchmark, delta.status])).toEqual([
      ["core :: big-win", "faster"],
      ["core :: medium-win", "faster"],
      ["core :: small-win", "faster"],
      ["core :: steady", "same"],
      ["core :: regressed", "slower"],
      ["latency-only", "faster"],
      ["core :: brand-new", "new"]
    ])
    expect(deltas.find((delta) => delta.benchmark === "latency-only")?.speedupRatio).toBe(2)

    expect(BenchReport.regressions(deltas, 20).map((delta) => delta.benchmark)).toEqual(["core :: regressed"])
    expect(BenchReport.regressions(deltas, 25)).toEqual([])

    const table = BenchReport.format(current, Ansi.none, baseline)
    expect(table).toBeDefined()
    expect(table).toContain("DELTA")
    expect(table).toContain("+12.0x")
    expect(table).toContain("+2.00x")
    expect(table).toContain("+20.0%")
    expect(table).toContain("~+1.0%")
    expect(table).toContain("-25.0%")
    expect(table).toContain("new")

    const colored = BenchReport.format(current, Ansi.colors, baseline)
    expect(colored).toBeDefined()
    expect(Ansi.strip(colored!)).toBe(table)
  })
})

describe("Affected.changedPaths jj workspace support", () => {
  it("uses jj diff when .jj exists without .git", async () => {
    const dir = await Fs.mkdtemp(Path.join(Os.tmpdir(), "smthrs-jj-affected-"))
    try {
      await Fs.mkdir(Path.join(dir, ".jj"))
      const calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = []
      const paths = await Affected.changedPaths(
        dir,
        { base: "HEAD" },
        async (request) => {
          calls.push({ command: request.command, args: request.args })
          request.stdout?.("\"packages/b/src/index.ts\"\0\"packages/a/src/index.ts\"\0\"packages/a/src/index.ts\"\0")
          return 0
        }
      )
      expect(calls).toEqual([
        {
          command: "jj",
          args: [
            "--no-pager",
            "--color=never",
            "diff",
            "--template",
            "if(status == \"renamed\", json(source.path()) ++ \"\\0\") ++ json(path) ++ \"\\0\"",
            "--from=@-",
            "--to=@"
          ]
        }
      ])
      expect(paths).toEqual(["packages/a/src/index.ts", "packages/b/src/index.ts"])
    } finally {
      await Fs.rm(dir, { recursive: true, force: true })
    }
  })
})
