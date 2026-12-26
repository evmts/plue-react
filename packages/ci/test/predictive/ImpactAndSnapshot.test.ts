import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { PredictiveObservation } from "../../src/predictive/Contract.ts"
import { DAY_MS } from "../../src/predictive/Signals.ts"
import {
  createSnapshotCaches,
  enrichObservationsFromGit,
  extractLiveSnapshot,
  extractSnapshotFromGit,
  parseLsTreeZ,
  parseNumstatZ,
  parseWorkspacePackageManifest
} from "../../src/predictive/Snapshot.ts"
import { commit, git, repository, temporary } from "../native/repo.ts"

describe("Predictive CI historical and live impact", () => {
  it("keeps historical and live fixture impact independent of later edits and warm syntax caches", () => {
    const repo = temporary("impact-fixture")
    try {
      git(repo, "init", "-q")
      const base = commit(repo, "base", {
        "assets/input.csv": "private-fixture-v1",
        "core/package.json": JSON.stringify({ name: "core" }),
        "core/src/index.ts": "export const input = new URL('../../assets/input.csv', import.meta.url)",
        "fixtures/shadow/package.json": JSON.stringify({ name: "core" }),
        "fixtures/shadow/src/index.ts": "export const input = null",
        "tests/consumer.test.ts": "import 'core'",
        "tests/read.test.ts": "const input = new URL('../assets/input.csv', import.meta.url)"
      })
      const at = commit(repo, "data", { "assets/input.csv": "private-fixture-v2" })
      const options = { repoRoot: repo, candidateLabels: ["//:test"], base }
      // Explicit inputs can include a manifest already read while resolving workspace imports.
      const explicit = { ...options, changedFiles: ["assets/input.csv", "core/package.json"] }
      const liveDiffs = extractLiveSnapshot(explicit).fileDiffs
      const gitDiffs = extractSnapshotFromGit({ ...explicit, commit: at }).result.fileDiffs
      expect(gitDiffs.find((diff) => diff.path === "core/package.json")?.changedLines).toBe(0)
      expect(liveDiffs).toEqual(gitDiffs)
      const live = extractLiveSnapshot({ ...options, changedFiles: ["assets/input.csv"] })
      expect(live.candidates[0]?.affectedTestPaths).toEqual(["tests/read.test.ts", "tests/consumer.test.ts"])
      const future = commit(repo, "later", { "tests/read.test.ts": "const input = 'other'" })
      const caches = createSnapshotCaches()
      const later = extractSnapshotFromGit({ ...options, commit: future, changedFiles: ["assets/input.csv"], caches })
      expect(later.result.candidates[0]?.affectedTestPaths).toEqual(["tests/consumer.test.ts"])
      const historical = extractSnapshotFromGit({ ...options, commit: at, caches })
      expect(historical.result.candidates).toEqual(live.candidates)
      expect(JSON.stringify(historical)).not.toContain("private-fixture")
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("retries a missing historical manifest without reading the working copy or caching the failed lookup", () => {
    const repo = repository({
      "core/package.json": JSON.stringify({ name: "@demo/core" }),
      "core/src/index.ts": "export const value = 1",
      "tests/direct.test.ts": "import '../core/src/index.ts'",
      "tests/package.test.ts": "import '@demo/core'"
    })
    try {
      const at = commit(repo, "edit", { "core/src/index.ts": "export const value = 2" })
      const caches = createSnapshotCaches()
      const options = { repoRoot: repo, commit: at, candidateLabels: ["//:test"], caches }
      const affected = () => extractSnapshotFromGit(options).result.candidates[0]?.affectedTestPaths
      // Leave the manifest in the checkout and tree, but withhold its Git blob until the next extraction.
      const sha = git(repo, "rev-parse", at + ":core/package.json").trim()
      const blob = join(repo, ".git/objects", sha.slice(0, 2), sha.slice(2))
      renameSync(blob, blob + ".missing")
      expect(affected()).toEqual(["tests/direct.test.ts"])
      expect(caches.manifestByBlob.size).toBe(0)
      renameSync(blob + ".missing", blob)
      expect(affected()).toEqual(["tests/direct.test.ts", "tests/package.test.ts"])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("tracks nested root tests and declines shallow or incomplete comparisons", () => {
    const repo = mkdtempSync(join(tmpdir(), "root-predict-"))
    const clone = mkdtempSync(join(tmpdir(), "shallow-predict-"))
    try {
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "Test")
      git(repo, "config", "user.email", "test@example.com")
      const base = commit(repo, "base", {
        "src/cart.ts": "export const total = 1",
        "tests/cart.test.ts": "import { total } from '../src/cart'; console.log(total)",
        ".smithers/target-index.json": JSON.stringify([{
          label: "//:test",
          package: ".",
          inputs: [{ kind: "file", path: "tests/cart.test.ts" }]
        }])
      })
      commit(repo, "edit", { "src/cart.ts": "export const total = 2" })
      const opts = { repoRoot: repo, changedFiles: ["src/cart.ts", "added.ts"], candidateLabels: ["//:test"] }
      const live = extractLiveSnapshot(opts)
      expect(live.candidates[0]!.affectedTestPaths).toEqual(["tests/cart.test.ts"])
      git(repo, "clone", "--quiet", "--no-local", "--depth=1", repo, clone)
      expect(() => extractSnapshotFromGit({ repoRoot: clone, commit: "HEAD" })).toThrow(/historical base/)
      expect(() => extractLiveSnapshot({ ...opts, repoRoot: clone })).toThrow("Could not read the workspace diff")
      // A missing unchanged blob leaves numstat intact and fails at the
      // source read, as can happen in a partial checkout.
      const sha = git(repo, "rev-parse", base + ":tests/cart.test.ts").trim()
      rmSync(join(repo, ".git/objects", sha.slice(0, 2), sha.slice(2)))
      expect(() => extractLiveSnapshot({ ...opts, changedFiles: ["tests/cart.test.ts"] }))
        .toThrow("Could not read a base file")
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(clone, { recursive: true, force: true })
    }
  })

  it("extracts strictly causal Git historical snapshots with zero future leakage and enriches multi-shard JSONL", () => {
    expect(parseNumstatZ("10\t2\tsrc/a.ts\0-\t-\timg.png\0bad\0")).toEqual({
      files: ["img.png", "src/a.ts"],
      linesByFile: new Map([
        ["src/a.ts", 12],
        ["img.png", 0]
      ])
    })
    expect(parseLsTreeZ("100644 blob abc123\tsrc/a.ts\u0000160000 commit def456\tsub\u0000")).toEqual(
      new Map([["src/a.ts", "abc123"]])
    )
    expect(parseWorkspacePackageManifest("package.json", "{bad")).toBeUndefined()
    expect(parseWorkspacePackageManifest("package.json", "[]")).toBeUndefined()
    expect(
      parseWorkspacePackageManifest("packages/a/package.json", JSON.stringify({ name: "@t/a", exports: "./src/x.ts" }))
    )
      .toEqual({ name: "@t/a", dir: "packages/a", mainEntry: "packages/a/src/x.ts" })
    expect(
      parseWorkspacePackageManifest(
        "packages/b/package.json",
        JSON.stringify({
          name: "@t/b",
          exports: { ".": { import: "./src/index.ts" }, "./sub": { default: "./src/sub.ts" } }
        })
      )
    ).toEqual({
      name: "@t/b",
      dir: "packages/b",
      mainEntry: "packages/b/src/index.ts",
      subpathEntries: { "./sub": "packages/b/src/sub.ts" }
    })
    expect(
      parseWorkspacePackageManifest("packages/c/package.json", JSON.stringify({ name: "@t/c", main: "lib/index.js" }))
    )
      .toEqual({ name: "@t/c", dir: "packages/c", mainEntry: "packages/c/lib/index.js" })
    expect(parseWorkspacePackageManifest("package.json", JSON.stringify({ name: "root" }))).toEqual({
      name: "root",
      dir: "",
      mainEntry: "src/index.ts"
    })

    const repo = temporary("snapshot-causal")
    const extraDir = mkdtempSync(join(tmpdir(), "target-idx-dir-"))
    try {
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "Test")
      git(repo, "config", "user.email", "test@example.com")

      const indexV1 = [
        {
          label: "//packages/a:test",
          package: "packages/a",
          rule: "Vitest",
          cacheable: true,
          dependencies: [],
          inputs: [{ kind: "glob", pattern: "packages/a/src/**/*.ts" }, {
            kind: "glob",
            pattern: "packages/a/test/**/*.test.ts"
          }]
        },
        {
          label: "//packages/b:test",
          package: "packages/b",
          rule: "Vitest",
          cacheable: true,
          dependencies: ["//packages/a:test"],
          inputs: [{ kind: "glob", pattern: "packages/b/test/**/*.test.ts" }]
        }
      ]
      const c1 = commit(repo, "initial", {
        ".smithers/target-index.json": JSON.stringify(indexV1),
        "packages/a/package.json": JSON.stringify({ name: "@demo/a", exports: "./src/math.ts" }),
        "packages/a/src/math.ts": "export function add(a: number, b: number): number { return a + b }\n",
        "packages/a/test/math.test.ts": "import { add } from '../src/math.ts'\nexport const ok = add(1, 2)\n",
        "packages/a/test/unrelated.test.ts": "export const ok = true\n",
        "packages/b/package.json": JSON.stringify({ name: "@demo/b" }),
        "packages/b/test/consumer.test.ts": "import { add } from '@demo/a'\nexport const ok = add(3, 4)\n"
      })
      const c2 = commit(repo, "body change in math", {
        "packages/a/src/math.ts": "export function add(a: number, b: number): number { return a + b + 1 }\n"
      })
      // Future commit C3 changes signature AND adds a future test file; dirty tree edits more
      commit(repo, "future signature break", {
        "packages/a/src/math.ts": "export function add(a: string, b: string): string { return a + b }\n",
        "packages/a/test/future.test.ts": "import { add } from '../src/math.ts'\nexport const f = add('x', 'y')\n"
      })
      writeFileSync(join(repo, "packages/a/src/math.ts"), "// dirty working tree edit\n")

      const caches = createSnapshotCaches()
      // Root commit (no base)
      const rootSnap = extractSnapshotFromGit({ repoRoot: repo, commit: c1, caches })
      expect(rootSnap.base).toBeUndefined()
      expect(rootSnap.targetIndexSource).toBe("git-commit")
      expect(rootSnap.result.candidates).toHaveLength(2)

      // Historical C2 must NEVER see C3's signature change, future.test.ts, or dirty working tree
      const snap2 = extractSnapshotFromGit({ repoRoot: repo, commit: c2, caches })
      expect(snap2.base).toBe(c1)
      expect(snap2.result.changedFiles).toEqual(["packages/a/src/math.ts"])
      const candA = snap2.result.candidates.find((c) => c.target === "//packages/a:test")!
      const candB = snap2.result.candidates.find((c) => c.target === "//packages/b:test")!
      expect(candA.graphDistance).toBe(0)
      expect(candA.testCount).toBe(2) // math.test.ts + unrelated.test.ts (NOT future.test.ts!)
      expect(candA.impact?.importReachable).toBe(true)
      expect(candA.impact?.exportedSignatureChange).toBe(false) // NOT C3's signature break!
      expect(candA.impact?.runtimeBodyChange).toBe(true)
      expect(candA.impact?.affectedTestFiles).toBe(1)
      expect(candA.affectedTestPaths).toEqual(["packages/a/test/math.test.ts"])
      expect(candB.graphDistance).toBe(1)
      expect(candB.impact?.importReachable).toBe(true)
      expect(candB.impact?.symbolOverlapRatio).toBe(1)

      // Live snapshot sees the dirty working tree edit relative to HEAD
      const liveSnap = extractLiveSnapshot({
        repoRoot: repo,
        base: "HEAD",
        changedFiles: ["packages/a/src/math.ts"],
        candidateLabels: ["//packages/a:test"]
      })
      expect(liveSnap.candidates[0]!.graphDistance).toBe(0)
      expect(liveSnap.candidates[0]!.testCount).toBe(3) // includes future.test.ts on HEAD

      // Enrich historical observations across shards + unresolved commit + targetIndexDir
      writeFileSync(join(extraDir, `${c2}.json`), JSON.stringify(indexV1))
      const rawObs: Array<PredictiveObservation> = [
        {
          commit: c2,
          at: 1_700_000_000_000,
          target: "//packages/a:test",
          project: "packages/a",
          files: [],
          attempts: [false],
          failed: true,
          flaky: false,
          durationMs: 1200,
          graphDistance: -1
        },
        {
          commit: c2,
          at: 1_700_000_000_000,
          target: "//packages/b:test",
          project: "packages/b",
          files: ["packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 2400,
          graphDistance: -1
        },
        {
          commit: "deadbeef00000000000000000000000000000000",
          at: 1_700_000_000_000 + DAY_MS,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 900,
          graphDistance: -1
        }
      ]
      const enriched = enrichObservationsFromGit(rawObs, {
        repoRoot: repo,
        targetIndexDir: extraDir
      })
      expect(enriched.commitsTotal).toBe(2)
      expect(enriched.commitsEnriched).toBe(1)
      expect(enriched.commitsUnresolved).toBe(1)
      expect(enriched.observations[0]!.graphDistance).toBe(0)
      expect(enriched.observations[0]!.files).toEqual(["packages/a/src/math.ts"])
      expect(enriched.observations[0]!.impact?.importReachable).toBe(true)
      expect(enriched.observations[0]!.changedLines).toBeGreaterThan(0)
      expect(enriched.observations[1]!.graphDistance).toBe(1)
      expect(enriched.observations[2]!.graphDistance).toBe(-1)

      // A two-commit PR can end in a comment edit. Replay must compare the
      // whole PR against its recorded base, even when HEAD has moved.
      const tip = commit(repo, "comment after signature change", {
        "packages/a/src/math.ts": "export function add(a: string, b: string): string { return a + b } // note\n"
      })
      const pr = { ...rawObs[0]!, commit: tip, baseCommit: c1 }
      const saved = { ...pr, impact: candA.impact!, changedLines: 123 }
      const replay = enrichObservationsFromGit([pr, saved, { ...pr, baseCommit: "missing-base" }], { repoRoot: repo })
      expect(replay.observations[0]!.impact?.exportedSignatureChange).toBe(true)
      expect(replay.observations[1]).toEqual(saved)
      expect(replay.commitsUnresolved).toBe(1)
      expect(() => extractLiveSnapshot({ repoRoot: repo, base: "bad-base", changedFiles: [], candidateLabels: [] }))
        .toThrow("Could not read the workspace diff")
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(extraDir, { recursive: true, force: true })
    }
  })
})
