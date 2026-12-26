import { describe, expect, it } from "vitest"
import { groupChronologically, ingestCompletedBefore, toPendingChange } from "../../src/predictive/Chronology.ts"
import type { PredictiveObservation } from "../../src/predictive/Contract.ts"
import { HistoryIndex } from "../../src/predictive/Features.ts"
import {
  commonDirPrefixRatio,
  DAY_MS,
  diceSimilarity,
  directoriesOfPath,
  extensionOfPath,
  extractTargetMetadata,
  FEATURE_COUNT,
  FEATURE_NAMES,
  FI,
  isDocsFile,
  isDocsTarget,
  observationFromLegacyEntry,
  projectOfLabel,
  stemOfPath,
  targetKindPrior,
  tokenizePath,
  vectorFromLegacyFeatures
} from "../../src/predictive/Signals.ts"

const makeObs = (overrides: Partial<PredictiveObservation> = {}): PredictiveObservation => ({
  commit: "c1",
  at: 100 * DAY_MS,
  target: "//packages/core:unit",
  project: "packages/core",
  files: ["packages/core/src/math.ts"],
  attempts: [true],
  failed: false,
  flaky: false,
  durationMs: 1200,
  graphDistance: 0,
  ...overrides
})

describe("Predictive CI signals and causal history index", () => {
  it("retains recent failures through history compaction and expires them after 56 days", () => {
    const index = new HistoryIndex()
    const failure = makeObs({ failed: true, attempts: [false] })
    index.observe(failure)
    for (let i = 1; i <= 300; i++) index.observe(makeObs({ at: failure.at + i, commit: String(i) }))
    const loaded = HistoryIndex.fromSummary(index.toSummary())
    expect(loaded.failedRecently(failure.target, failure.at)).toBe(false)
    expect(loaded.failedRecently(failure.target, failure.at + 56 * DAY_MS)).toBe(true)
    expect(loaded.failedRecently(failure.target, failure.at + 57 * DAY_MS)).toBe(false)
  })

  it("reuses only path facts across targets and invalidates equal-length diffs", () => {
    const index = new HistoryIndex()
    const files = ["lib/billing.ts"]
    const change = { commit: "one", at: 123, files, candidates: [] }
    const billing = { target: "//lib:billing", project: "lib", graphDistance: 0 }
    const other = { ...billing, target: "//lib:other" }
    expect(index.extract(change, billing)[FI.directTestFileMatch]).toBe(1)
    expect(index.extract(change, other)[FI.directTestFileMatch]).toBe(0)
    files[0] = "docs/guide.md"
    expect(index.extract(change, billing)).toEqual(new HistoryIndex().extract(change, billing))
    expect(index.extract(change, billing)[FI.sameProject]).toBe(0)
  })

  it("preserves the order and uniqueness of directory features after slash normalization", () => {
    expect(directoriesOfPath("///")).toEqual(["."])
    expect(directoriesOfPath("a//b/c.ts/")).toEqual(["a/b", "a"])
    expect(directoriesOfPath("/a/b/c/d.ts")).toEqual(["a/b/c", "a/b"])
    expect(directoriesOfPath("a/b/c/d/e.ts")).toEqual(["a/b/c/d", "a/b/c", "a/b"])
  })

  it("updates every job with the current ordered file prefix, including duplicate paths", () => {
    const index = new HistoryIndex()
    const files = Array.from({ length: 65 }, (_, i) => "pkg/src/f" + i + ".ts")
    files[1] = files[0]!
    const first = makeObs({ files, failed: true, attempts: [false] })
    const second = { ...first, target: "//pkg:test" }
    index.observe(first)
    files[64] = "outside/ignored.md"
    index.observe(second)
    files[63] = "other/src/changed.json"
    index.observe({ ...second, commit: "c2" })
    const summary = index.toSummary()
    const pair = (path: string, target: string) => path + "\u0000" + target
    expect(summary.fileTargets[pair(files[0]!, first.target)]!.runs).toBe(2 / 8)
    expect(summary.fileTargets[pair(files[0]!, second.target)]!.runs).toBe(4 / 8)
    expect(summary.fileTargets[pair("pkg/src/f63.ts", second.target)]!.runs).toBe(1 / 8)
    expect(summary.dirTargets[pair("pkg/src", second.target)]!.runs).toBe(2 / 8)
    expect(summary.dirTargets[pair("other/src", second.target)]!.runs).toBe(1 / 8)
    expect(summary.extTargets[pair(".json", second.target)]!.runs).toBe(1)
    expect(summary.extTargets[pair(".md", second.target)]).toBeUndefined()
    expect(summary.fileCommits["outside/ignored.md"]).toBeUndefined()
  })

  it("extracts project, extension, directories, tokens, stems, docs flags and priors", () => {
    expect(FEATURE_NAMES).toHaveLength(FEATURE_COUNT)
    expect(projectOfLabel("//packages/ci:test")).toBe("packages/ci")
    expect(projectOfLabel("//:root")).toBe(".")
    expect(extensionOfPath("packages/ci/src/App.TS")).toBe(".ts")
    expect(extensionOfPath("Makefile")).toBe("(none)")
    expect(extensionOfPath(".gitignore")).toBe("(none)")
    expect(directoriesOfPath("README.md")).toEqual(["."])
    expect(directoriesOfPath("a/b.ts")).toEqual(["a"])
    expect(directoriesOfPath("a/b/c/d.ts")).toEqual(["a/b/c", "a/b"])
    expect(tokenizePath("packages/auth/src/TokenValidator.ts")).toContain("token")
    expect(tokenizePath("packages/auth/src/TokenValidator.ts")).toContain("validator")
    expect(isDocsFile("README.md")).toBe(true)
    expect(isDocsFile("docs/guide/intro.mdx")).toBe(true)
    expect(isDocsFile("packages/a/src/code.ts")).toBe(false)
    expect(isDocsTarget("//packages/ci:docs")).toBe(true)
    expect(isDocsTarget("//packages/ci:check", "markdown")).toBe(true)
    expect(isDocsTarget("//packages/ci:unit")).toBe(false)
    expect(targetKindPrior("//a:docs")).toBe(0.2)
    expect(targetKindPrior("//a:bench")).toBe(0.25)
    expect(targetKindPrior("//a:lint")).toBe(0.45)
    expect(targetKindPrior("//a:typecheck")).toBe(0.65)
    expect(targetKindPrior("//a:e2e")).toBe(0.6)
    expect(targetKindPrior("//a:unit")).toBe(0.75)
    expect(targetKindPrior("//a:other")).toBe(0.55)
    expect(stemOfPath("packages/a/math.test.ts")).toBe("math")
    expect(stemOfPath("root.spec.js")).toBe("root")
    expect(commonDirPrefixRatio("packages/a/src/x.ts", ".")).toBe(0.25)
    expect(commonDirPrefixRatio("packages/a/src/x.ts", "///")).toBe(0.25)
    expect(commonDirPrefixRatio("packages/a/src/x.ts", "packages/a")).toBe(1)
    expect(commonDirPrefixRatio("packages/b/src/x.ts", "packages/a")).toBe(0.5)
    expect(diceSimilarity(new Set(), ["a"])).toBe(0)
    expect(diceSimilarity(new Set(["a"]), [])).toBe(0)
    expect(diceSimilarity(new Set(["a", "b"]), ["b", "c"])).toBe(0.5)
  })

  it("adapts legacy Contract 6 features and ledger entries", () => {
    const vecDocs = vectorFromLegacyFeatures("//pkg:docs", {
      project: "pkg",
      extensions: [".md"],
      graphDistance: 0,
      testCount: 10,
      failureRates: { d7: 0.1, d14: 0.2, d28: 0.3, d56: 0.4 },
      fileChanges: { d3: 1, d14: 3, d56: 7 }
    })
    expect(vecDocs[FI.docsOnlyChange]).toBe(1)
    expect(vecDocs[FI.docsTargetMatch]).toBe(1)
    expect(vecDocs[FI.sameProject]).toBe(1)
    expect(vecDocs[FI.graphReachable]).toBe(1)

    const vecUnreach = vectorFromLegacyFeatures("//pkg:unit", {
      project: "pkg",
      extensions: [".ts"],
      graphDistance: -1,
      testCount: 5,
      failureRates: { d7: 0, d14: 0, d28: 0, d56: 0 },
      fileChanges: { d3: 0, d14: 0, d56: 0 }
    })
    expect(vecUnreach[FI.graphReachable]).toBe(0)
    expect(vecUnreach[FI.graphDistanceNorm]).toBe(1)
    expect(vecUnreach[FI.sameProject]).toBe(0)

    const obs = observationFromLegacyEntry({
      at: 5000,
      row: {
        commit: "abc",
        target: "//pkg:unit",
        attempts: [false],
        failed: true,
        flaky: false,
        features: {
          project: "pkg",
          extensions: [".ts", "(none)"],
          graphDistance: 1,
          testCount: 4,
          failureRates: { d7: 0, d14: 0, d28: 0, d56: 0 },
          fileChanges: { d3: 0, d14: 1, d56: 2 }
        }
      }
    })
    expect(obs.files).toEqual(["file_0.ts", "file_1"])
    expect(obs.durationMs).toBe(1000)
    expect(obs.failed).toBe(true)
  })

  it("enforces strict temporal causality, separates flakes, and roundtrips bounded summaries", () => {
    const index = new HistoryIndex({ maxRecentPerTarget: 4, maxCommitsPerFile: 2, maxPairEntries: 3 })
    const t0 = 100 * DAY_MS

    // Unseen target has novelty = 1 and fallback duration
    expect(index.expectedDurationMs("//missing:unit")).toBe(1000)
    const coldVec = index.extract(
      {
        commit: "c0",
        at: t0,
        files: ["root.ts"],
        candidates: [{ target: "//:root", project: "", graphDistance: -1 }]
      },
      { target: "//:root", project: "", graphDistance: -1 }
    )
    expect(coldVec[FI.targetNovelty]).toBe(1)
    expect(coldVec[FI.sameProject]).toBe(1)
    expect(coldVec[FI.graphReachable]).toBe(0)

    // Ingest older (>56d), 20d, 10d (flaky), 3d (genuine fail), and future observations
    index.observe(
      makeObs({
        commit: "old",
        at: t0 - 60 * DAY_MS,
        files: ["packages/core/src/math.ts"],
        attempts: [false],
        failed: true,
        durationMs: 0
      })
    )
    index.observe(
      makeObs({
        commit: "d20",
        at: t0 - 20 * DAY_MS,
        files: ["packages/core/src/math.ts", "README.md"],
        attempts: [true],
        failed: false,
        durationMs: 2000
      })
    )
    index.observe(
      makeObs({
        commit: "d10",
        at: t0 - 10 * DAY_MS,
        files: ["packages/core/src/math.ts"],
        attempts: [false, true],
        failed: false,
        flaky: true,
        durationMs: 1500
      })
    )
    index.observe(
      makeObs({
        commit: "d3",
        at: t0 - 3 * DAY_MS,
        files: ["packages/core/src/math.ts"],
        attempts: [false],
        failed: true,
        flaky: false,
        durationMs: 1800
      })
    )
    // Out-of-order earlier timestamp and future timestamp
    index.observe(
      makeObs({
        commit: "d3",
        at: t0 - 4 * DAY_MS,
        files: ["packages/core/src/math.ts"],
        attempts: [false],
        failed: true,
        durationMs: 0
      })
    )
    index.observe(
      makeObs({
        commit: "future",
        at: t0 + 2 * DAY_MS,
        files: ["packages/core/src/math.ts", "packages/core/src/extra.ts", "packages/core/src/more.ts"],
        attempts: [false],
        failed: true,
        durationMs: 500
      })
    )

    const change = {
      commit: "cur",
      at: t0,
      files: ["packages/core/src/math.test.ts", "packages/core/src/math.ts", "package.json"],
      changedLines: 40,
      candidates: [{
        target: "//packages/core:unit",
        project: "packages/core",
        graphDistance: 0,
        testCount: 12,
        dependencyCount: 2,
        dependentCount: 3
      }]
    }
    const vec = index.extract(change, change.candidates[0]!)
    expect(vec[FI.sameProject]).toBe(1)
    expect(vec[FI.directTestFileMatch]).toBe(1)
    expect(vec[FI.configBuildChange]).toBe(1)
    expect(vec[FI.fileTargetEverFailed]).toBe(1)
    expect(vec[FI.fileTargetMaxRate]).toBeGreaterThan(0)
    expect(vec[FI.fileTargetNoisyOr]).toBeGreaterThan(0)
    expect(vec[FI.fileTargetRecency]).toBeGreaterThan(0)
    expect(vec[FI.dirTargetMaxRate]).toBeGreaterThan(0)
    expect(vec[FI.extTargetMaxRate]).toBeGreaterThan(0)
    expect(vec[FI.projectPairRate]).toBeGreaterThan(0)
    expect(vec[FI.targetFailRate7d]).toBeGreaterThan(0)
    expect(vec[FI.targetFlakeRate28d]).toBeGreaterThan(0)
    expect(vec[FI.targetNovelty]).toBeLessThan(1)
    expect(vec[FI.fileChurn56dLog]).toBeGreaterThan(0)
    expect(index.expectedDurationMs("//packages/core:unit")).toBeGreaterThan(0)

    // Summary roundtrip + sorting + zero-run defensive guard
    index.observe(makeObs({ commit: "other", at: t0 - DAY_MS, target: "//packages/a:unit", project: "packages/a" }))
    index.observe(makeObs({ commit: "other2", at: t0 - DAY_MS, target: "//packages/z:unit", project: "packages/z" }))
    const summary = index.toSummary(10)
    const restored = HistoryIndex.fromSummary({
      ...summary,
      fileTargets: {
        ...summary.fileTargets,
        ["zero.ts\u0000//packages/core:unit"]: { runs: 0, fails: 0, lastFailAt: 0 }
      },
      dirTargets: { ...summary.dirTargets, [".\u0000//packages/core:unit"]: { runs: 0, fails: 0, lastFailAt: 0 } },
      extTargets: { ...summary.extTargets, [".ts\u0000//packages/core:unit"]: { runs: 0, fails: 0, lastFailAt: 0 } },
      projectPairs: { ...summary.projectPairs, [".\u0000packages/core"]: { runs: 0, fails: 0, lastFailAt: 0 } }
    })
    const vecZero = restored.extract(
      {
        commit: "z",
        at: t0 - 100 * DAY_MS,
        files: ["zero.ts"],
        candidates: [{ target: "//packages/core:unit", project: "packages/core", graphDistance: 1 }]
      },
      { target: "//packages/core:unit", project: "packages/core", graphDistance: 1 }
    )
    expect(vecZero[FI.targetFailRate7d]).toBe(0)
    expect(vecZero[FI.targetFailRate14d]).toBe(0)
    expect(vecZero[FI.targetFailRate28d]).toBe(0)
    expect(vecZero[FI.targetFailRate56d]).toBe(0)
    expect(vecZero[FI.targetFlakeRate28d]).toBe(0)
    expect(vecZero[FI.fileTargetMaxRate]).toBe(0)

    // Stem match branch when file is outside project but shares stem with target label
    const stemVec = index.extract(
      {
        commit: "stem",
        at: t0,
        files: ["other/unit.ts"],
        candidates: [{ target: "//packages/core:unit", project: "packages/core", graphDistance: 1 }]
      },
      { target: "//packages/core:unit", project: "packages/core", graphDistance: 1 }
    )
    expect(stemVec[FI.directTestFileMatch]).toBe(1)

    // Commit churn window filtering (>56d skipped, future >= at skipped, >14d counted in 56d only)
    const churnIdx = new HistoryIndex()
    churnIdx.observe(makeObs({ commit: "c-old", at: t0 - 70 * DAY_MS, files: ["a.ts"] }))
    churnIdx.observe(makeObs({ commit: "c-30d", at: t0 - 30 * DAY_MS, files: ["a.ts"] }))
    churnIdx.observe(makeObs({ commit: "c-5d", at: t0 - 5 * DAY_MS, files: ["a.ts"] }))
    churnIdx.observe(makeObs({ commit: "c-fut", at: t0 + DAY_MS, files: ["a.ts"] }))
    const item = makeObs()
    expect(churnIdx.schedulingRisk(item.target, t0, 0.5)).toBeLessThan(0.5)
    expect(churnIdx.schedulingRisk(item.target, t0 - 100 * DAY_MS, 0.5)).toBe(0.5)
    expect(churnIdx.schedulingRisk("new", t0, 0.5)).toBe(0.5)
    const stale = new HistoryIndex()
    stale.observe(makeObs({ at: t0 - 60 * DAY_MS, files: ["/old.ts"] }))
    const staleVec = stale.extract({ commit: "new", at: t0, files: ["/old.ts"], candidates: [] }, item)
    expect(staleVec[FI.targetFailRate56d]).toBe(0)
    expect(staleVec[FI.fileChurn56dLog]).toBe(0)
    const churnVec = churnIdx.extract(
      { commit: "now", at: t0, files: ["a.ts"], candidates: [{ target: "//a:t", project: "a", graphDistance: 0 }] },
      { target: "//a:t", project: "a", graphDistance: 0 }
    )
    expect(churnVec[FI.fileChurn14dLog]).toBeCloseTo(Math.log1p(1), 6)
    expect(churnVec[FI.fileChurn56dLog]).toBeCloseTo(Math.log1p(2), 6)

    // Multi-file descending rates/recency/extensions + docs-only docs-target match + brand-new flaky target
    const multi = new HistoryIndex()
    multi.observe(
      makeObs({
        commit: "fl0",
        at: t0 - 3 * DAY_MS,
        target: "//packages/flaky:unit",
        attempts: [false, true],
        failed: false,
        flaky: true
      })
    )
    multi.observe(
      makeObs({
        commit: "m1",
        at: t0 - 2 * DAY_MS,
        files: ["packages/core/src/hot.ts"],
        attempts: [false],
        failed: true
      })
    )
    multi.observe(
      makeObs({
        commit: "m2",
        at: t0 - 20 * DAY_MS,
        files: ["packages/core/src/cold.js"],
        attempts: [false],
        failed: true
      })
    )
    multi.observe(
      makeObs({
        commit: "m3",
        at: t0 - 15 * DAY_MS,
        files: ["packages/core/src/cold.js"],
        attempts: [true],
        failed: false
      })
    )
    multi.observe(
      makeObs({
        commit: "m4",
        at: t0 - 12 * DAY_MS,
        files: ["packages/core/src/cold.js"],
        attempts: [true],
        failed: false
      })
    )
    const multiVec = multi.extract(
      {
        commit: "m-now",
        at: t0,
        files: ["packages/core/src/hot.ts", "packages/core/src/cold.js"],
        candidates: [{ target: "//packages/core:unit", project: "packages/core", graphDistance: 0 }]
      },
      { target: "//packages/core:unit", project: "packages/core", graphDistance: 0 }
    )
    expect(multiVec[FI.fileTargetMaxRate]).toBeGreaterThan(0)
    expect(multiVec[FI.extTargetMaxRate]).toBeGreaterThan(0)

    const docsVec = multi.extract(
      {
        commit: "d-now",
        at: t0,
        files: ["README.md"],
        candidates: [{ target: "//packages/core:docs", project: "packages/core", graphDistance: 0 }]
      },
      { target: "//packages/core:docs", project: "packages/core", graphDistance: 0 }
    )
    expect(docsVec[FI.docsOnlyChange]).toBe(1)
    expect(docsVec[FI.docsTargetMatch]).toBe(1)

    // P0-3: extractTargetMetadata reads rule/target, tags, mandatory and dependencyCount from plan JSON
    expect(extractTargetMetadata(null).size).toBe(0)
    expect(extractTargetMetadata({ targets: "not-array" }).size).toBe(0)
    const meta = extractTargetMetadata({
      targets: [
        null,
        { label: "" },
        { label: "//a:sec", rule: "security", tags: ["security", 123], mandatory: true, dependencies: ["//a:lib"] },
        { label: "//c:no-rule" },
        { label: "//b:unit", target: "unit" }
      ]
    })
    expect(meta.get("//c:no-rule")).toEqual({})
    expect(meta.get("//a:sec")).toEqual({
      rule: "security",
      tags: ["security"],
      mandatory: true,
      dependencyCount: 1,
      dependencies: ["//a:lib"]
    })
    expect(meta.get("//b:unit")).toEqual({ rule: "unit" })
    expect(projectOfLabel("//packages/ci:test#test/Foo.test.ts")).toBe("packages/ci")
  })

  it("extracts compiler/AST/import/graph impact features, deep nested package pairs and fractional co-failure credit", () => {
    const idx = new HistoryIndex()
    const t0 = 1_700_000_000_000
    // Deep nested package path (4 segments) + fractional credit on multi-file commit
    idx.observe(makeObs({
      commit: "deep-1",
      at: t0,
      target: "//packages/smithers/build/build-cli:test",
      project: "packages/smithers/build/build-cli",
      files: ["packages/smithers/build/build-cli/src/Affected.ts"],
      attempts: [false],
      failed: true
    }))
    idx.observe(makeObs({
      commit: "wide-2",
      at: t0 + DAY_MS,
      target: "//packages/smithers/build/build-cli:test",
      project: "packages/smithers/build/build-cli",
      files: [
        "packages/smithers/build/build-cli/src/A.ts",
        "packages/smithers/build/build-cli/src/B.ts",
        "packages/smithers/build/build-cli/src/C.ts",
        "packages/smithers/build/build-cli/src/D.ts"
      ],
      attempts: [true],
      failed: false
    }))
    expect(idx.priorFailStreak("//packages/smithers/build/build-cli:test")).toBe(0)
    expect(idx.priorFailStreak("//packages/never-seen:test")).toBe(0)

    const cand = {
      target: "//packages/smithers/build/build-cli:test",
      project: "packages/smithers/build/build-cli",
      graphDistance: 0,
      testCount: 20,
      dependencyCount: 2,
      dependentCount: 5,
      dependencies: ["//packages/smithers/build/build-cli:lib"],
      impact: {
        directInputMatch: true,
        affectedInputRatio: 0.4,
        conservativeSelection: false,
        importReachable: true,
        importDistance: 1,
        symbolOverlapRatio: 0.8,
        affectedTestFiles: 4,
        affectedTestFileRatio: 0.2,
        exportedSignatureChange: true,
        runtimeBodyChange: true,
        typeOnlyChange: false,
        commentOnlyChange: false,
        hasOpenImport: true,
        unitGranularity: false
      }
    }
    const vec = idx.extract({
      commit: "deep-3",
      at: t0 + 2 * DAY_MS,
      files: ["packages/smithers/build/build-cli/src/Affected.ts"],
      changedLines: 25,
      candidates: [cand]
    }, cand)

    expect(vec[FI.projectPairRate]).toBeGreaterThan(0.1)
    expect(vec[FI.directInputMatch]).toBe(1)
    expect(vec[FI.affectedInputRatio]).toBeCloseTo(0.4, 6)
    expect(vec[FI.conservativeSelection]).toBe(0)
    expect(vec[FI.importReachable]).toBe(1)
    expect(vec[FI.importDistanceNorm]).toBeCloseTo(0.5, 6)
    expect(vec[FI.symbolOverlapRatio]).toBeCloseTo(0.8, 6)
    expect(vec[FI.affectedTestFilesLog]).toBeCloseTo(Math.log1p(4), 6)
    expect(vec[FI.affectedTestFileRatio]).toBeCloseTo(0.2, 6)
    expect(vec[FI.exportedSignatureChange]).toBe(1)
    expect(vec[FI.runtimeBodyChange]).toBe(1)
    expect(vec[FI.typeOnlyChange]).toBe(0)
    expect(vec[FI.commentOnlyChange]).toBe(0)
    expect(vec[FI.hasOpenImport]).toBe(1)
    expect(vec[FI.directSourceToTestHit]).toBe(1)

    const indirect = { ...cand, impact: { ...cand.impact!, importDistance: 2 } }
    const outside = idx.extract(
      { commit: "external", at: t0 + 2 * DAY_MS, files: ["other/test.ts"], candidates: [] },
      indirect
    )
    expect(outside[FI.directSourceToTestHit]).toBe(0)

    // Unreached import distance defaults to normalized 1
    const unreached = idx.extract({
      commit: "deep-4",
      at: t0 + 3 * DAY_MS,
      files: ["README.md"],
      candidates: []
    }, {
      target: "//packages/other:test",
      project: "packages/other",
      graphDistance: -1,
      impact: {
        directInputMatch: false,
        affectedInputRatio: 0,
        conservativeSelection: true,
        importReachable: false,
        importDistance: -1,
        symbolOverlapRatio: 0,
        affectedTestFiles: 0,
        affectedTestFileRatio: 0,
        exportedSignatureChange: false,
        runtimeBodyChange: false,
        typeOnlyChange: true,
        commentOnlyChange: true,
        hasOpenImport: false,
        unitGranularity: false
      }
    })
    expect(unreached[FI.importDistanceNorm]).toBe(1)
    expect(unreached[FI.conservativeSelection]).toBe(1)
    expect(unreached[FI.typeOnlyChange]).toBe(1)
    expect(unreached[FI.commentOnlyChange]).toBe(1)
    expect(unreached[FI.directSourceToTestHit]).toBe(0)
  })

  it("keeps a close rerun without a run ID out of the original plan and outcomes", () => {
    const first = makeObs({ at: 10, completedAt: 100, target: "//p:test", failed: true, attempts: [false] })
    const staggered = makeObs({ at: 15, target: "//p:lint" })
    const retry = makeObs({ at: 20, target: first.target, files: ["retry.ts"] })
    const added = makeObs({ at: 20, target: "//p:build", files: ["new.ts"] })
    const original = groupChronologically([first, staggered])
    const runs = groupChronologically([retry, staggered, first, added])
    expect(runs).toHaveLength(2)
    expect(runs[0]).toEqual(original[0])
    expect(toPendingChange(runs[0]!).files).toEqual(first.files)
    expect(runs[1]!.items).toEqual([added, retry])
    expect(runs[1]!.startedAt).toBe(20)
  })

  it("recognizes a later rerun of a staggered target in a wide suite", () => {
    const suite = Array.from({ length: 20 }, (_, i) => makeObs({ at: 10, target: `//p:test-${i}` }))
    const late = makeObs({ at: 20, target: "//p:late" })
    const retry = { ...late, at: 30 }
    const afterGap = makeObs({ at: 30 + 15 * 60_000 + 1, target: "//p:other" })
    const runs = groupChronologically([...suite, late, retry, afterGap])
    expect(runs.map((run) => run.items.length)).toEqual([21, 1, 1])
    expect(runs[1]!.items).toEqual([retry])
  })

  it("keeps simultaneous records together and honors explicit IDs over target repetition", () => {
    const first = makeObs({ at: 10 })
    const later = makeObs({ at: 11 })
    expect(groupChronologically([first, first, later]).map((run) => run.items)).toEqual([[first, first], [later]])
    const tagged = [first, later].map((item) => ({ ...item, runId: "same" }))
    expect(groupChronologically(tagged).map((run) => run.items)).toEqual([tagged])
  })

  it("prevents rerun timestamp pull-back, overlapping-run leakage and realized-duration leakage (P1-6)", () => {
    const t0 = 1_700_000_000_000
    // Commit A runs at t0, commit B runs at t0 + 1h, commit A reruns at t0 + 2h -> must stay 3 separate chronological buckets!
    const obs: Array<PredictiveObservation> = [
      makeObs({ commit: "A", at: t0, target: "//p:t1", durationMs: 9999 }),
      makeObs({ commit: "A", at: t0 + 1000, target: "//p:t2", durationMs: 500 }),
      makeObs({ commit: "B", at: t0 + 3_600_000, target: "//p:t1", durationMs: 200 }),
      makeObs({
        commit: "A",
        at: t0 + 7_200_000,
        target: "//p:t1",
        failed: true,
        attempts: [false],
        durationMs: 12_345
      }),
      makeObs({ commit: "C", runId: "run-1", at: t0 + 100, target: "//p:t1" }),
      makeObs({ commit: "C", runId: "run-1", at: t0 + 500, target: "//p:t2" }),
      makeObs({ commit: "C", runId: "run-2", at: t0 + 200, target: "//p:t1" }),
      makeObs({ commit: "D1", at: t0 + 300, target: "//p:t1" }),
      makeObs({ commit: "D2", at: t0 + 300, target: "//p:t1" })
    ]
    const buckets = groupChronologically(obs)
    expect(buckets.map((b) => b.commit)).toEqual(["A", "C", "C", "D1", "D2", "B", "A"])
    expect(buckets[0]!.completedAt).toBe(t0 + 1000)
    expect(buckets[6]!.startedAt).toBe(t0 + 7_200_000)

    // toPendingChange NEVER exposes realized durationMs
    const pending = toPendingChange(buckets[0]!)
    expect(pending.candidates[0]!.expectedDurationMs).toBeUndefined()

    // Completion-time barrier holds back overlapping in-flight run until completedAt < next.startedAt
    const idx = new HistoryIndex()
    const queue = [buckets[0]!]
    ingestCompletedBefore(idx, queue, t0 + 500) // overlaps buckets[0] (completedAt = t0 + 1000)
    expect(queue).toHaveLength(1)
    expect(idx.globalFailureRate()).toBeCloseTo(1 / 100, 6)
    ingestCompletedBefore(idx, queue, t0 + 2000) // strictly after completedAt
    expect(queue).toHaveLength(0)
    expect(idx.expectedDurationMs("//p:t1")).toBe(9999)
  })
})
