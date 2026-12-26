import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { PredictiveObservation } from "../../src/predictive/Contract.ts"
import {
  createSnapshotCaches,
  enrichObservationsFromGit,
  extractLiveSnapshot,
  extractSnapshotFromGit,
  parseLsTreeZ,
  parseNumstatZ,
  parseWorkspacePackageManifest
} from "../../src/predictive/Snapshot.ts"
import { commit, git, temporary } from "../native/repo.ts"

describe("Predictive CI Snapshot edge cases: parsers, real Git fixtures, >1MB index, containment, and per-run isolation", () => {
  it("handles malformed numstat, ls-tree, and workspace package.json manifests", () => {
    expect(parseNumstatZ("10\tonly-one-tab\u000010\t2\t\u0000abc\tdef\tsrc/nonfinite.ts\u0000")).toEqual({
      files: ["src/nonfinite.ts"],
      linesByFile: new Map([["src/nonfinite.ts", 0]])
    })

    expect(
      parseLsTreeZ(
        "no-tab-record\u0000\tleading-tab\u0000100644 blob\tsrc/no-sha.ts\u0000100644 blob \tsrc/empty-sha.ts\u0000100644 blob abc123\t\u0000100644 blob def456\tsrc/ok.ts\u0000"
      )
    ).toEqual(new Map([["src/ok.ts", "def456"]]))

    expect(parseWorkspacePackageManifest("package.json", JSON.stringify({}))).toBeUndefined()
    expect(parseWorkspacePackageManifest("package.json", JSON.stringify({ name: "" }))).toBeUndefined()
    expect(
      parseWorkspacePackageManifest(
        "package.json",
        JSON.stringify({ name: "root-pkg", exports: "./src/entry.ts" })
      )
    ).toEqual({
      name: "root-pkg",
      dir: "",
      mainEntry: "src/entry.ts"
    })
    expect(
      parseWorkspacePackageManifest(
        "packages/x/package.json",
        JSON.stringify({
          name: "@edge/x",
          exports: {
            "./bad-null": null,
            "./bad-arr": ["./a.ts"],
            "./bad-obj": { browser: "./b.ts" },
            "import": "./src/cond.ts",
            ".": "./src/index.ts"
          }
        })
      )
    ).toEqual({
      name: "@edge/x",
      dir: "packages/x",
      mainEntry: "packages/x/src/index.ts"
    })
  })

  it("extracts historical snapshots, handles >1MB target index vs >1MB source files, containment, live budgets, and per-run isolation", () => {
    const repo = temporary("snapshot-edges")
    const rootOnlyRepo = temporary("snapshot-edges-root")
    const emptyGitRepo = temporary("snapshot-edges-empty-git")
    const extraDir = mkdtempSync(join(tmpdir(), "snapshot-edges-extra-"))
    const emptyIdxDir = mkdtempSync(join(tmpdir(), "snapshot-edges-empty-"))
    const nonGitDir = mkdtempSync(join(tmpdir(), "snapshot-edges-nongit-"))
    try {
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "Test")
      git(repo, "config", "user.email", "test@example.com")

      const baseIndex = [
        {
          label: "//packages/a:test",
          package: "packages/a",
          rule: "Vitest",
          cacheable: true,
          tags: ["critical"],
          mandatory: true,
          dependencies: [],
          inputs: [
            { kind: "glob", pattern: "packages/a/src/**/*.ts" },
            { kind: "glob", pattern: "packages/a/test/**/*.test.ts" }
          ]
        },
        {
          label: "//packages/b:check",
          package: "packages/b",
          cacheable: true,
          dependencies: ["//packages/a:test"],
          inputs: [{ kind: "glob", pattern: "packages/b/src/**/*.ts" }]
        }
      ]

      const c1 = commit(repo, "initial workspace with ignored manifests and deletable module", {
        ".smithers/target-index.json": JSON.stringify(baseIndex),
        "packages/a/package.json": JSON.stringify({ name: "@edge/a", exports: "./src/math.ts" }),
        "packages/a/src/math.ts": "export const calc = (x: number): number => x + 1\n",
        "packages/a/src/chain.ts": "import { calc } from './math.ts'\nexport const run = (x: number) => calc(x)\n",
        "packages/a/src/to-delete.ts": "export const doomed = (): number => 1\n",
        "packages/a/test/math.test.ts": "import { run } from '../src/chain.ts'\nexport const ok = run(1)\n",
        "packages/b/package.json": JSON.stringify({ private: true }),
        "packages/b/src/index.ts": "export const b = 1\n",
        "packages/deleted-pkg/package.json": JSON.stringify({ name: "@edge/deleted" }),
        "node_modules/ignored/package.json": JSON.stringify({ name: "@ignored/nm" }),
        "packages/a/fixtures/demo/package.json": JSON.stringify({ name: "@ignored/fixtures" }),
        "packages/a/test/demo/package.json": JSON.stringify({ name: "@ignored/test" })
      })

      // c2 edits math.ts and package.json, and deletes to-delete.ts
      rmSync(join(repo, "packages/a/src/to-delete.ts"))
      const c2 = commit(repo, "update math and delete obsolete module", {
        "packages/a/package.json": JSON.stringify({ name: "@edge/a", version: "1.0.1", exports: "./src/math.ts" }),
        "packages/a/src/math.ts": "export const calc = (x: number): number => x + 2\n"
      })

      // 1. extractSnapshotFromGit without caches, with explicit base & explicit targetIndex
      const explicitSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        base: c1,
        targetIndex: baseIndex
      })
      expect(explicitSnap.commit).toBe(c2)
      expect(explicitSnap.base).toBe(c1)
      expect(explicitSnap.targetIndexSource).toBe("explicit")
      expect(explicitSnap.result.changedFiles).toEqual([
        "packages/a/package.json",
        "packages/a/src/math.ts",
        "packages/a/src/to-delete.ts"
      ])

      // 2. targetIndexPath edge cases: missing file, directory (EISDIR), invalid JSON, blank file, and planDocument
      const badJsonPath = join(extraDir, "bad.json")
      const blankPath = join(extraDir, "blank.json")
      const validIndexPath = join(extraDir, "valid.json")
      writeFileSync(badJsonPath, "{not-valid-json")
      writeFileSync(blankPath, "   \n\t ")
      writeFileSync(validIndexPath, JSON.stringify(baseIndex))
      const dirIndex = baseIndex.map((entry) =>
        entry.label === "//packages/a:test" ? { ...entry, tags: ["critical", "from-dir"] } : entry
      )
      writeFileSync(join(extraDir, `${c2}.json`), JSON.stringify(dirIndex))

      const missingPathSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: join(extraDir, "does-not-exist.json")
      })
      expect(missingPathSnap.targetIndexSource).toBe("git-commit")

      const dirPathSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: extraDir
      })
      expect(dirPathSnap.targetIndexSource).toBe("git-commit")

      const badJsonSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: badJsonPath
      })
      expect(badJsonSnap.targetIndexSource).toBe("git-commit")

      const blankJsonSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: blankPath
      })
      expect(blankJsonSnap.targetIndexSource).toBe("git-commit")

      const withPlanSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: validIndexPath,
        planDocument: {
          targets: [{ label: "//packages/a:test", tags: ["critical", "planned"] }]
        }
      })
      expect(withPlanSnap.targetIndexSource).toBe("file")
      expect(withPlanSnap.result.candidates.find((c) => c.target === "//packages/a:test")?.tags).toEqual([
        "critical",
        "planned"
      ])

      // 3. Unresolved commit ref (without base and with valid base) exercises git fallback branches with real git
      const missingRef = "0000000000000000000000000000000000000000"
      const opts = { repoRoot: repo, commit: c2 }
      for (const base of [undefined, c1]) {
        expect(() => extractSnapshotFromGit({ ...opts, commit: missingRef, base })).toThrow(/commit/)
      }
      expect(extractSnapshotFromGit({ ...opts, base: c2 }).result.changedFiles).toEqual([])
      for (const command of ["ls-tree", "diff"]) {
        const unavailable = {
          ...opts,
          git: (cwd: string, args: ReadonlyArray<string>) => args[0] === command ? undefined : git(cwd, ...args)
        }
        expect(() => extractSnapshotFromGit(unavailable)).toThrow(/historical/)
        const row = {
          commit: c2, at: 1, target: "//:test", project: ".", attempts: [true], failed: false,
          flaky: false, files: [], durationMs: 1, graphDistance: -1
        }
        const result = enrichObservationsFromGit([row], unavailable)
        expect(result.observations).toEqual([row])
        expect(result.commitsUnresolved).toBe(1)
      }

      const planDocument = { targets: [{ label: "//:extra" }] }
      const combined = extractSnapshotFromGit({ ...opts, planDocument }).result.candidates
      for (const planFirst of [false, true]) {
        const caches = createSnapshotCaches()
        if (planFirst) extractSnapshotFromGit({ ...opts, caches, planDocument })
        const plain = extractSnapshotFromGit({ ...opts, caches }).result.candidates
        expect(combined.length).toBe(plain.length + 1)
        expect(extractSnapshotFromGit({ ...opts, caches, planDocument }).result.candidates).toEqual(combined)
      }
      const external = { ...opts, caches: createSnapshotCaches(), targetIndexPath: validIndexPath }
      expect(extractSnapshotFromGit(external).result.candidates.length).toBeGreaterThan(0)
      writeFileSync(validIndexPath, JSON.stringify([{ label: "//:changed" }]))
      expect(extractSnapshotFromGit(external).result.candidates.map((c) => c.target)).toEqual(["//:changed"])
      writeFileSync(validIndexPath, JSON.stringify(baseIndex))

      // 4. Warm vs cold small budget via extractSnapshotFromGit caches
      const replayCaches = createSnapshotCaches()
      const coldSmall = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        caches: replayCaches,
        maxFilesToParse: 1
      })
      expect(coldSmall.result.parsedFilesCount).toBe(1)
      expect(coldSmall.result.candidates.find((c) => c.target === "//packages/a:test")?.impact?.importReachable).toBe(
        false
      )

      const coldFull = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        caches: replayCaches,
        maxFilesToParse: 10
      })
      expect(coldFull.result.parsedFilesCount).toBe(1) // chain.ts parsed; math.test.ts already cached from coldSmall
      expect(coldFull.result.candidates.find((c) => c.target === "//packages/a:test")?.impact?.importReachable).toBe(
        true
      )

      const warmSmall = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        caches: replayCaches,
        maxFilesToParse: 1
      })
      expect(warmSmall.result.parsedFilesCount).toBe(0)
      expect(warmSmall.result.candidates.find((c) => c.target === "//packages/a:test")?.impact?.importReachable).toBe(
        false
      )

      // 5. >1MB target index in live checkout IS read (MAX_GIT_BUFFER=64MB), while >1MB source file,
      //    outside symlink, directory path, and deleted tracked package.json are safely skipped
      const paddedTargets = [
        ...baseIndex,
        ...Array.from({ length: 2200 }, (_, idx) => ({
          label: `//packages/big-${idx}:test`,
          package: `packages/big-${idx}`,
          rule: "Vitest",
          cacheable: true,
          dependencies: idx === 0 ? ["//packages/a:test"] : [],
          inputs: [
            {
              kind: "glob",
              pattern: `packages/big-${idx}/src/${"segment-".repeat(40)}**/*.ts`
            }
          ]
        }))
      ]
      const largeIndexJson = JSON.stringify(paddedTargets)
      expect(Buffer.byteLength(largeIndexJson, "utf8")).toBeGreaterThan(1024 * 1024)
      mkdirSync(join(repo, ".smithers"), { recursive: true })
      writeFileSync(join(repo, ".smithers/target-index.json"), largeIndexJson)

      const outsideFile = join(extraDir, "outside.ts")
      writeFileSync(outsideFile, "export const secret = 1\n")
      symlinkSync(outsideFile, join(repo, "packages/a/src/escape-link.ts"))
      writeFileSync(join(repo, "packages/a/src/huge.ts"), `export const big = "${"x".repeat(1024 * 1024 + 64)}"\n`)
      rmSync(join(repo, "packages/deleted-pkg/package.json"))

      // Default base omitted -> HEAD~1..HEAD; includes package.json in changedFiles to hit live afterCache
      const liveDefaultBase = extractLiveSnapshot({
        repoRoot: repo,
        changedFiles: [
          "packages/a/package.json",
          "packages/a/src/math.ts",
          "packages/a/src/escape-link.ts",
          "packages/a/src/huge.ts",
          "packages/a"
        ],
        candidateLabels: ["//packages/a:test", "//packages/big-0:test"]
      })
      const liveA = liveDefaultBase.candidates.find((c) => c.target === "//packages/a:test")!
      const liveBig0 = liveDefaultBase.candidates.find((c) => c.target === "//packages/big-0:test")!
      expect(liveA.rule).toBe("Vitest")
      expect(liveA.tags).toEqual(["critical"])
      expect(liveA.mandatory).toBe(true)
      expect(liveA.impact?.importReachable).toBe(true)
      expect(liveBig0.graphDistance).toBe(1) // proves >1MB target-index.json was loaded!

      // Escaped symlink and >1MB regular file had readAfter === undefined (treated as deleted/unreadable, never leaked)
      const escapeDiff = liveDefaultBase.fileDiffs.find((d) => d.path === "packages/a/src/escape-link.ts")!
      expect(escapeDiff.changedExportNames).toEqual([])
      const hugeDiff = liveDefaultBase.fileDiffs.find((d) => d.path === "packages/a/src/huge.ts")!
      expect(hugeDiff.changedExportNames).toEqual([])

      // 6. Live snapshot fail-closed checks: non-git directory, invalid explicit base,
      //    empty git repo (0 commits), and root-commit-only repo (allowed when base omitted)
      expect(() =>
        extractLiveSnapshot({
          repoRoot: nonGitDir,
          changedFiles: ["missing.ts"],
          candidateLabels: ["//packages/a:test"]
        })
      ).toThrow("Could not list workspace files.")

      expect(() =>
        extractLiveSnapshot({
          repoRoot: repo,
          base: "nonexistent-ref-00000000",
          changedFiles: ["packages/a/src/math.ts"],
          candidateLabels: ["//packages/a:test"]
        })
      ).toThrow("Could not read the workspace diff.")

      git(emptyGitRepo, "init", "-q")
      expect(() =>
        extractLiveSnapshot({
          repoRoot: emptyGitRepo,
          changedFiles: ["a.ts"],
          candidateLabels: ["//:test"]
        })
      ).toThrow("Could not read the workspace diff.")

      git(rootOnlyRepo, "init", "-q")
      git(rootOnlyRepo, "config", "user.name", "Test")
      git(rootOnlyRepo, "config", "user.email", "test@example.com")
      commit(rootOnlyRepo, "only root commit", {
        "src/a.ts": "export const a = 1\n"
      })
      const rootOnlyLive = extractLiveSnapshot({
        repoRoot: rootOnlyRepo,
        changedFiles: ["src/a.ts"],
        candidateLabels: ["//:test"]
      })
      expect(rootOnlyLive.changedFiles).toEqual(["src/a.ts"])
      expect(rootOnlyLive.candidates).toHaveLength(1)

      // 7. Live snapshot with >64 changed files throws inspection budget error
      const tooManyFiles = Array.from({ length: 65 }, (_, idx) => `packages/a/src/f${idx}.ts`)
      expect(() =>
        extractLiveSnapshot({
          repoRoot: repo,
          base: "HEAD",
          changedFiles: tooManyFiles,
          candidateLabels: ["//packages/a:test"]
        })
      ).toThrow("Live diff exceeds the predictive inspection budget.")

      // 8. enrichObservationsFromGit: same-run grouping (list.push), per-run isolation,
      //    baseCommit verification (valid & unresolved), existing impact preservation,
      //    rule/tags/mandatory preservation vs backfill, and targetIndexDir hit / empty / omitted paths
      const t0 = 1_700_000_000_000
      const preservedImpact = {
        directInputMatch: false,
        affectedInputRatio: 0,
        conservativeSelection: false,
        importReachable: false,
        importDistance: -1,
        symbolOverlapRatio: 0,
        affectedTestFiles: 0,
        affectedTestFileRatio: 0,
        exportedSignatureChange: false,
        runtimeBodyChange: false,
        typeOnlyChange: false,
        commentOnlyChange: false,
        hasOpenImport: false,
        unitGranularity: false
      }
      const obs: Array<PredictiveObservation> = [
        // Run 1: two targets sharing the same (commit, baseCommit, runId, at, sortedFiles) -> grouped together
        {
          commit: c2,
          baseCommit: c1,
          runId: "run-1",
          at: t0,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/a/src/math.ts", "packages/a/package.json"],
          attempts: [false],
          failed: true,
          flaky: false,
          durationMs: 1000,
          graphDistance: -1
        },
        {
          commit: c2,
          baseCommit: c1,
          runId: "run-1",
          at: t0,
          target: "//packages/b:check",
          project: "packages/b",
          files: ["packages/a/package.json", "packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 500,
          graphDistance: -1
        },
        // Run 2 on the SAME commit with a different runId and different files + pre-set rule/tags/mandatory
        {
          commit: c2,
          runId: "run-2",
          at: t0 + 1000,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/b/src/index.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 800,
          graphDistance: -1,
          rule: "CustomRule",
          tags: ["override"],
          mandatory: false
        },
        // Run 3 with pre-populated live impact must be preserved verbatim (not overwritten)
        {
          commit: c2,
          runId: "run-3-live",
          at: t0 + 2000,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 700,
          graphDistance: 7,
          impact: preservedImpact
        },
        // Run 4 with unresolvable baseCommit is marked unresolved and left untouched
        {
          commit: c2,
          baseCommit: "deadbeef00000000000000000000000000000000",
          runId: "run-4-bad-base",
          at: t0 + 3000,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 600,
          graphDistance: -1
        }
      ]

      // Full-SHA match in extraDir
      const enrichedFromDir = enrichObservationsFromGit(obs, {
        repoRoot: repo,
        targetIndexDir: extraDir
      })
      expect(enrichedFromDir.commitsTotal).toBe(2)
      expect(enrichedFromDir.commitsEnriched).toBe(1)
      expect(enrichedFromDir.commitsUnresolved).toBe(1)
      const r1A = enrichedFromDir.observations[0]!
      const r1B = enrichedFromDir.observations[1]!
      const r2A = enrichedFromDir.observations[2]!
      const r3Live = enrichedFromDir.observations[3]!
      const r4BadBase = enrichedFromDir.observations[4]!

      // Run 1 backfills rule, tags (from targetIndexDir), mandatory for //packages/a:test
      // and leaves them absent on //packages/b:check
      expect(r1A.graphDistance).toBe(0)
      expect(r1A.rule).toBe("Vitest")
      expect(r1A.tags).toEqual(["critical", "from-dir"])
      expect(r1A.mandatory).toBe(true)
      expect(r1A.impact?.importReachable).toBe(true)
      expect(r1B.graphDistance).toBe(1)
      expect(r1B.rule).toBeUndefined()
      expect(r1B.tags).toBeUndefined()
      expect(r1B.mandatory).toBeUndefined()

      // Per-run isolation: Run 2 on the same commit must NOT inherit Run 1's math.ts diff,
      // and must preserve its own explicit rule/tags/mandatory
      expect(r2A.files).toEqual(["packages/b/src/index.ts"])
      expect(r2A.graphDistance).toBe(-1)
      expect(r2A.impact?.importReachable).toBe(false)
      expect(r2A.rule).toBe("CustomRule")
      expect(r2A.tags).toEqual(["override"])
      expect(r2A.mandatory).toBe(false)

      // Pre-populated live impact is preserved unmodified; bad baseCommit is left untouched
      expect(r3Live.graphDistance).toBe(7)
      expect(r3Live.impact).toEqual(preservedImpact)
      expect(r4BadBase.graphDistance).toBe(-1)
      expect(r4BadBase.impact).toBeUndefined()

      // Empty targetIndexDir misses file lookup and falls back to git-commit index
      const enrichedEmptyDir = enrichObservationsFromGit([obs[0]!], {
        repoRoot: repo,
        targetIndexDir: emptyIdxDir
      })
      expect(enrichedEmptyDir.observations[0]?.graphDistance).toBe(0)
      expect(enrichedEmptyDir.observations[0]?.tags).toEqual(["critical"])

      // Omitted targetIndexDir falls back to git-commit index
      const enrichedNoDir = enrichObservationsFromGit([obs[0]!], {
        repoRoot: repo
      })
      expect(enrichedNoDir.observations[0]?.graphDistance).toBe(0)
      expect(enrichedNoDir.observations[0]?.tags).toEqual(["critical"])
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(rootOnlyRepo, { recursive: true, force: true })
      rmSync(emptyGitRepo, { recursive: true, force: true })
      rmSync(extraDir, { recursive: true, force: true })
      rmSync(emptyIdxDir, { recursive: true, force: true })
      rmSync(nonGitDir, { recursive: true, force: true })
    }
  })
})
